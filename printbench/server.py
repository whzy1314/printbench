"""Browser reads and optional management, loopback by default."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import threading
from urllib.parse import parse_qs, unquote, urlsplit

from . import __version__
from .common import BenchError, directory, read_bytes

ZIP_WRITE_TIMEOUT = 10
WEB = Path(__file__).resolve().parent.parent / 'web'
HOSTNAME = re.compile(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?')
COMMIT = re.compile(r'[0-9a-f]{40}')
STATIC = {'/':('index.html','text/html; charset=utf-8'),
          '/app.js':('app.js','text/javascript; charset=utf-8'),
          '/model-worker.mjs':('model-worker.mjs','text/javascript; charset=utf-8'),
          '/viewer.mjs':('viewer.mjs','text/javascript; charset=utf-8'),
          '/webgl.mjs':('webgl.mjs','text/javascript; charset=utf-8'),
          '/pieces.mjs':('pieces.mjs','text/javascript; charset=utf-8'),
          '/three.mjs':('three.mjs','text/javascript; charset=utf-8'),
          '/preview.mjs':('preview.mjs','text/javascript; charset=utf-8'),
          '/annotations.mjs':('annotations.mjs','text/javascript; charset=utf-8'),
          '/comparison.mjs':('comparison.mjs','text/javascript; charset=utf-8'),
          '/preview.css':('preview.css','text/css; charset=utf-8'),
          '/api.mjs':('api.mjs','text/javascript; charset=utf-8'),
          '/library.mjs':('library.mjs','text/javascript; charset=utf-8'),
          '/detail.mjs':('detail.mjs','text/javascript; charset=utf-8'),
          '/geometry.mjs':('geometry.mjs','text/javascript; charset=utf-8'),
          '/icons.mjs':('icons.mjs','text/javascript; charset=utf-8'),
          '/journal-data.mjs':('journal-data.mjs','text/javascript; charset=utf-8'),
          '/journal.mjs':('journal.mjs','text/javascript; charset=utf-8'),
          '/three-mf.mjs':('three-mf.mjs','text/javascript; charset=utf-8'),
          '/upload.mjs':('upload.mjs','text/javascript; charset=utf-8'),
          '/tools.mjs':('tools.mjs','text/javascript; charset=utf-8'),
          '/archive.mjs':('archive.mjs','text/javascript; charset=utf-8'),
          '/detail.css':('detail.css','text/css; charset=utf-8'),
          '/tools.css':('tools.css','text/css; charset=utf-8'),
          '/inter.woff2':('inter.woff2','font/woff2'),
          '/licenses.txt':('licenses.txt','text/plain; charset=utf-8'),
          '/logo.svg':('logo.svg','image/svg+xml'),
          '/style.css':('style.css','text/css; charset=utf-8')}


def build_commit():
    value = os.environ.get('PRINTBENCH_COMMIT')
    return value if isinstance(value, str) and COMMIT.fullmatch(value) else None


def address(port, host):
    if type(port) is not int or not 0 <= port <= 65535:
        raise BenchError('Invalid HTTP port')
    if host is not None and (not isinstance(host, str) or len(host) > 253 or not HOSTNAME.fullmatch(host)):
        raise BenchError('Expected a canonical lowercase DNS hostname without a port or trailing dot')
    return '0.0.0.0' if host is not None else '127.0.0.1', port


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, data, content_type='application/json; charset=utf-8', extra=None):
        self.send_headers(status, len(data), content_type, extra)
        if self.command != 'HEAD':
            self.wfile.write(data)

    def send_headers(self, status, size, content_type, extra):
        self.send_response(status)
        self.send_header('Content-Type',content_type)
        self.send_header('Content-Length',str(size))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        for key,value in (extra or {}).items():
            self.send_header(key,value)
        self.end_headers()

    def log_message(self, format, *args):
        pass  # No artifact contents or untrusted paths in server logs.


def make_server(store, port=8765, *, host=None, management_token_file=None, management_proof_file=None,
                shutdown_probe=False, anonymous=False):
    bind = address(port, host)
    proof = management_proof_file is not None
    if type(anonymous) is not bool:
        raise BenchError('Anonymous management requires a boolean')
    if anonymous and (proof or management_token_file is not None or shutdown_probe):
        raise BenchError('Anonymous management is mutually exclusive with token, proof and shutdown probe settings')
    if shutdown_probe and (proof or management_token_file is None):
        raise BenchError('Management shutdown probe requires writer mode only')
    if proof and management_token_file is not None:
        raise BenchError('Proof mode and management writes are mutually exclusive')

    exports = threading.BoundedSemaphore(2)

    class ReadHandler(Handler):

        def download_zip(self, project, revision):
            from .export import revision_zip
            if not exports.acquire(blocking=False):
                return self.reply(503, b'{"error":"ZIP export busy"}')
            try:
                with revision_zip(store, project, revision) as (stream, size):
                    # Bound each send, including headers, without imposing a total
                    # transfer deadline on a client that keeps making progress.
                    prior = self.connection.gettimeout()
                    self.connection.settimeout(min(prior, ZIP_WRITE_TIMEOUT) if prior else ZIP_WRITE_TIMEOUT)
                    try:
                        self.send_headers(200, size, 'application/zip', {
                            'Content-Disposition':f'attachment; filename="{project}-{revision}.zip"'})
                        if self.command != 'HEAD':
                            shutil.copyfileobj(stream, self.wfile)
                    except OSError:
                        self.close_connection = True  # Never append JSON to a partial ZIP.
                    finally:
                        self.connection.settimeout(prior)
            finally:
                exports.release()

        def do_GET(self):
            hosts = self.headers.get_all('Host')
            port = self.server.server_port
            canonical = host is not None and hosts == [host]
            local = host is None or self.client_address[0] == '127.0.0.1'
            if not (canonical or (local and hosts in ([f'127.0.0.1:{port}'], [f'localhost:{port}']))):
                return self.reply(403,b'{"error":"Unexpected Host"}')
            try:
                path = unquote(urlsplit(self.path).path, errors='strict')
                if path in STATIC:
                    name,content_type = STATIC[path]
                    with directory(WEB) as fd:
                        data = read_bytes(fd,name)
                    return self.reply(200,data,content_type)
                parts = path.strip('/').split('/')
                if parts == ['api','capabilities']:
                    # Loopback probes on hosted instances can read but cannot manage.
                    result = {'version': __version__, 'publish': anonymous and (host is None or canonical)}
                    commit = build_commit()
                    if commit is not None:
                        result['commit'] = commit
                elif parts == ['api','catalog']:
                    query = urlsplit(self.path).query
                    if re.search(r'%(?![0-9A-Fa-f]{2})', query):
                        raise BenchError('Invalid percent encoding')
                    params = parse_qs(query, errors='strict', max_num_fields=8)
                    result = store.catalog(params.get('q', [''])[0])
                elif (len(parts) == 6 and parts[:2] == ['api','projects']
                      and parts[3] == 'revisions' and parts[5] == 'archive.zip'):
                    return self.download_zip(parts[2],parts[4])
                elif parts == ['api','projects']:
                    result = store.list()
                elif len(parts) == 3 and parts[:2] == ['api','projects']:
                    result = store.get(parts[2])
                elif len(parts) == 4 and parts[:2] == ['api','projects'] and parts[3] == 'history':
                    result = store.history(parts[2])
                elif len(parts) == 5 and parts[:2] == ['api','projects'] and parts[3] == 'revisions':
                    result = store.get(parts[2],parts[4])
                elif (len(parts) in (6, 7) and parts[:2] == ['api','projects']
                      and parts[3] == 'revisions' and parts[5] == 'attempt-pages'):
                    result = store.attempt_page(parts[2], parts[4], parts[6] if len(parts) == 7 else None)
                elif len(parts) == 6 and parts[:2] == ['api','projects'] and parts[3] == 'revisions' and parts[5] == 'annotations':
                    result = store.annotations(parts[2], parts[4])
                elif len(parts) == 6 and parts[:2] == ['api','projects'] and parts[3] == 'revisions' and parts[5] == 'attempts':
                    result = store.attempts(parts[2],parts[4])
                elif len(parts) == 7 and parts[:2] == ['api','projects'] and parts[3] == 'revisions' and parts[5] == 'attempts':
                    result = store.attempt(parts[2],parts[4],parts[6])
                elif (parts[:2] == ['api','projects'] and len(parts) in (7, 9) and parts[3] == 'revisions'
                      and ((len(parts) == 7 and parts[5] == 'files')
                           or (len(parts) == 9 and parts[5] == 'attempts' and parts[7] == 'files'))):
                    name = parts[-1]
                    if len(parts) == 7:
                        data,entry = store.artifact(parts[2],parts[4],name)
                    else:
                        data,entry = store.attempt_file(parts[2],parts[4],parts[6],name)
                    content_type = {'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg'}.get(Path(name).suffix.lower(),'application/octet-stream')
                    return self.reply(200,data,content_type,{
                        'Content-Disposition':f'attachment; filename="{name}"',
                        'ETag':f'"{entry["sha256"]}"', 'X-Content-SHA256':entry['sha256']})
                else:
                    return self.reply(404,b'{"error":"Not found"}')
                return self.reply(200,json.dumps(result,ensure_ascii=False,allow_nan=False).encode())
            except FileNotFoundError:
                return self.reply(404,b'{"error":"Not found"}')
            except (BenchError, OSError, UnicodeError, ValueError):
                return self.reply(409,b'{"error":"Invalid path, manifest or artifact integrity"}')

        do_HEAD = do_GET

        def do_POST(self):
            self.reply(405,b'{"error":"Read-only HTTP; use the local publish CLI"}',extra={'Allow':'GET, HEAD'})

        do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_POST

    if proof or management_token_file is not None or anonymous:
        from .management import management_handler
        credential = management_proof_file if proof else management_token_file
        listener = ThreadingHTTPServer(bind, management_handler(ReadHandler, store, credential, host=host,
                                       proof=proof, shutdown_probe=shutdown_probe, anonymous=anonymous))
        # server_close joins non-daemon request threads before the writer exits.
        listener.daemon_threads = not anonymous
        return listener
    return ThreadingHTTPServer(bind, ReadHandler)
