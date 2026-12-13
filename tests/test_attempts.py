"""Revision-scoped physical observations, attachment integrity and atomic visibility."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from printbench.server import make_server
from printbench.store import BenchError, StateChanged, Store


class AttemptTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name).resolve()
        self.store = Store(self.source / 'library')
        self.project = self.store.root / 'tray'
        self.path = self.project / 'attempts/r1/first'
        self.revision = dict(id='tray', revision='r1', name='Tray', notes='Small tray',
                             dimensions_mm=[10, 20, 30], requirements=['Flat'], artifacts=['tray.stl'])
        self.spec = dict(id='first', printer='A1', material='PETG', feedback='Loose fit', result='failed')
        (self.source / 'tray.stl').write_bytes(b'model')
        (self.source / 'print.jpg').write_bytes(b'photo')
        (self.source / 'profile.ini').write_bytes(b'settings')
        self.published = self.store.publish(self.revision, self.source)

    def record(self, **changes):
        return self.store.record_attempt('tray', 'r1', dict(self.spec, **changes), self.source)

    def attempts(self):
        return self.store.attempts('tray', 'r1')

    def file(self, name='print.jpg'):
        return self.store.attempt_file('tray', 'r1', 'first', name)

    def test_record_for_historical_revision_without_altering_checks_or_artifacts(self):
        self.assertEqual(self.attempts(), [])
        current = self.store.publish(dict(self.revision, revision='r2'), self.source)
        history = self.store.history('tray')
        first = self.record(layer_height_mm=.2, infill_percent=0, attachments=['print.jpg', 'profile.ini'])
        self.assertEqual(datetime.fromisoformat(first['recorded_at']).tzinfo, timezone.utc)
        self.assertEqual((first['project'], first['revision'], first['id']), ('tray', 'r1', 'first'))
        self.assertEqual(first['attachments'][0], dict(name='print.jpg', bytes=5,
                                                      sha256=hashlib.sha256(b'photo').hexdigest()))
        (self.source / 'print.jpg').write_bytes(b'newer')
        self.assertEqual(self.file(), (b'photo', first['attachments'][0]))
        self.assertEqual(self.file('profile.ini'), (b'settings', first['attachments'][1]))
        second = self.record(id='again', result='passed', infill_percent=100, feedback='Fits ✓')
        self.assertEqual(second['attachments'], [])
        self.assertEqual(self.attempts(), [first, second])
        self.assertEqual(self.store.attempts('tray', 'r2'), [])
        other = self.store.record_attempt('tray', 'r2', self.spec)
        self.assertEqual(self.store.attempts('tray', 'r2'), [other])
        self.assertEqual(self.store.history('tray'), history)
        self.assertEqual(self.store.get('tray', 'r1'), self.published)
        self.assertEqual(self.store.get('tray'), current)
        self.assertEqual(self.store.artifact('tray', 'r1', 'tray.stl')[0], b'model')
        self.store.publish(dict(self.revision, revision='r3'), self.source)
        self.assertEqual(self.attempts(), [first, second])

    def test_invalid_specs_and_unpublished_revisions_never_write(self):
        before = self.store.state('tray')
        for field, values in {
            'id': ['', '../first', 'UPPER', None], 'printer': [1, ' ', 'x' * 257], 'material': ['', None],
            'feedback': [None, '\n', 'x' * 10001], 'result': [True, 'unknown', 'pass'],
            'layer_height_mm': [True, 0, -1, float('nan'), float('inf'), 10**400],
            'infill_percent': [False, -1, 101, float('nan'), '50'], 'unknown': ['extra'],
            'attachments': [None, 'print.jpg', ['../x'], ['manifest.json'], ['a', 'a'], [1], ['x'] * 101],
        }.items():
            for value in values:
                with self.subTest(field=field, value=value), self.assertRaises(BenchError):
                    self.record(**{field: value})
        for field in self.spec:
            with self.subTest(missing=field), self.assertRaises(BenchError):
                self.store.record_attempt('tray', 'r1', {k: v for k, v in self.spec.items() if k != field})
        with self.assertRaises(BenchError):
            self.store.record_attempt('tray', 'r1', dict(self.spec, attachments=['print.jpg']))
        for revision in ['../outside', 'unpublished']:
            with self.assertRaises(BenchError):
                self.store.record_attempt('tray', revision, self.spec)
            with self.assertRaises(BenchError):
                self.store.attempts('tray', revision)
        with self.assertRaises(FileNotFoundError):
            self.store.record_attempt('missing', 'r1', self.spec)
        # Exercise both the remaining read budget and the independent store guard.
        with patch('printbench.common.MAX_FILE', 12), self.assertRaisesRegex(BenchError, 'size limit'):
            self.record(attachments=['print.jpg', 'profile.ini'])
        with patch('printbench.attempts.MAX_FILE', 12), self.assertRaisesRegex(BenchError, '64 MiB total'):
            self.record(attachments=['print.jpg', 'profile.ini'])
        self.assertEqual(self.store.state('tray'), before)
        self.assertFalse((self.project / 'attempts').exists())

    def test_legacy_index_is_unchanged_by_read_and_upgraded_on_first_attempt(self):
        index = self.project / 'project.json'
        legacy = dict(schema=1, id='tray', revisions=['r1'], current='r1')
        index.write_text(json.dumps(legacy))
        self.assertEqual(self.attempts(), [])
        self.assertEqual(json.loads(index.read_text()), legacy)
        self.assertFalse((self.project / 'attempts').exists())
        with self.assertRaises(BenchError):
            self.store.attempt_file('tray', 'r1', None, 'x')
        entry = self.record()
        self.assertEqual(self.attempts(), [entry])
        self.assertEqual(self.store.get('tray'), self.published)
        self.assertFalse(self.store.state('tray')[1]['archived'])

    def test_duplicate_and_stale_attempts_do_not_overwrite(self):
        old, _ = self.store.state('tray')
        entry = self.store._record_attempt('tray', 'r1', self.spec, {}, expected=old)
        current, _ = self.store.state('tray')
        self.assertNotEqual(old, current)
        with self.assertRaises(StateChanged):
            self.store._record_attempt('tray', 'r1', dict(self.spec, id='new'), {}, expected=old)
        with self.assertRaises(BenchError):
            self.record(feedback='changed')
        self.assertEqual(self.store.state('tray')[0], current)
        self.assertEqual(self.attempts(), [entry])

    def test_attempts_are_committed_atomically_and_survive_lost_acknowledgement(self):
        replace = os.replace

        def fail_after_replace(*args, **kwargs):
            self.assertEqual(self.attempts(), [])
            with self.assertRaises(FileNotFoundError):
                self.file()
            replace(*args, **kwargs)
            raise OSError('lost acknowledgement')

        with patch('printbench.store.os.replace', side_effect=OSError('disk full')), self.assertRaises(OSError):
            self.record(attachments=['print.jpg'])
        self.assertFalse(self.path.exists())
        self.assertFalse(list(self.project.rglob('.stage-*')))
        self.assertEqual(self.attempts(), [])
        with patch('printbench.store.os.replace', side_effect=fail_after_replace), self.assertRaises(OSError):
            self.record(attachments=['print.jpg'])
        self.assertEqual(self.attempts()[0]['id'], 'first')
        self.assertEqual(self.file()[0], b'photo')

    def test_ambiguous_commit_preserves_files_and_blocks_overwrite(self):
        from printbench.store import read_bytes
        def fail_reconciliation(fd, name, *args):
            if name == 'project.json' and self.path.exists():
                raise OSError('index unavailable')
            return read_bytes(fd, name, *args)

        with patch('printbench.store.os.replace', side_effect=OSError('replace failed')), \
                patch('printbench.store.read_bytes', side_effect=fail_reconciliation), \
                self.assertRaisesRegex(OSError, 'index unavailable'):
            self.record(attachments=['print.jpg'])
        self.assertEqual(self.attempts(), [])
        self.assertEqual((self.path / 'print.jpg').read_bytes(), b'photo')
        with self.assertRaisesRegex(BenchError, 'unpublished orphan'):
            self.record()

    def test_pages_isolate_damage_and_keep_order_across_new_appends(self):
        for n in range(22):
            self.record(id=f'run-{n}')
        broken = self.path.parent / 'run-20' / 'manifest.json'
        broken.write_text('damaged')
        with self.assertRaises(BenchError):
            self.attempts()
        first = self.store.attempt_page('tray', 'r1')
        self.assertEqual([r['id'] for r in first['reports']], [f'run-{n}' for n in range(21, 1, -1)])
        self.assertEqual(first['reports'][1], {'id':'run-20', 'unavailable':True})
        self.assertEqual(first['before'], 'run-2')
        self.record(id='late')
        older = self.store.attempt_page('tray', 'r1', first['before'])
        self.assertEqual([r['id'] for r in older['reports']], ['run-1', 'run-0'])
        self.assertIsNone(older['before'])
        with self.assertRaises(FileNotFoundError):
            self.store.attempt_page('tray', 'r1', 'unknown')

    def test_concurrent_writes_preserve_all_committed_attempts_and_revision(self):
        with ThreadPoolExecutor(max_workers=5) as pool:
            publish = pool.submit(self.store.publish, dict(self.revision, revision='r2'), self.source)
            attempts = list(pool.map(lambda i: self.record(id=f'try-{i}'), range(8)))
            self.assertEqual(self.store.get('tray'), publish.result())
        self.assertCountEqual(self.attempts(), attempts)

    def test_symlinks_orphans_and_unregistered_attachments_are_rejected(self):
        (self.source / 'link.jpg').symlink_to(self.source / 'print.jpg')
        with self.assertRaises(OSError):
            self.record(attachments=['link.jpg'])
        self.path.mkdir(parents=True)
        with self.assertRaises(BenchError):
            self.record()
        with self.assertRaises(FileNotFoundError):
            self.file()
        self.path.rmdir()
        self.record(attachments=['print.jpg'])
        for path in (self.path / 'print.jpg', self.path / 'manifest.json', self.path,
                     self.path.parent, self.path.parent.parent):
            original = path.with_name(path.name + '-original')
            path.rename(original)
            path.symlink_to(original, target_is_directory=original.is_dir())
            try:
                with self.subTest(path=path), self.assertRaises(OSError):
                    self.file()
            finally:
                path.unlink()
                original.rename(path)
        (self.path / 'secret.txt').write_bytes(b'not registered')
        for name in ['secret.txt', 'manifest.json', '../print.jpg']:
            with self.assertRaises(BenchError):
                self.file(name)

    def test_malformed_index_and_manifest_cannot_redirect_reads(self):
        entry = self.record(attachments=['print.jpg'])
        for changed in [dict(entry, revision='r2'), dict(entry, id='other'),
                        dict(entry, attachments=[dict(entry['attachments'][0], name='../print.jpg')])]:
            (self.path / 'manifest.json').write_text(json.dumps(changed))
            with self.assertRaises(BenchError):
                self.attempts()
        index = self.project / 'project.json'
        data = json.loads(index.read_text())
        for invalid in [[], {'r1': ['../first']}, {'r1': ['first', 'first']}, {'unknown': ['first']}]:
            index.write_text(json.dumps(dict(data, attempts=invalid)))
            with self.assertRaises(BenchError):
                self.store.state('tray')

    def test_cli_record_and_list(self):
        spec_path = self.source / 'attempt.json'

        def cli(command, *extra):
            return subprocess.run([sys.executable, '-m', 'printbench', '--data', self.store.root,
                                   command, 'tray', '--revision', 'r1', *extra],
                                  capture_output=True, text=True, timeout=10)

        spec_path.write_text(json.dumps(self.spec))
        first = cli('record-attempt', '--spec', spec_path)
        self.assertEqual(first.returncode, 0, first.stderr)
        spec_path.write_text(json.dumps(dict(self.spec, id='second', attachments=['print.jpg'])))
        missing = cli('record-attempt', '--spec', spec_path)
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn('error', json.loads(missing.stderr))
        second = cli('record-attempt', '--spec', spec_path, '--source', self.source)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(json.loads(cli('attempts').stdout), [json.loads(first.stdout), json.loads(second.stdout)])

    def test_read_only_http_integrity_and_archive_restore(self):
        server = make_server(self.store, 0)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02})
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        base = '/api/projects/tray/revisions/r1/attempts'
        pages = '/api/projects/tray/revisions/r1/attempt-pages'
        single = base + '/first'
        photo = single + '/files/print.jpg'

        def request(path, method='GET'):
            conn = HTTPConnection('127.0.0.1', server.server_port, timeout=5)
            try:
                conn.request(method, path)
                response = conn.getresponse()
                return response.status, response.read(), response.headers
            finally:
                conn.close()

        self.assertEqual(request(base)[:2], (200, b'[]'))
        self.assertEqual(request(base, 'PUT')[0], 405)
        self.assertEqual(request(single)[0], 404)
        entry = self.record(attachments=['print.jpg'])
        self.assertEqual(json.loads(request(single)[1]), entry)
        self.assertEqual(json.loads(request(pages)[1]), {'reports':[entry], 'before':None})
        self.assertEqual(json.loads(request(pages + '/first')[1]), {'reports':[], 'before':None})
        self.assertEqual(request(single, 'HEAD')[:2], (200, b''))
        self.assertEqual(json.loads(request(base)[1]), [entry])
        self.assertEqual(request(photo)[:2], (200, b'photo'))
        status, body, headers = request(photo, 'HEAD')
        self.assertEqual((status, body), (200, b''))
        self.assertEqual(headers['Content-Type'], 'image/jpeg')
        self.assertEqual(headers['X-Content-SHA256'], hashlib.sha256(b'photo').hexdigest())
        self.assertEqual(headers['Content-Length'], '5')
        archived, _ = self.store.set_archived('tray', True, self.store.state('tray')[0])
        for path in [base, pages, pages + '/first', single, photo]:
            for method in ['GET', 'HEAD']:
                self.assertEqual(request(path, method)[0], 404)
        with self.assertRaises(BenchError):
            self.record(id='hidden')
        self.store.set_archived('tray', False, archived)
        self.assertEqual(request(photo)[:2], (200, b'photo'))
        (self.path / 'print.jpg').write_bytes(b'other')
        for method in ['GET', 'HEAD']:
            self.assertEqual(request(photo, method)[0], 409)
