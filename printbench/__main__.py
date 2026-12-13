import json
import os
from pathlib import Path
import signal
import sys
import threading

from . import __version__, insights
from .common import BenchError, Parser, directory, read_json
from .store import Store

DEFAULT_DATA = Path.home() / '3d-projects/printbench-data'


def serve_library(store, args):
    from .server import make_server

    if any(f"PRINTBENCH_MANAGEMENT_{key}" in os.environ
           for key in ("PORT", "HOST", "CERT_FILE", "KEY_FILE", "PROXY_CA_FILE")):
        raise BenchError("Obsolete management listener configuration; use the matching chart")
    shutdown_probe = os.environ.get('PRINTBENCH_MANAGEMENT_SHUTDOWN_PROBE')
    if shutdown_probe not in (None, '1'):
        raise BenchError('Set the management shutdown probe opt-in to 1 or omit it')
    anonymous = os.environ.get('PRINTBENCH_MANAGEMENT_ANONYMOUS')
    if anonymous not in (None, '1'):
        raise BenchError('Set PRINTBENCH_MANAGEMENT_ANONYMOUS to 1 or omit it')
    with make_server(store, args.port, host=args.host, management_token_file=args.management_token_file,
                     management_proof_file=os.environ.get('PRINTBENCH_MANAGEMENT_PROOF_FILE'),
                     shutdown_probe=shutdown_probe == '1', anonymous=anonymous == '1') as server:
        if anonymous:
            signals = {signal.SIGINT, signal.SIGTERM}
            signal.pthread_sigmask(signal.SIG_BLOCK, signals)

            def stop():
                signal.sigwait(signals)
                server.shutdown()  # Must run off the serve_forever thread.

            threading.Thread(target=stop, daemon=True).start()
        print(json.dumps({"url": f"http://127.0.0.1:{server.server_port}", "data": str(store.root)}), flush=True)
        server.serve_forever()


def main():
    try:
        parser = Parser(description='PrintBench local JSON CLI (no printer actions)')
        parser.add_argument('--version', action='version', version=f'PrintBench {__version__}')
        parser.add_argument('--data', type=Path, default=DEFAULT_DATA)
        commands = parser.add_subparsers(dest='command', required=True)
        commands.add_parser('list')
        commands.add_parser('verify', help='audit indexed library content, including archived projects')
        insights.add_commands(commands)
        get = commands.add_parser('get')
        get.add_argument('id')
        get.add_argument('--revision')
        publish = commands.add_parser('publish')
        publish.add_argument('--spec', type=Path, required=True)
        publish.add_argument('--source', type=Path, required=True)
        for name in ('attempts', 'record-attempt'):
            command = commands.add_parser(name)
            command.add_argument('project')
            command.add_argument('--revision', required=True)
            if name == 'record-attempt':
                command.add_argument('--spec', type=Path, required=True)
                command.add_argument('--source', type=Path, help='required for attachments')
        serve = commands.add_parser('serve')
        serve.add_argument('--port', type=int, default=8765)
        serve.add_argument('--host', default=os.environ.get('PRINTBENCH_HOST'),
                           help='canonical DNS hostname to opt in to a network listener')
        serve.add_argument('--management-token-file', type=Path,
                           default=os.environ.get('PRINTBENCH_MANAGEMENT_TOKEN_FILE'))
        args = parser.parse_args()
        store = Store(args.data)
        if args.command in insights.COMMANDS:
            result = insights.run(store, args)
        elif args.command == 'verify':
            from .integrity import verify
            result = verify(store)
        elif args.command == 'list':
            result = store.list()
        elif args.command == 'get':
            result = store.get(args.id, args.revision)
        elif args.command == 'attempts':
            result = store.attempts(args.project, args.revision)
        elif args.command in ('publish', 'record-attempt'):
            with directory(args.spec.absolute().parent) as fd:
                spec = read_json(fd, args.spec.name)
            if args.command == 'publish':
                result = store.publish(spec, args.source)
            else:
                result = store.record_attempt(args.project, args.revision, spec, args.source)
        else:
            serve_library(store, args)
            return 0
        print(json.dumps(result, ensure_ascii=False, allow_nan=False))
        return 1 if args.command == 'verify' and not result['ok'] else 0
    except (BenchError, OSError, UnicodeError, json.JSONDecodeError) as exc:
        print(json.dumps({'error':str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 0


if __name__ == '__main__':
    sys.exit(main())
