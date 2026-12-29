"""Exercise the same Git history and local release preparation used by CI."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from tools.version import APP, CHART, SKILL, next_version

ROOT = Path(__file__).resolve().parents[1]


class VersionTests(unittest.TestCase):
    def test_highest_conventional_change_wins(self):
        for messages, version in [
            (['docs: example of feat: in prose', 'ci: update image', 'regular subject'], '0.6.3'),
            (['fix(viewer): keep pins aligned', 'fix: read old libraries'], '0.6.4'),
            (['fix: one', 'feat: two', 'fix: three'], '0.7.0'),
            (['feat(view): add pins', 'refactor(api)!: remove endpoint'], '1.0.0'),
            (['feat: update API\n\nBREAKING CHANGE: new format'], '1.0.0'),
            (['chore: migrate\n\nBREAKING-CHANGE: remove legacy support'], '1.0.0'),
        ]:
            with self.subTest(messages=messages):
                self.assertEqual(next_version('0.6.3', messages), version)

    def test_merged_commits_reproduce_one_bump_and_explicit_release_is_respected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1')
            def run(*cmd):
                return subprocess.check_output(cmd, cwd=root, text=True, env=env).strip()

            def git(*args):
                return run('git', *args)

            def prepare():
                run(sys.executable, '-B', ROOT / 'tools/version.py', '--prepare')
                return git('rev-parse', 'HEAD')

            git('init', '-qb', 'main')
            git('config', 'user.name', 'PrintBench Test')
            git('config', 'user.email', 'test@example.invalid')
            for path in (APP, SKILL, CHART):
                (root/path).parent.mkdir(parents=True, exist_ok=True)
            (root/'releases').mkdir()
            (root/APP).write_text("__version__ = '0.6.3'\n")
            (root/SKILL).write_bytes((root/APP).read_bytes())
            (root/CHART).write_text('name: printbench\nversion: 0.6.3\nappVersion: "0.6.3"\n')
            git('add', '.')
            git('commit', '-qm', 'chore(release): v0.6.3')
            git('tag', '-a', 'v0.6.3', '-m', 'initial')
            self.assertEqual(git('rev-parse', 'HEAD'), prepare())
            git('switch', '-qc', 'work')
            git('commit', '--allow-empty', '-qm', 'feat(UI): add pins')
            git('commit', '--allow-empty', '-qm', 'fix: labels')
            git('switch', '-q', 'main')
            git('merge', '--no-ff', '-qm', 'Merge pull request', 'work')
            merge = git('rev-parse', 'HEAD')
            git('switch', '--detach', '-q', merge)
            git('commit', '--allow-empty', '-qm', 'unrelated branch')
            git('tag', 'v0.7.0')
            git('switch', '--detach', '-q', merge)
            collision = subprocess.run([sys.executable, '-B', ROOT / 'tools/version.py', '--prepare'],
                                       cwd=root, text=True, capture_output=True, env=env)
            self.assertNotEqual(collision.returncode, 0)
            self.assertIn('different history', collision.stderr)
            self.assertEqual(git('status', '--porcelain'), '')
            git('tag', '-d', 'v0.7.0')
            release = prepare()
            self.assertNotEqual(release, merge)
            self.assertEqual(git('rev-parse', 'HEAD^'), merge)
            self.assertEqual((root/APP).read_text(), "__version__ = '0.7.0'\n")
            self.assertEqual((root/SKILL).read_bytes(), (root/APP).read_bytes())
            self.assertIn('version: 0.7.0\nappVersion: "0.7.0"', (root/CHART).read_text())
            self.assertTrue((root/'releases/v0.7.0.md').is_file())
            self.assertEqual(git('rev-parse', 'main'), merge)
            git('tag', 'v0.7.0')
            git('switch', '--detach', '-q', merge)
            (root/'releases').mkdir(exist_ok=True)
            self.assertEqual(prepare(), release)
            git('switch', '-q', 'main')
            git('commit', '--allow-empty', '-qm', 'docs: clarify usage')
            git('switch', '--detach', '-q')
            (root/'releases').mkdir(exist_ok=True)
            prepare()
            self.assertIn('version: 0.7.0', (root/CHART).read_text())
            git('switch', '-q', 'main')
            (root/CHART.parent/'values.yaml').write_text('image: ""\n')
            git('add', 'charts')
            git('commit', '-qm', 'chore: update chart defaults')
            git('switch', '--detach', '-q')
            (root/'releases').mkdir(exist_ok=True)
            prepare()
            self.assertIn('version: 0.7.1\nappVersion: "0.7.1"', (root/CHART).read_text())
            self.assertEqual((root/APP).read_text(), "__version__ = '0.7.1'\n")
