"""The offline verifier checks the committed library without changing it."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from printbench.integrity import verify
from printbench.store import Store
from test_store import snapshot


class IntegrityTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.store = Store(self.base / 'library')
        self.project = self.store.root / 'tray'
        self.spec = dict(id='tray', name='Tray', revision='r1', requirements=['Flat'],
                         dimensions_mm=[2, 3, 4], notes='First', artifacts=['base.stl', 'note.txt'])
        (self.base / 'base.stl').write_bytes(b'solid')
        (self.base / 'note.txt').write_bytes(b'note')

    def publish(self):
        self.store.publish(self.spec, self.base)
        self.store.publish(dict(self.spec, revision='r2'), self.base)
        self.store.record_attempt('tray', 'r1', dict(id='fit', printer='A1', material='PLA',
                                  feedback='OK', result='passed', attachments=['note.txt']), self.base)
        self.store.set_archived('tray', True, self.store.state('tray')[0])

    def cli(self):
        return subprocess.run([sys.executable, '-m', 'printbench', '--data', str(self.store.root), 'verify'],
                              text=True, capture_output=True, timeout=10)

    def test_missing_empty_or_busy_library(self):
        self.assertFalse(verify(self.store)['ok'])
        self.assertFalse(self.store.root.exists())
        self.store.root.mkdir()
        self.assertTrue(verify(self.store)['ok'])
        with self.store._writer():
            self.assertFalse(verify(self.store)['ok'])

    def test_empty_attempt_staging_parent_and_orphan_are_distinguished(self):
        self.store.publish(self.spec, self.base)
        parent = self.project / 'attempts/r1'
        parent.mkdir(parents=True)
        self.assertTrue(verify(self.store)['ok'])
        (parent / '.stage-x').mkdir()
        self.assertEqual(verify(self.store)['issues'][0]['path'], 'tray/attempts/r1/.stage-x')

    def test_report_time_is_valid_and_includes_timezone(self):
        self.publish()
        path = self.project / 'attempts/r1/fit/manifest.json'
        record = json.loads(path.read_bytes())
        for value in ('not a timestamp', '2026-11-30T09:00:00'):
            with self.subTest(value=value):
                path.write_text(json.dumps(dict(record, recorded_at=value)))
                self.assertFalse(verify(self.store)['ok'])

    def test_all_revisions_attempts_archived_and_legacy(self):
        self.publish()
        self.store.publish(dict(self.spec, id='other'), self.base)
        legacy = self.store.root / 'other/project.json'
        legacy.write_text(json.dumps(dict(schema=1, id='other', current='r1', revisions=['r1'])))
        before = snapshot(self.store.root)
        expected = dict(ok=True, projects=2, archived=1, revisions=3, attempts=1, annotations=0, files=7, issues=[])
        self.assertEqual(verify(self.store), expected)
        cli = self.cli()
        self.assertEqual(cli.returncode, 0, cli.stderr)
        self.assertEqual(json.loads(cli.stdout), expected)
        self.assertEqual(snapshot(self.store.root), before)

    def test_collects_independent_failures_and_never_follows_links(self):
        self.publish()
        (self.project / 'revisions/r1/base.stl').write_bytes(b'wrong')
        (self.project / 'revisions/r1/note.txt').unlink()
        link = self.project / 'revisions/r2/base.stl'
        link.unlink()
        link.symlink_to(self.base / 'base.stl')
        (self.project / 'attempts/r1/fit/note.txt').write_bytes(b'junk')
        (self.project / 'attempts/r1/unpublished').mkdir()
        (self.project / 'revisions/.stage-test').mkdir()
        (self.project / 'revisions/r2/extra').touch()
        (self.store.root / 'unindexed').mkdir()
        (self.store.root / 'redirect').symlink_to(self.base, target_is_directory=True)
        before = snapshot(self.store.root)
        cli = self.cli()
        self.assertNotEqual(cli.returncode, 0)
        result = json.loads(cli.stdout)
        self.assertFalse(result['ok'])
        paths = {issue['path'] for issue in result['issues']}
        self.assertEqual(paths, {'tray/revisions/r1/base.stl', 'tray/revisions/r1/note.txt',
                                 'tray/revisions/r2/base.stl', 'tray/attempts/r1/fit/note.txt',
                                 'tray/attempts/r1/unpublished', 'tray/revisions/.stage-test',
                                 'tray/revisions/r2/extra', 'unindexed/project.json', 'redirect'})
        self.assertEqual(snapshot(self.store.root), before)

    def test_malformed_index_report_and_revision_are_independent(self):
        self.publish()
        self.store.publish(dict(self.spec, id='other'), self.base)
        (self.store.root / 'other/project.json').write_text('invalid')
        (self.project / 'attempts/r1/fit/manifest.json').write_text('{}')
        manifest = self.project / 'revisions/r1/manifest.json'
        data = json.loads(manifest.read_text())
        data['status']['physical'] = 'passed'  # no evidence
        manifest.write_text(json.dumps(data))
        result = verify(self.store)
        self.assertFalse(result['ok'])
        self.assertEqual({error['path'] for error in result['issues']},
                         {'other/project.json', 'tray/attempts/r1/fit/manifest.json',
                          'tray/revisions/r1/manifest.json'})

    def test_escaped_unknown_filename_is_valid_json(self):
        self.store.root.mkdir()
        with patch('printbench.integrity.os.listdir', return_value=['bad-\udcff']):
            result = verify(self.store)
        self.assertFalse(result['ok'])
        self.assertEqual(result['issues'][0]['path'], r'bad-\udcff')
        json.dumps(result, ensure_ascii=False).encode('utf-8')

    def test_leftover_pointer_unknown_revision_and_oversized_report(self):
        self.publish()
        (self.project / '.pointer-x').touch()
        (self.project / 'attempts/unpublished').mkdir()
        path = self.project / 'attempts/r1/fit/manifest.json'
        record = json.loads(path.read_bytes())
        attachment, = record['attachments']
        record['attachments'].append(dict(attachment, name='large.txt', bytes=64*1024*1024))
        path.write_text(json.dumps(record))
        issues = {row['path']: row['error'] for row in verify(self.store)['issues']}
        self.assertEqual(issues['tray/.pointer-x'], 'Unindexed entry')
        self.assertEqual(issues['tray/attempts/unpublished'], 'Unindexed entry')
        self.assertIn('exceed', issues['tray/attempts/r1/fit/manifest.json'])
