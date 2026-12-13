from contextlib import closing
import json
import os
from http.client import HTTPConnection
from pathlib import Path
import shutil
import ssl
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, HTTPServer

from printbench.server import make_server
from printbench.store import Store


@unittest.skipUnless(shutil.which('openssl'), 'openssl required for an isolated TLS fixture')
class TLSFixture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.store = Store(self.root / 'library')
        self.key = self.root / 'tls.key'
        self.cert = self.root / 'tls.crt'
        subprocess.run(['openssl', 'req', '-new', '-x509', '-nodes', '-newkey', 'rsa:2048',
                        '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-days', '1',
                        '-keyout', str(self.key), '-out', str(self.cert)], check=True, capture_output=True)
        self.key.chmod(0o600)
        self.token = self.root / 'token'
        self.token.write_text('a' * 64)
        self.token.chmod(0o600)
        self.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.tls.load_cert_chain(self.cert, self.key)

    def start(self, server):
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f'https://localhost:{server.server_port}'


class ClientTests(TLSFixture):
    def client(self, url, *args, auth=True, trust=True):
        return subprocess.run([sys.executable, '-m', 'printbench.client', '--url', url,
                               *(['--token-file', str(self.token)] if auth else []),
                               *(['--ca-file', str(self.cert)] if trust else []), *args],
                              capture_output=True, text=True, timeout=6)

    def test_token_is_validated_before_startup(self):
        base = [sys.executable, '-m', 'printbench', '--data', str(self.store.root), 'serve', '--port', '0']
        env = os.environ | {'PRINTBENCH_MANAGEMENT_TOKEN_FILE': str(self.token)}
        for value, mode in ((None, 0o600), ('invalid', 0o600), ('a' * 64, 0o644)):
            with self.subTest(present=value is not None, mode=mode):
                if value is None:
                    self.token.unlink()
                else:
                    self.token.write_text(value)
                    self.token.chmod(mode)
                try:
                    result = subprocess.run(base, env=env, capture_output=True, text=True, timeout=2)
                except subprocess.TimeoutExpired as exc:
                    self.fail(f'App served with invalid credentials: {bool(exc.stdout)} startup output')
                self.assertEqual((result.returncode, result.stdout), (1, ''))
                self.assertIn('credential', json.loads(result.stderr)['error'].lower())
        self.assertFalse(self.store.root.exists())

    def test_actual_entry_point_bearer_opt_in_and_https_mutation(self):
        self.exercise_https_mutation(anonymous=False)

    def test_actual_entry_point_anonymous_opt_in_and_https_mutation(self):
        self.exercise_https_mutation(anonymous=True)

    def test_attempt_https_history_and_attachment_integrity(self):
        project = json.loads(Path('examples/sample.json').read_bytes())
        (self.root / 'sample.txt').write_bytes(b'synthetic')
        self.store.publish(project, self.root)
        self.store.publish(dict(project, revision='r2'), self.root)
        spec = self.root / 'attempt.json'
        record = dict(id='fit1', printer='A1', material='PETG', result='failed', feedback='Too tight',
                      infill_percent=15, layer_height_mm=0.2, attachments=['fit.jpg', 'settings.txt'])
        spec.write_text(json.dumps(record))
        (self.root / 'fit.jpg').write_bytes(b'synthetic photo')
        (self.root / 'settings.txt').write_bytes(b'synthetic settings')
        listener = make_server(self.store, 0, management_token_file=self.token)
        listener.socket = self.tls.wrap_socket(listener.socket, server_side=True)
        url = self.start(listener)
        target = ('sample', '--revision', 'r1')
        state = json.loads(self.client(url, 'state', 'sample').stdout)
        write = ('record-attempt', *target, '--spec', str(spec), '--match', state['etag'])
        self.assertIn('--source', self.client(url, *write).stderr)
        upload = (*write, '--source', str(self.root))
        self.assertNotEqual(self.client(url, *upload, auth=False).returncode, 0)
        added = self.client(url, *upload)
        self.assertEqual(added.returncode, 0, added.stderr)
        attempt = json.loads(added.stdout)
        self.assertEqual(attempt['revision'], 'r1')
        self.assertEqual([a['name'] for a in attempt['attachments']], record['attachments'])
        for name in record['attachments']:
            data, _ = self.store.attempt_file('sample', 'r1', 'fit1', name)
            self.assertEqual(data, (self.root / name).read_bytes())
        self.assertIn('412', self.client(url, *upload).stderr)
        self.token.unlink()  # No credential file is required for history or verified downloads.
        self.assertEqual(json.loads(self.client(url, 'attempts', *target).stdout), [attempt])
        self.assertEqual(json.loads(self.client(url, 'attempts', 'sample', '--revision', 'r2').stdout), [])
        for change in ({'project':'other'}, {'revision':'r2'}):
            with patch.object(self.store, 'attempts', return_value=[dict(attempt, **change)]):
                mismatch = self.client(url, 'attempts', *target)
                self.assertIn('identity mismatch', mismatch.stderr)
                self.assertEqual(mismatch.stdout, '')
        dest = self.root / 'downloaded.jpg'
        download = ('download', *target, 'fit.jpg', '--output', str(dest), '--attempt')
        self.assertIn('404', self.client(url, *download, 'fit2').stderr)
        # A bad sibling must not prevent verifying a healthy attachment.
        self.store.record_attempt('sample', 'r1', dict(record, id='other', attachments=[]))
        (self.store.root / 'sample/attempts/r1/other/manifest.json').write_text('damaged')
        self.assertIn('409', self.client(url, 'attempts', *target).stderr)
        page = json.loads(self.client(url, 'attempts', *target, '--page').stdout)
        self.assertEqual(page['reports'], [{'id':'other', 'unavailable':True}, attempt])
        older = json.loads(self.client(url, 'attempts', *target, '--page', 'other').stdout)
        self.assertEqual(older, {'reports':[attempt], 'before':None})
        with patch.object(self.store, 'attempt_file', return_value=(b'corrupted photo', attempt['attachments'][0])):
            self.assertIn('does not match', self.client(url, *download, 'fit1').stderr)
        self.assertFalse(dest.exists())
        saved = self.client(url, *download, 'fit1')
        self.assertEqual(saved.returncode, 0, saved.stderr)
        self.assertNotEqual(self.client(url, *download, 'fit1').returncode, 0)
        self.assertEqual(dest.read_bytes(), b'synthetic photo')
        self.assertEqual(self.store.history('sample'), {'current': 'r2', 'revisions': ['r1', 'r2']})

    def test_anonymous_attempt_without_attachments(self):
        (self.root / 'sample.txt').write_bytes(b'synthetic')
        self.store.publish(json.loads(Path('examples/sample.json').read_bytes()), self.root)
        listener = make_server(self.store, 0, anonymous=True)
        listener.socket = self.tls.wrap_socket(listener.socket, server_side=True)
        url = self.start(listener)
        spec = self.root / 'attempt.json'
        spec.write_text(json.dumps(dict(id='fit1', printer='A1', material='PLA', result='passed', feedback='Fits')))
        state = json.loads(self.client(url, '--anonymous', 'state', 'sample', auth=False).stdout)
        added = self.client(url, '--anonymous', 'record-attempt', 'sample', '--revision', 'r1',
                            '--spec', str(spec), '--match', state['etag'], auth=False)
        self.assertEqual(added.returncode, 0, added.stderr)
        self.assertEqual(json.loads(added.stdout)['attachments'], [])
        self.assertEqual(self.store.attempts('sample', 'r1'), [json.loads(added.stdout)])

    def exercise_https_mutation(self, *, anonymous):
        base = [sys.executable, '-m', 'printbench', '--data', str(self.store.root), 'serve', '--port', '0']
        config = ({'PRINTBENCH_MANAGEMENT_ANONYMOUS': '1'} if anonymous else
                  {'PRINTBENCH_MANAGEMENT_TOKEN_FILE': str(self.token)})
        seen = []
        backend_port = None

        class Edge(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def forward(self):
                connection = HTTPConnection('127.0.0.1', backend_port, timeout=5)
                headers = {key: self.headers[key] for key in ('Authorization', 'Content-Length',
                           'Content-Type', 'If-Match', 'If-None-Match') if key in self.headers}
                seen.append((self.path, headers.get('Authorization') == 'Bearer ' + 'a' * 64,
                             'Authorization' in headers))
                try:
                    length = int(headers.get('Content-Length', '0'))
                    connection.request(self.command, self.path, self.rfile.read(length), headers)
                    response = connection.getresponse()
                    content = response.read()
                    self.send_response(response.status)
                    for key, value in response.getheaders():
                        if key.lower() not in ('date', 'server'):
                            self.send_header(key, value)
                    self.end_headers()
                    self.wfile.write(content)
                finally:
                    connection.close()

            do_GET = do_HEAD = do_POST = do_PUT = forward

        with subprocess.Popen(base, env=os.environ | config,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as server:
            try:
                import select
                from urllib.parse import urlsplit
                assert server.stdout is not None
                self.assertTrue(select.select([server.stdout], [], [], 5)[0])
                startup_line = server.stdout.readline()
                startup = json.loads(startup_line)
                self.assertEqual(set(startup), {'url', 'data'})
                backend_port = urlsplit(startup['url']).port
                edge = HTTPServer(('127.0.0.1', 0), Edge)
                edge.socket = self.tls.wrap_socket(edge.socket, server_side=True)
                url = self.start(edge)
                def manage(*args):
                    return self.client(url, *(['--anonymous'] if anonymous else []), *args, auth=not anonymous)

                listed = self.client(url, 'list')
                self.assertEqual((listed.returncode, json.loads(listed.stdout)), (0, []))
                artifacts = self.root / 'artifacts'
                artifacts.mkdir()
                (artifacts / 'sample.txt').write_bytes(b'synthetic')
                create_args = ('create', '--spec', 'examples/sample.json', '--source', str(artifacts))
                if anonymous:
                    for flags, diagnostic in (([], 'credential'),
                                              (['--anonymous', '--token-file', str(self.token)], 'not allowed')):
                        refused = self.client(url, *flags, *create_args, auth=False)
                        self.assertEqual((refused.returncode, refused.stdout), (1, ''))
                        self.assertIn(diagnostic, json.loads(refused.stderr)['error'])
                    self.assertFalse(any(path.startswith('/manage/') for path, _, _ in seen))
                create = manage(*create_args)
                self.assertEqual(create.returncode, 0, create.stderr)
                self.assertEqual(json.loads(create.stdout)['revision'], 'r1')
                result = manage('state', 'sample')
                self.assertEqual(result.returncode, 0, result.stderr)
                state = json.loads(result.stdout)
                self.assertEqual(state['current'], 'r1')
                spec = json.loads(Path('examples/sample.json').read_bytes())
                spec_file = self.root / 'append.json'
                spec_file.write_text(json.dumps(dict(spec, revision='r2')))
                (artifacts / 'sample.txt').write_bytes(b'changed synthetic bytes')
                append = manage('append', '--spec', str(spec_file), '--source', str(artifacts), '--match', state['etag'])
                self.assertEqual(append.returncode, 0, append.stderr)
                self.assertEqual(json.loads(append.stdout)['revision'], 'r2')
                latest = json.loads(manage('state', 'sample').stdout)
                archive = manage('archive', 'sample', '--match', latest['etag'])
                self.assertEqual(archive.returncode, 0, archive.stderr)
                archived = json.loads(archive.stdout)
                self.assertTrue(archived['archived'])
                self.assertEqual(self.store.list(), [])
                restore = manage('restore', 'sample', '--match', archived['etag'])
                self.assertEqual(restore.returncode, 0, restore.stderr)
                self.assertFalse(json.loads(restore.stdout)['archived'])
                self.assertEqual(self.store.history('sample'), {'current': 'r2', 'revisions': ['r1', 'r2']})
                if anonymous:
                    for revision, data in (('r1', b'synthetic'), ('r2', b'changed synthetic bytes')):
                        output = self.root / revision
                        downloaded = self.client(url, 'download', 'sample', '--revision', revision,
                                                 'sample.txt', '--output', str(output), auth=False)
                        self.assertEqual(downloaded.returncode, 0, downloaded.stderr)
                        self.assertEqual(output.read_bytes(), data)
                self.assertIn(('/api/projects', False, False), seen)
                self.assertIn(('/manage/v1/projects/sample', not anonymous, not anonymous), seen)
                if anonymous:
                    self.assertFalse(any(present for _, _, present in seen))
                self.assertNotIn('a' * 64, startup_line + create.stdout + create.stderr)
                with closing(HTTPConnection('127.0.0.1', backend_port, timeout=3)) as direct:
                    direct.request('GET', '/')
                    view = direct.getresponse()
                    self.assertEqual(view.status, 200)
                    self.assertNotIn(b'a' * 64, view.read())
            finally:
                if server.poll() is None:
                    server.send_signal(signal.SIGINT)
                out, err = server.communicate(timeout=5)
                self.assertEqual((server.returncode, out, err), (0, '', ''))

    def test_verify_tls_no_redirect_and_credential_file_protection(self):
        class Redirect(BaseHTTPRequestHandler):
            hits = 0
            def do_GET(self):
                type(self).hits += 1
                self.send_response(301)
                self.send_header('Location', 'https://localhost:1/')
                self.end_headers()
            def log_message(self, format, *args):
                pass
        redirect = HTTPServer(('127.0.0.1', 0), Redirect)
        redirect.socket = self.tls.wrap_socket(redirect.socket, server_side=True)
        url = self.start(redirect)
        bounced = self.client(url, 'state', 'tile')
        self.assertIn('301', json.loads(bounced.stderr)['error'])
        self.assertEqual(Redirect.hits, 1)
        for bad in (url.replace('https:', 'http:'), url.replace('localhost', '127.0.0.1'), url + '/path'):
            with self.subTest(url=bad):
                self.assertNotEqual(self.client(bad, 'state', 'tile').returncode, 0)
        self.assertNotEqual(self.client(url, 'state', 'tile', trust=False).returncode, 0)
        self.token.chmod(0o644)
        unsafe = self.client(url, 'state', 'tile')
        self.assertIn('protected', json.loads(unsafe.stderr)['error'].lower())
        self.assertFalse(self.store.root.exists())

    def test_read_client_download_checks_hash_and_never_overwrites(self):
        artifacts = self.root / 'artifacts'
        artifacts.mkdir()
        (artifacts / 'sample.txt').write_bytes(b'synthetic')
        self.store.publish(json.loads(Path('examples/sample.json').read_bytes()), artifacts)
        listener = make_server(self.store, 0)
        listener.socket = self.tls.wrap_socket(listener.socket, server_side=True)
        url = self.start(listener)
        self.token.unlink()  # Ordinary reads do not try to load even an unnecessarily supplied token file.
        out = self.root / 'verified.txt'
        args = ('download', 'sample', '--revision', 'r1', 'sample.txt', '--output', str(out))
        served = self.client(url, *args)
        self.assertEqual(served.returncode, 0, served.stderr)
        self.assertEqual(out.read_bytes(), b'synthetic')
        self.assertNotEqual(self.client(url, *args).returncode, 0)
        self.assertEqual(out.read_bytes(), b'synthetic')
