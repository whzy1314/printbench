"""The same machine-readable reports must work locally and across read-only HTTPS."""
import json
from pathlib import Path
import shutil
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from printbench.server import make_server
from printbench.store import Store


class InsightTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name).resolve()
        self.store = Store(self.source / 'library')
        self.spec = dict(id='box', revision='r1', name='Test box', requirements=['Lid fits'],
                         dimensions_mm=[12, 8, 5], notes='Original', artifacts=['lid.stl', 'proof.txt'],
                         status={'mesh': 'passed'}, status_evidence={'mesh': 'proof.txt'})
        (self.source / 'lid.stl').write_bytes(b'model')
        (self.source / 'proof.txt').write_bytes(b'original')
        self.first = self.store.publish(self.spec, self.source)
        self.run_spec = dict(printer='A1', material='PETG', result='failed', feedback='Too tight',
                             layer_height_mm=0.2, infill_percent=0)

    def cli(self, *args, url=None, error=False):
        command = (['printbench.client', '--url', url, '--ca-file', str(self.source / 'cert.pem')]
                   if url else ['printbench', '--data', str(self.store.root)])
        result = subprocess.run([sys.executable, '-m', *command, *args],
                                capture_output=True, text=True, timeout=8)
        if error:
            self.assertEqual(result.returncode, 1, result)
            self.assertEqual(result.stdout, '')
            return json.loads(result.stderr)['error']
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def report(self, key, **changes):
        return self.store.record_attempt('box', 'r1', dict(self.run_spec, id=key, **changes), self.source)

    def test_diff_distinguishes_same_named_evidence_from_model_changes(self):
        (self.source / 'proof.txt').write_bytes(b'updated')
        (self.source / 'extra.txt').write_bytes(b'additional')
        second = self.store.publish(dict(self.spec, revision='r2', dimensions_mm=[13, 8, 5], notes='Wider', tags=['functional'],
                                         artifacts=['proof.txt', 'extra.txt', 'lid.stl']), self.source)
        diff = self.cli('diff', 'box', '--from', 'r1', '--to', 'r2')
        self.assertEqual(diff['fields']['tags'], {'before': [], 'after': ['functional']})
        self.assertEqual(diff['fields']['dimensions_mm'], {'before':[12,8,5], 'after':[13,8,5]})
        self.assertEqual(diff['checks']['mesh']['before']['evidence']['sha256'],
                         self.first['artifacts'][1]['sha256'])
        self.assertEqual(diff['checks']['mesh']['after']['evidence']['sha256'],
                         second['artifacts'][0]['sha256'])
        self.assertEqual({f['name']: f['change'] for f in diff['files']},
                         {'lid.stl':'unchanged', 'proof.txt':'modified', 'extra.txt':'added'})
        self.assertNotIn(str(self.source), json.dumps(diff))
        reverse = self.cli('diff', 'box', '--from', 'r2', '--to', 'r1')
        self.assertIn('removed', [f['change'] for f in reverse['files']])
        self.cli('diff', 'box', '--from', 'r1', '--to', 'missing', error=True)

    def test_brief_includes_failures_across_pages_and_flags_unreadable_reports(self):
        result = self.cli('brief', 'box', '--revision', 'r1')
        self.assertIsNone(result['latest_attempt'])
        self.assertEqual(result['evidence'], {'mesh': 'proof.txt'})
        proof = self.first['artifacts'][1]
        self.assertEqual(result['evidence_files'], {'mesh': {k: proof[k] for k in ('name', 'bytes', 'sha256')}})
        self.assertEqual(result['failed_attempts'], [])
        failed = self.report('first', attachments=['proof.txt'])
        for n in range(20):
            self.report(f'later-{n}', result='passed', feedback='Fits')
        result = self.cli('brief', 'box', '--revision', 'r1')
        self.assertEqual(result['failed_attempts'], [failed])
        self.assertEqual(result['latest_attempt'], {'id':'later-19','result':'passed'})
        self.assertEqual(result['latest_pass']['id'], 'later-19')
        self.assertEqual(result['latest_pass']['infill_percent'], 0)
        self.assertEqual(result['status']['physical'], 'unknown')
        self.assertEqual(result['pending_checks'], ['slicer'])
        self.assertEqual(result['design']['requirements'], ['Lid fits'])
        self.assertEqual(result['model_files'][0]['sha256'], self.first['artifacts'][0]['sha256'])
        self.assertTrue(result['next_steps'])
        (self.store.root/'box/attempts/r1/later-19/manifest.json').write_text('bad')
        damaged = self.cli('brief', 'box', '--revision', 'r1')
        self.assertEqual(damaged['unavailable_attempts'], ['later-19'])
        self.assertEqual(damaged['pending_checks'], ['slicer','physical'])
        self.assertEqual(damaged['failed_attempts'], [failed])

    def test_brief_lists_stl_and_3mf_models_and_revision_pins(self):
        (self.source / 'box.3MF').write_bytes(b'3MF fixture')
        spec = dict(self.spec, revision='r2', artifacts=['box.3MF','lid.stl','proof.txt'])
        second = self.store.publish(spec, self.source)
        result = self.cli('brief','box','--revision','r2')
        self.assertEqual([f['name'] for f in result['model_files']], ['box.3MF','lid.stl'])
        self.assertEqual(result['model_files'][0]['sha256'], second['artifacts'][0]['sha256'])
        pin = self.store.annotate('box', 'r2', dict(id='fit', file='box.3MF', point=[1,-2,3.5],
                                  text='Tight fit'), self.store.state('box')[0])
        self.assertEqual(self.cli('brief','box','--revision','r2')['annotations'], [pin])
        self.assertEqual(self.cli('brief','box','--revision','r1')['annotations'], [])
        self.store.annotate('box','r2',dict(id='damaged', file='lid.stl', point=[0,1,2], text='Other'),
                            self.store.state('box')[0])
        (self.store.root/'box/annotations/r2/damaged/manifest.json').write_text('bad')
        self.store.recommend('box','r1',self.store.state('box')[0])
        failed = self.store.record_attempt('box', 'r2', dict(self.run_spec, id='first'))
        result = self.cli('brief','box','--revision','r2')
        self.assertEqual(result['annotations'], [pin])
        self.assertEqual(result['failed_attempts'], [failed])
        self.assertEqual(result['unavailable_annotations'], ['damaged'])
        self.assertTrue(any('unreadable annotations' in step for step in result['next_steps']))
        self.assertEqual(result['recommended'], 'r1')
        self.assertEqual(self.cli('tasks')['tasks'][0]['recommended'], 'r1')

    def test_brief_handles_older_servers_and_rejects_inconsistent_pin_history(self):
        from printbench.insights import brief
        from printbench.store import BenchError
        history = {'revisions': ['r1']}
        with patch.object(self.store, 'history', return_value=history), patch.object(self.store, 'annotations') as pins:
            self.assertEqual(brief(self.store, self.first)['annotations'], [])
            pins.assert_not_called()
            history['annotation_counts'] = {'r1': '1'}
            with self.assertRaisesRegex(BenchError, 'counts'):
                brief(self.store, self.first)
            history['annotation_counts'] = {'r1': 2}
            pins.return_value = [{'id': 'missing', 'unavailable': True}]
            with self.assertRaisesRegex(BenchError, 'list'):
                brief(self.store, self.first)
            pins.return_value *= 2
            with self.assertRaisesRegex(BenchError, 'Repeated'):
                brief(self.store, self.first)

    def test_tasks_keep_published_status_distinct_from_latest_physical_result(self):
        self.assertEqual(self.cli('tasks')['tasks'][0]['pending_checks'], ['slicer','physical'])
        passed = dict.fromkeys(['mesh','slicer','physical'], 'passed')
        self.store.publish(dict(self.spec, revision='r2', status=passed,
                                status_evidence=dict.fromkeys(passed, 'proof.txt')), self.source)
        self.report('old-failure')
        self.assertEqual(self.cli('tasks')['tasks'], [])
        self.store.record_attempt('box', 'r2', dict(self.run_spec, id='new-failure'))
        item, = self.cli('tasks')['tasks']
        self.assertEqual(item['status'], passed)
        self.assertEqual(item['latest_attempt'], {'id':'new-failure','result':'failed'})
        self.assertEqual(item['pending_checks'], ['physical'])
        self.store.set_archived('box', True, self.store.state('box')[0])
        self.assertEqual(self.cli('tasks')['tasks'], [])
        self.cli('brief', 'box', '--revision', 'r1', error=True)

    def test_incomplete_manifests_do_not_produce_false_briefs_or_empty_queues(self):
        path = self.store.root / 'box/revisions/r1/manifest.json'
        path.write_text(json.dumps({k: v for k,v in self.first.items() if k != 'requirements'}))
        self.cli('brief', 'box', '--revision', 'r1', error=True)
        self.assertTrue(self.cli('tasks')['warnings'])

    @unittest.skipUnless(shutil.which('openssl'), 'openssl required for isolated TLS')
    def test_read_only_https_matches_local_for_each_command_and_rejects_misrouted_data(self):
        self.store.publish(dict(self.spec, revision='r2', notes='Changed'), self.source)
        self.report('failed')
        self.store.annotate('box', 'r1', dict(id='fit', file='lid.stl', point=[0,0,0], text='Too tight'),
                            self.store.state('box')[0])
        cert, key = self.source / 'cert.pem', self.source / 'key.pem'
        subprocess.run(['openssl', 'req', '-new', '-x509', '-nodes', '-newkey', 'rsa:2048',
                        '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-days', '1',
                        '-keyout', str(key), '-out', str(cert)], check=True, capture_output=True)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(cert, key)
        with make_server(self.store, 0) as server:
            server.socket = tls.wrap_socket(server.socket, server_side=True)
            thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval':.02})
            thread.start()
            try:
                url = f'https://localhost:{server.server_port}'
                diff = ('diff','box','--from','r1','--to','r2')
                brief = ('brief','box','--revision','r1')
                state = self.store.state('box')
                for cmd in (diff, brief, ('tasks',)):
                    self.assertEqual(self.cli(*cmd, url=url), self.cli(*cmd))
                self.assertEqual(self.store.state('box'), state)
                for change in [{'status':None}, {'latest_attempt':['invalid']}]:
                    bad = self.store.catalog()
                    bad['projects'][0].update(change)
                    with patch.object(self.store, 'catalog', return_value=bad):
                        self.assertIn('Invalid', self.cli('tasks', url=url, error=True))
                with patch.object(self.store, 'get', return_value=self.first):
                    self.assertIn('identity', self.cli(*diff, url=url, error=True))
                page = self.store.attempt_page('box', 'r1')
                page['reports'][0]['project'] = 'other'
                with patch.object(self.store, 'attempt_page', return_value=page):
                    self.assertIn('identity', self.cli(*brief, url=url, error=True))
                self.store.set_archived('box', True, state[0])
                self.assertIn('404', self.cli(*brief, url=url, error=True))
            finally:
                server.shutdown()
                thread.join(timeout=5)

    def test_tasks_reject_invalid_catalog_shapes(self):
        from printbench.insights import tasks
        from printbench.store import BenchError
        catalog = self.store.catalog()
        project, = catalog['projects']
        status = project['status']
        for payload in [None, {}, {'projects': {}, 'warnings': []}, dict(catalog, warnings='text'),
                        dict(catalog, warnings=[None]), dict(catalog, projects=[None])]:
            with self.subTest(payload=payload), self.assertRaises(BenchError):
                tasks(payload)
        for field, values in {
            'id': ['BAD', ''], 'name': [False, ' '], 'revision': ['../r1'],
            'status': [None, [], 42, {}, dict(status, mesh='ok'), dict(status, extra='passed')],
            'latest_attempt': [[], 3, 'bad', {}, {'id':'?', 'result':'passed'},
                               {'id':'run','result':'maybe'}, {'id':'run','unavailable':1},
                               {'id':'run','result':'passed','unavailable':True}],
        }.items():
            for value in values:
                with self.subTest(field=field, value=value), self.assertRaises(BenchError):
                    tasks(dict(catalog, projects=[dict(project, **{field:value})]))

    def test_bad_attempt_cursors_and_repeats_are_rejected(self):
        from printbench.insights import reports
        from printbench.store import BenchError
        item = {'id':'test','unavailable':True}
        for pages in [[{'reports':[],'before':'test'}], [{'reports':[item],'before':'wrong'}],
                      [{'reports':[item],'before':'test'}, {'reports':[item],'before':None}]]:
            with self.subTest(pages=pages), patch.object(self.store,'attempt_page',side_effect=pages):
                with self.assertRaises(BenchError):
                    list(reports(self.store,'box','r1'))

    def test_diff_ignores_tag_order_and_compares_thumbnail_bytes(self):
        for rev, tags, content in [('r2',['one','two'],b'old'), ('r3',['two','one'],b'new')]:
            (self.source/'pic.png').write_bytes(content)
            self.store.publish(dict(self.spec, revision=rev, tags=tags, thumbnail='pic.png',
                                    artifacts=[*self.spec['artifacts'],'pic.png']),self.source)
        def changes(a, b):
            return self.cli('diff','box','--from',a,'--to',b)['fields']
        self.assertIsNone(changes('r1','r2')['thumbnail']['before'])
        self.assertIsNone(changes('r2','r1')['thumbnail']['after'])
        modified = changes('r2','r3')
        self.assertNotIn('tags',modified)
        self.assertNotEqual(modified['thumbnail']['before']['sha256'], modified['thumbnail']['after']['sha256'])
