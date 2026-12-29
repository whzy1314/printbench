"""CLI for the hosted PrintBench read and management APIs (HTTPS only)."""
import hashlib
from http.client import HTTPException, HTTPSConnection
import json
from pathlib import Path
import re
import ssl
import sys
from urllib.parse import urlsplit

from . import __version__, insights
from .common import (BenchError, MAX_FILE, MAX_JSON, VERSION, Parser, directory, filename,
                     identifier, local_content, read_bytes, read_json, validate_spec, write_bytes)
from .protocol import MAX_ARTIFACT_BYTES, PREFIX, read_token

READ_PREFIX = '/api/projects'


def request(args, path, *, method='GET', headers=None, body=None, limit=MAX_JSON * 4):
    url = urlsplit(args.url)
    if (url.scheme != 'https' or url.hostname is None or url.username is not None or url.password is not None
            or url.path not in ('', '/') or url.query or url.fragment
            or re.search(r'[\x00-\x20\x7f\\?#]', args.url)):
        raise BenchError('Expected an approved HTTPS origin, without credentials, path, query or fragment')
    headers = {'Cache-Control': 'no-store', **(headers or {})}
    if path.startswith(PREFIX) and not args.anonymous:
        if args.token_file is None:
            raise BenchError('Management requires a protected credential file or explicit --anonymous')
        try:
            token = read_token(args.token_file.absolute())
        except OSError:
            raise BenchError('Protected credential file unavailable') from None
        headers['Authorization'] = 'Bearer ' + token
    tls = ssl.create_default_context(cafile=args.ca_file)
    with_connection = HTTPSConnection(url.hostname, url.port, timeout=65, context=tls)
    try:
        with_connection.request(method, path, body=body, headers=headers)
        response = with_connection.getresponse()
        if response.status != (201 if method == 'PUT' else 200):
            raise BenchError(f'PrintBench HTTP {response.status}; no retry was sent. Read back before another write.')
        data = response.read(limit + 1)
        if len(data) > limit:
            raise BenchError('Response exceeds the client limit')
        return data, response.getheader('ETag')
    finally:
        with_connection.close()


class HostedReader:
    """Expose the same read operations as Store using only ordinary HTTPS routes."""
    def __init__(self, args):
        self.args = args

    def catalog(self):
        data, _ = request(self.args, '/api/catalog', limit=16 * MAX_JSON)
        return json.loads(data)

    def get(self, project, revision):
        path = f'{READ_PREFIX}/{identifier(project)}/revisions/{identifier(revision)}'
        data, _ = request(self.args, path, limit=2 * MAX_JSON)
        return json.loads(data)

    def attempt_page(self, project, revision, before):
        path = f'{READ_PREFIX}/{identifier(project)}/revisions/{identifier(revision)}/attempt-pages'
        if before is not None:
            path += '/' + identifier(before)
        data, _ = request(self.args, path, limit=16 * MAX_JSON)
        return json.loads(data)

    def history(self, project):
        data, _ = request(self.args, f'{READ_PREFIX}/{identifier(project)}/history')
        return json.loads(data)

    def annotations(self, project, revision):
        path = f'{READ_PREFIX}/{identifier(project)}/revisions/{identifier(revision)}/annotations'
        data, _ = request(self.args, path, limit=16 * MAX_JSON)
        return json.loads(data)


def upload(args):
    with directory(args.spec.absolute().parent) as source:
        spec = read_json(source, args.spec.name)
    if args.command == 'record-attempt':
        target = f'{identifier(args.project)}/revisions/{identifier(args.revision)}/attempts'
        attachments = local_content(spec, args.source)
        files = [attachments[name] for name in spec.get('attachments', [])]
    else:
        validate_spec(spec)
        target = spec['id']
        files = []
        total = 0
        with directory(args.source) as source:
            for name in spec['artifacts']:
                data = read_bytes(source, name, min(MAX_FILE, MAX_ARTIFACT_BYTES - total))
                total += len(data)
                files.append(data)
    meta = json.dumps({'spec': spec, 'sizes': list(map(len, files))}, ensure_ascii=False, allow_nan=False).encode()
    if len(meta) > MAX_JSON:
        raise BenchError('Upload metadata exceeds 1 MiB')
    return target, b''.join([len(meta).to_bytes(4, 'big'), meta, *files])


def main():
    try:
        parser = Parser(description=__doc__)
        parser.add_argument('--version', action='version', version=f'PrintBench {__version__}')
        parser.add_argument('--url', required=True, help='approved HTTPS origin')
        access = parser.add_mutually_exclusive_group()
        access.add_argument('--token-file', type=Path, help='owner-only credential file (management only)')
        access.add_argument('--anonymous', action='store_true', help='explicit opt-in to anonymous management')
        parser.add_argument('--ca-file', help='optional approved CA bundle; TLS verification is mandatory')
        commands = parser.add_subparsers(dest='command', required=True)
        commands.add_parser('list')
        insights.add_commands(commands)
        for name in ('get', 'history', 'attempts', 'download', 'state', 'archive', 'restore'):
            command = commands.add_parser(name)
            command.add_argument('project')
            if name in ('get', 'download', 'attempts'):
                command.add_argument('--revision', required=name != 'get')
            if name == 'attempts':
                command.add_argument('--page', nargs='?', const='', metavar='BEFORE',
                                     help='read up to 20 newest reports, optionally before the given ID')
            if name == 'download':
                command.add_argument('name')
                command.add_argument('--attempt', help='download an attachment from this print attempt')
                command.add_argument('--output', type=Path, required=True)
            if name in ('archive', 'restore'):
                command.add_argument('--match', required=True, help='exact quoted ETag from state')
        for name in ('create', 'append', 'record-attempt'):
            command = commands.add_parser(name)
            if name == 'record-attempt':
                command.add_argument('project')
                command.add_argument('--revision', required=True)
            command.add_argument('--spec', type=Path, required=True)
            command.add_argument('--source', type=Path, required=name != 'record-attempt')
            if name != 'create':
                command.add_argument('--match', required=True, help='exact quoted ETag from state')
        args = parser.parse_args()
        operation = args.command
        match = getattr(args, 'match', None)
        if match is not None and (len(match) != 34 or match[0] != '"' or match[-1] != '"'
                                  or not VERSION.fullmatch(match[1:-1])):
            raise BenchError('Expected the exact quoted ETag from management state')
        precondition = {'If-Match': match} if match else {'If-None-Match': '*'}
        if operation in insights.COMMANDS:
            result = insights.run(HostedReader(args), args)
        elif operation in ('create', 'append', 'record-attempt'):
            target, body = upload(args)
            data, _ = request(args, PREFIX + target, method='PUT', body=body,
                              headers={'Content-Type': 'application/octet-stream', **precondition})
            result = json.loads(data)
        elif operation in ('state', 'archive', 'restore'):
            path = PREFIX + identifier(args.project) + '/' + operation
            if operation == 'state':
                data, tag = request(args, path)
            else:
                data, tag = request(args, path, method='POST', body=b'', headers=precondition)
            if tag is None or not re.fullmatch(r'"[a-f0-9]{32}"', tag):
                raise BenchError('Response has no valid project ETag; read back before writing')
            result = json.loads(data) | {'etag': tag}
        else:
            path = READ_PREFIX
            if operation != 'list':
                path += '/' + identifier(args.project)
            if operation == 'history':
                path += '/history'
            if getattr(args, 'revision', None) is not None:
                path += '/revisions/' + identifier(args.revision)
            attempt = identifier(args.attempt) if getattr(args, 'attempt', None) is not None else None
            paged = operation == 'attempts' and args.page is not None
            if paged:
                path += '/attempt-pages'
                if args.page:
                    path += '/' + identifier(args.page)
            elif operation == 'attempts' or attempt:
                path += '/attempts'
            if attempt:
                path += '/' + attempt
            large = operation in ('list', 'attempts')
            data, _ = request(args, path, limit=(16 if large else 2) * MAX_JSON)
            result = json.loads(data)
            if operation == 'attempts':
                reports = result['reports'] if paged else result
                if not isinstance(reports, list):
                    raise BenchError('Invalid print history')
                for report in reports:
                    identifier(report['id'])
                    if paged and report == {'id': report['id'], 'unavailable': True}:
                        continue
                    if (report.get('project'), report.get('revision')) != (args.project, args.revision):
                        raise BenchError('Print attempt identity mismatch')
            if operation == 'download':
                name = filename(args.name)
                if attempt:
                    if (result['id'], result['project'], result['revision']) != (attempt, args.project, args.revision):
                        raise BenchError('Print attempt identity mismatch')
                    files = result['attachments']
                else:
                    files = result['artifacts']
                entry = next((item for item in files if item['name'] == name), None)
                if entry is None:
                    raise BenchError('File is not in the selected manifest')
                data, _ = request(args, f'{path}/files/{name}', limit=MAX_FILE)
                sha = hashlib.sha256(data).hexdigest()
                if len(data) != entry['bytes'] or sha != entry['sha256']:
                    raise BenchError('Download does not match the selected manifest')
                with directory(args.output.absolute().parent) as parent:
                    write_bytes(parent, args.output.name, data)
                result = {'bytes': len(data), 'sha256': sha}
        print(json.dumps(result, ensure_ascii=False, allow_nan=False))
        return 0
    except BenchError as exc:
        error = str(exc)
    except (OSError, HTTPException, ValueError, TypeError, KeyError, RecursionError):
        error = 'PrintBench request or local I/O failed; no retry was sent. Verify TLS, paths and current state.'
    print(json.dumps({'error': error}), file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
