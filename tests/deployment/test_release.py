"""Smoke-test the downloadable release files against the same app version."""
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

import yaml

ROOT = Path(__file__).resolve().parents[2]


class ReleaseTests(unittest.TestCase):
    def test_tag_cli_and_packages_agree(self):
        with tempfile.TemporaryDirectory() as work:
            out = Path(work) / 'download'
            cli = subprocess.check_output([sys.executable, '-m', 'printbench', '--version'],
                                          cwd=ROOT, text=True).strip()
            self.assertRegex(cli, r'^PrintBench [0-9]+\.[0-9]+\.[0-9]+$')
            version = cli.split()[1]
            subprocess.run(['bash', 'tools/package_release.sh', 'v'+version, out], cwd=ROOT, check=True)
            chart = out / f'printbench-{version}.tgz'
            skill = out / f'printbench-skill-{version}.zip'
            meta = yaml.safe_load(subprocess.check_output(['helm', 'show', 'chart', chart]))
            self.assertEqual((meta['version'], meta['appVersion']), (version, version))
            with ZipFile(skill) as bundle:
                bundle.extractall(work)
            client = Path(work) / 'printbench/scripts'
            self.assertEqual(subprocess.check_output([sys.executable, '-I', '-S', '-B', client, '--version'],
                                                     text=True).strip(), cli)
            checksums = (out / 'SHA256SUMS').read_text().splitlines()
            self.assertCountEqual(checksums, [
                hashlib.sha256(p.read_bytes()).hexdigest() + '  ' + p.name for p in (chart, skill)])

    def test_incorrect_tag_cannot_create_assets(self):
        with tempfile.TemporaryDirectory() as work:
            out = Path(work) / 'download'
            run = subprocess.run(['bash', 'tools/package_release.sh', 'v0.0.0', out],
                                 cwd=ROOT, text=True, capture_output=True)
            self.assertNotEqual(run.returncode, 0)
            self.assertIn('Tag must match', run.stderr)
            self.assertFalse(out.exists())
