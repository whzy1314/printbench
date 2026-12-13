from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from unittest.mock import patch
from http.client import HTTPConnection, IncompleteRead
from io import BytesIO
import json
from pathlib import Path
import tempfile
import threading
import unittest
from zipfile import ZipFile

from printbench.export import revision_zip
from printbench.server import Handler, make_server
from printbench.store import BenchError, Store


class ExportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.store = Store(self.base / 'library')
        spec = dict(id='tray', revision='r1', name='Tray', requirements=['Wide'],
                    dimensions_mm=[1, 2, 3], notes='α', artifacts=['a.stl', 'b.txt', 'empty'])
        (self.base / 'a.stl').write_bytes(b'mesh' * 300000)
        (self.base / 'b.txt').write_bytes(b'note')
        (self.base / 'empty').touch()
        self.first = self.store.publish(spec, self.base)
        self.directory = self.store.root / 'tray/revisions/r1'
        (self.base / 'a.stl').write_bytes(b'new')
        self.store.publish(dict(spec, revision='r2'), self.base)

    def test_exact_historical_manifest_and_members_only(self):
        (self.directory / 'unlisted.txt').write_bytes(b'extra')
        with revision_zip(self.store, 'tray', 'r1') as (stream, size):
            self.assertEqual(stream.tell(), 0)
            data = stream.read()
            self.assertEqual(len(data), size)
        self.assertTrue(stream.closed)
        with revision_zip(self.store, 'tray', 'r1') as (repeat, _):
            self.assertEqual(repeat.read(), data)
        with ZipFile(BytesIO(data)) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(archive.namelist(), ['manifest.json', 'a.stl', 'b.txt', 'empty'])
            for name in archive.namelist():
                self.assertEqual(archive.read(name), (self.directory / name).read_bytes())

    def test_invalid_inputs_and_damaged_manifest_never_yield_bytes(self):
        for project, revision in [('tray', '../r1'), ('..', 'r1'), ('tray', 'unknown')]:
            with self.assertRaises(BenchError), revision_zip(self.store, project, revision):
                self.fail('unpublished revision exported')
        manifest = self.directory / 'manifest.json'
        for changes in [dict(revision='r2'), dict(artifacts=self.first['artifacts'] * 2),
                        dict(artifacts=[dict(self.first['artifacts'][0], name='../outside')]),
                        dict(schema=0), dict(artifacts=[dict(self.first['artifacts'][0], name='manifest.json')])]:
            with self.subTest(changes=changes):
                manifest.write_text(json.dumps(dict(self.first, **changes)))
                with self.assertRaises(BenchError), revision_zip(self.store, 'tray', 'r1'):
                    self.fail('malformed revision exported')

    def test_size_drift_and_total_size_limit(self):
        target = self.directory / 'b.txt'
        target.write_bytes(b'note with new trailing data')
        with self.assertRaisesRegex(BenchError, 'recorded size'), revision_zip(self.store,'tray','r1'):
            self.fail('size drift accepted')
        with patch('printbench.integrity.MAX_TOTAL', 12), self.assertRaisesRegex(BenchError, 'exceeds'), \
                revision_zip(self.store,'tray','r1'):
            self.fail('oversized revision exported')

    def test_links_and_corruption_fail_before_any_data_is_sent(self):
        target = self.directory / 'b.txt'
        target.unlink()
        target.symlink_to(self.base / 'b.txt')
        with self.assertRaises(OSError), revision_zip(self.store, 'tray', 'r1'):
            self.fail('symlink exported')
        target.unlink()
        target.write_bytes(b'fake')
        with self.assertRaises(BenchError), revision_zip(self.store, 'tray', 'r1'):
            self.fail('corrupt revision exported')

    def test_http_get_head_integrity_and_archive_visibility(self):
        server = make_server(self.store, 0)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02})
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def fetch(method):
            conn = HTTPConnection('127.0.0.1', server.server_port, timeout=5)
            try:
                conn.request(method, '/api/projects/tray/revisions/r1/archive.zip',
                             headers={'Connection': 'close'})
                # The client can receive Content-Length bytes while the server
                # is still closing the ZIP and releasing its export slot.
                with conn.sock.dup() as peer:
                    response = conn.getresponse()
                    body = response.read()
                    self.assertEqual(peer.recv(1), b'')
                    return response.status, response.headers, body
            finally:
                conn.close()

        # An idle client must not keep a slot or a temporary ZIP indefinitely.
        timeouts = []
        def headers(handler, *args):
            timeouts.append(handler.connection.gettimeout())
            return Handler.send_headers(handler, *args)
        with patch.object(server.RequestHandlerClass, 'send_headers', headers), \
                patch('printbench.server.shutil.copyfileobj', side_effect=TimeoutError('client stopped reading')):
            for _ in range(3):
                with self.assertRaises(IncompleteRead):
                    fetch('GET')
        self.assertTrue(all(timeout and 0 < timeout <= 30 for timeout in timeouts))

        # Slow downloads hold their slots until the response completes.
        entered = threading.Barrier(3, timeout=5)
        release = threading.Event()

        @contextmanager
        def stalled(*args):
            with revision_zip(*args) as bundle:
                entered.wait()
                release.wait(5)
                yield bundle

        with patch('printbench.export.revision_zip', stalled), ThreadPoolExecutor(2) as pool:
            downloads = [pool.submit(fetch, 'GET') for _ in range(2)]
            try:
                entered.wait()
                self.assertEqual(fetch('GET')[0], 503)
            finally:
                release.set()
            self.assertEqual([d.result()[0] for d in downloads], [200, 200])

        status, headers, body = fetch('GET')
        self.assertEqual(status, 200)
        self.assertEqual(headers['Content-Type'], 'application/zip')
        self.assertIn('tray-r1.zip', headers['Content-Disposition'])
        self.assertEqual(headers['Cache-Control'], 'no-store')
        with ZipFile(BytesIO(body)) as archive:
            self.assertEqual(json.loads(archive.read('manifest.json')), self.first)
        status, headers, empty = fetch('HEAD')
        self.assertEqual((status, empty, int(headers['Content-Length'])), (200, b'', len(body)))
        (self.directory / 'b.txt').write_bytes(b'fake')
        for method in ('GET', 'HEAD'):
            status, headers, body = fetch(method)
            self.assertEqual(status, 409)
            self.assertNotIn('Content-Disposition', headers)
            self.assertFalse(body.startswith(b'PK'))
        self.store.set_archived('tray', True, self.store.state('tray')[0])
        for method in ('GET', 'HEAD'):
            self.assertEqual(fetch(method)[0], 404)
