from http.client import HTTPConnection
import json
import os
import threading
import unittest

from printbench.server import make_server
from printbench.store import BenchError
import test_store


class CatalogTests(unittest.TestCase):
    def setUp(self):
        test_store.StoreTests.setUp(self)

    def publish(self, **changes):
        return self.store.publish(dict(self.spec, **changes), self.source)

    def test_summary_search_optional_tags_and_legacy_compatibility(self):
        self.assertEqual(self.store.catalog(), {'projects': [], 'warnings': []})
        self.assertFalse(self.store.root.exists())
        manifest = self.publish(notes='Crème brûlée', tags=['kitchen', 'functional'])
        summary, = self.store.catalog()['projects']
        self.assertNotIn('artifacts', summary)
        self.assertNotIn('notes', summary)
        self.assertNotIn('provenance', summary['stl'])
        self.assertEqual(summary['stl']['sha256'], manifest['artifacts'][0]['sha256'])
        self.assertEqual(summary['tags'], ['kitchen', 'functional'])
        self.assertIsNone(summary['latest_attempt'])
        for term in ('TILE', 'Kitchen', 'CRÈME underside', 'r1'):
            self.assertEqual(self.store.catalog(term)['projects'], [summary])
        self.assertEqual(self.store.catalog('missing')['projects'], [])
        self.publish(revision='r2')
        self.assertEqual(self.store.catalog()['projects'][0]['tags'], [])
        self.assertEqual(self.store.catalog('kitchen')['projects'], [])
        self.assertNotIn('tags', self.store.get('tile'))

    def test_reject_unsafe_or_excessive_tags(self):
        for tags in ('wrong', ['Mixed'], ['a','a'], [None], [''], ['a b'], ['a'*65], list(map(str,range(25)))):
            with self.subTest(tags=tags), self.assertRaises(BenchError):
                self.publish(tags=tags)
        self.assertFalse(self.store.root.exists())

    def test_damaged_project_isolated_and_archived_projects_hidden(self):
        self.publish()
        self.publish(id='broken')
        self.publish(id='hidden')
        self.store.set_archived('hidden', True, self.store.state('hidden')[0])
        for project in ('broken', 'hidden'):
            path = self.store.root / project / 'revisions/r1/manifest.json'
            data = json.loads(path.read_bytes())
            data['requirements'] = False
            path.write_text(json.dumps(data))
        self.store.root.joinpath('link').symlink_to(self.source)
        catalog = self.store.catalog()
        self.assertEqual([p['id'] for p in catalog['projects']], ['tile'])
        self.assertEqual(len(catalog['warnings']), 2)
        self.assertIn('broken', str(catalog['warnings']))
        self.assertNotIn('hidden', str(catalog))
        self.assertNotIn(str(self.source), str(catalog))

    def test_latest_report_and_activity(self):
        self.publish()
        manifest = self.store.root / 'tile/revisions/r1/manifest.json'
        os.utime(manifest, (1, 1))
        old = self.store.catalog()['projects'][0]['updated_at']
        self.store.record_attempt('tile','r1',dict(id='fit',printer='Example',material='PLA',
                                                   result='passed',feedback='OK'))
        summary, = self.store.catalog()['projects']
        self.assertGreater(summary['updated_at'], old)
        self.assertEqual(summary['latest_attempt'], {'id':'fit','result':'passed'})
        (self.store.root / 'tile/attempts/r1/fit/manifest.json').unlink()
        summary, = self.store.catalog()['projects']
        self.assertEqual(summary['latest_attempt'], {'id':'fit','unavailable':True})

    def test_preview_selection_and_size_limit(self):
        (self.source/'small.STL').write_bytes(b'model')
        (self.source/'photo.png').write_bytes(b'photo')
        with (self.source/'large.stl').open('wb') as stream:
            stream.truncate(50*1024*1024+1)
        self.publish(artifacts=['large.stl','small.STL','photo.png'], thumbnail='photo.png')
        summary, = self.store.catalog()['projects']
        self.assertEqual(summary['stl']['name'], 'small.STL')
        self.assertEqual(summary['thumbnail'], 'photo.png')
        self.assertEqual(summary['part_count'], 2)
        self.publish(revision='r2',artifacts=['large.stl'])
        summary, = self.store.catalog()['projects']
        self.assertIsNone(summary['stl'])
        self.assertIsNone(summary['thumbnail'])
        self.assertEqual(summary['part_count'], 1)
        self.publish(revision='r3',artifacts=['photo.png'])
        summary, = self.store.catalog()['projects']
        self.assertIsNone(summary['stl'])
        self.assertEqual(summary['part_count'], 0)

    def test_catalog_includes_3mf_at_preview_limit(self):
        with (self.source/'plates.3mf').open('wb') as stream:
            stream.truncate(50*1024*1024)
        self.publish(artifacts=['plates.3mf'])
        summary, = self.store.catalog()['projects']
        self.assertEqual(summary['three_mf']['name'], 'plates.3mf')

    def test_reject_linked_root_and_invalid_queries(self):
        with self.assertRaises(BenchError):
            self.store.catalog('x'*257)
        for destination in (self.source, self.base/'missing'):
            self.store.root.symlink_to(destination, target_is_directory=True)
            with self.assertRaises(OSError):
                self.store.catalog()
            self.store.root.unlink()

    def test_read_api_and_archive(self):
        self.publish(tags=['fixture'])
        server = make_server(self.store,0)
        threading.Thread(target=server.serve_forever,daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        def request(query, method='GET', expected=200):
            conn=HTTPConnection('127.0.0.1',server.server_port,timeout=5)
            try:
                conn.request(method,'/api/catalog?q='+query)
                response=conn.getresponse()
                self.assertEqual(response.status,expected)
                payload=response.read()
                return payload if method=='HEAD' else json.loads(payload)
            finally:
                conn.close()
        self.assertEqual(request('', method='HEAD'), b'')
        for query in ('x'*257, '&q=a'*8, '%FF', '%QQ'):
            with self.subTest(query=query):
                self.assertIn('error', request(query, expected=409))
        self.assertEqual(request('fixture%20flat'),self.store.catalog())
        self.assertEqual(request('absent')['projects'],[])
        self.store.set_archived('tile', True, self.store.state('tile')[0])
        self.assertEqual(request('fixture'),{'projects':[], 'warnings':[]})
