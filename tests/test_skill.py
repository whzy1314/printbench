"""Exercise a copied Agent Skill without the checkout, site packages or a live service."""
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

from printbench.server import make_server
import test_management_client

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / 'skills' / 'printbench'


def run_client(skill, *args):
    return subprocess.run([sys.executable, '-I', '-S', '-B', str(skill / 'scripts'), *args],
                          cwd=skill.parent, capture_output=True, text=True, timeout=10)


class SkillTests(unittest.TestCase):
    def test_skill_layout_and_frontmatter(self):
        content = (SKILL / 'SKILL.md').read_text()
        start, header, body = content.split('---', 2)
        self.assertFalse(start)
        # Keep the shared metadata to two plain strings supported by all target hosts.
        fields = dict(line.split(': ', 1) for line in header.strip().splitlines())
        self.assertEqual(set(fields), {'name', 'description'})
        self.assertEqual(fields['name'], SKILL.name)
        self.assertRegex(fields['name'], r'^[a-z0-9]+(-[a-z0-9]+)*$')
        self.assertLessEqual(len(fields['name']), 64)
        self.assertTrue(0 < len(fields['description'].strip()) <= 1024)
        self.assertNotIn(': ', fields['description'])
        self.assertNotIn(' #', fields['description'])
        self.assertNotIn('$checkout', body)
        self.assertNotIn('hermes', body.lower())
        links = set(re.findall(r'\]\(((?:scripts|assets)/[^)]+)\)', body))
        files = {p.relative_to(SKILL).as_posix() for p in SKILL.rglob('*')
                 if p.is_file() and p.name != 'SKILL.md' and '__pycache__' not in p.parts}
        self.assertEqual(links, files, 'All resources must be discoverable by link-based installers')
        self.assertFalse(any(p.is_symlink() for p in SKILL.rglob('*')))

    def test_bundle_matches_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / 'printbench.zip'
            result = subprocess.run([sys.executable, str(ROOT / 'tools' / 'sync_skill.py'),
                                     '--check', '--zip', dest], cwd=tmp,
                                    capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            with ZipFile(dest) as archive:
                expected = {p.relative_to(SKILL.parent).as_posix(): p.read_bytes()
                            for p in SKILL.rglob('*') if p.is_file() and '__pycache__' not in p.parts}
                self.assertEqual(set(archive.namelist()), set(expected))
                for name, data in expected.items():
                    self.assertEqual(archive.read(name), data)
                    self.assertEqual(archive.getinfo(name).external_attr >> 16, 0o100644)
                archive.extractall(tmp)
            self.assertEqual(run_client(Path(tmp) / 'printbench', '--help').returncode, 0)

    def test_packager_rejects_linked_inputs_before_creating_zip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            for name in ('tools', 'printbench', 'examples', 'skills'):
                shutil.copytree(ROOT / name, root / name, ignore=shutil.ignore_patterns('__pycache__'))
            dest = root / 'bundle.zip'
            for resource in ('skills/printbench/SKILL.md', 'skills/printbench/scripts/__main__.py',
                             'skills/printbench/assets/sample.txt', 'skills/printbench/scripts/printbench',
                             'skills/printbench/assets/sample.json', 'printbench/client.py', 'examples'):
                with self.subTest(resource=resource):
                    path = root / resource
                    original = path.rename(root / 'original')
                    path.symlink_to(original)
                    try:
                        result = subprocess.run([sys.executable, root / 'tools/sync_skill.py', '--zip', dest],
                                                cwd=tmp, capture_output=True, text=True, timeout=5)
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(resource, result.stderr)
                        self.assertFalse(dest.exists())
                    finally:
                        path.unlink()
                        original.rename(path)
                        dest.unlink(missing_ok=True)

    def test_isolated_install_and_cli_parity(self):
        with tempfile.TemporaryDirectory() as tmp:
            for base in ('.agents/skills', '.claude/skills', '.hermes/skills', 'custom location'):
                with self.subTest(base=base):
                    skill = Path(tmp).resolve() / base / 'printbench'
                    shutil.copytree(SKILL, skill, ignore=shutil.ignore_patterns('__pycache__'))
                    result = run_client(skill, '--help')
                    self.assertEqual(result.returncode, 0, result.stderr)
                    commands = subprocess.check_output([sys.executable, '-m', 'printbench.client', '--help'],
                                                       cwd=ROOT, text=True)
                    self.assertEqual(re.findall(r'\{[^}]+\}', result.stdout),
                                     re.findall(r'\{[^}]+\}', commands))
                    rejected = run_client(skill, '--url', 'http://localhost', 'list')
                    self.assertEqual(rejected.returncode, 1)
                    self.assertIn('HTTPS', json.loads(rejected.stderr)['error'])
                    self.assertFalse(list(skill.rglob('*.pyc')))


class HostedSkillTests(test_management_client.TLSFixture):
    def test_anonymous_attempt_attachment_round_trip(self):
        skill = self.root / 'printbench'
        shutil.copytree(SKILL, skill, ignore=shutil.ignore_patterns('__pycache__'))
        assets = skill / 'assets'
        project = json.loads((assets / 'sample.json').read_bytes())
        project.update(status={'mesh': 'passed'}, status_evidence={'mesh': 'sample.txt'})
        (assets / 'case.3mf').write_bytes(b'3MF fixture')
        project['artifacts'].append('case.3mf')
        self.store.publish(project, assets)
        pin = self.store.annotate('sample', 'r1', dict(id='clip', file='case.3mf', point=[1, 2, 3],
                                  text='Check clearance'), self.store.state('sample')[0])
        server = make_server(self.store, 0, anonymous=True)
        server.socket = self.tls.wrap_socket(server.socket, server_side=True)
        origin = self.start(server)

        def call(*args):
            result = run_client(skill, '--url', origin, '--ca-file', self.cert, *args)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)

        tag = call('--anonymous', 'state', 'sample')['etag']
        spec = self.root / 'report.json'
        spec.write_text(json.dumps(dict(json.loads((assets / 'attempt.json').read_bytes()),
                                        attachments=['sample.txt'])))
        target = ['sample', '--revision', 'r1']
        report = call('--anonymous', 'record-attempt', *target, '--spec', spec, '--source', assets, '--match', tag)
        output = self.root / 'verified.txt'
        file = call('download', *target, '--attempt', report['id'], 'sample.txt', '--output', output)
        self.assertEqual(output.read_bytes(), (assets / 'sample.txt').read_bytes())
        brief = call('brief', *target)
        self.assertEqual([f['name'] for f in brief['model_files']], ['case.3mf'])
        self.assertEqual(brief['annotations'], [pin])
        self.assertEqual(brief['evidence_files']['mesh'], dict(file, name='sample.txt'))
        self.assertEqual(brief['failed_attempts'][0]['attachments'][0]['sha256'], file['sha256'])

    def test_isolated_client_round_trip(self):
        skill = self.root / 'isolated install' / 'printbench'
        shutil.copytree(SKILL, skill, ignore=shutil.ignore_patterns('__pycache__'))
        assets = skill / 'assets'
        server = make_server(self.store, 0, management_token_file=self.token)
        server.socket = self.tls.wrap_socket(server.socket, server_side=True)
        origin = self.start(server)
        opts = ['--url', origin, '--ca-file', self.cert]

        def call(*args, write=False):
            auth = ['--token-file', self.token] if write else []
            result = run_client(skill, *opts, *auth, *args)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)

        def etag():
            return call('state', 'sample', write=True)['etag']

        self.assertNotEqual(run_client(skill, '--url', origin, 'list').returncode, 0)
        self.assertEqual(call('list'), [])
        create = ['create', '--spec', assets / 'sample.json', '--source', assets]
        self.assertIn('credential', run_client(skill, *opts, *create).stderr)
        self.assertEqual(call(*create, write=True)['revision'], 'r1')
        self.assertEqual(call('get', 'sample')['id'], 'sample')
        self.assertEqual(call('tasks')['tasks'][0]['project'], 'sample')
        output = self.root / 'download.txt'
        download = ['download', 'sample', '--revision', 'r1', 'sample.txt', '--output', output]
        call(*download)
        self.assertEqual(output.read_bytes(), (assets / 'sample.txt').read_bytes())
        self.assertNotEqual(run_client(skill, *opts, *download).returncode, 0)
        old = etag()
        target = ['sample', '--revision', 'r1']
        call('record-attempt', *target, '--spec', assets / 'attempt.json', '--match', old, write=True)
        report = call('attempts', *target, '--page')['reports'][0]
        self.assertEqual(report['id'], 'fit-01')
        self.assertEqual(call('brief', *target)['failed_attempts'], [report])
        stale = run_client(skill, *opts, '--token-file', self.token, 'archive', 'sample', '--match', old)
        self.assertIn('412', stale.stderr)
        spec = self.root / 'second.json'
        spec.write_text(json.dumps(dict(json.loads((assets / 'sample.json').read_bytes()), revision='r2')))
        call('append', '--spec', spec, '--source', assets, '--match', etag(), write=True)
        self.assertEqual(call('history', 'sample')['revisions'], ['r1', 'r2'])
        self.assertEqual(call('diff', 'sample', '--from', 'r1', '--to', 'r2')['files'][0]['change'], 'unchanged')
        call('archive', 'sample', '--match', etag(), write=True)
        self.assertEqual(call('list'), [])
        call('restore', 'sample', '--match', etag(), write=True)
        self.assertEqual(call('list')[0]['revision'], 'r2')
