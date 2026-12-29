"""Preview the next PrintBench version, or prepare it in a clean CI checkout."""
import argparse
import os
from pathlib import Path
import re
import subprocess

APP = Path('printbench/__init__.py')
SKILL = Path('skills/printbench/scripts') / APP
CHART = Path('charts/printbench/Chart.yaml')


def git(*args, **kwargs):
    return subprocess.check_output(['git', *args], text=True, **kwargs).rstrip('\n')


def next_version(current, messages, *, chart_changed=False):
    major, minor, patch = map(int, current.split('.'))
    types = set()
    for message in messages:
        header = re.match(r'([a-zA-Z]+)(?:\([^()\n]+\))?(!?):[ \t]+\S', message)
        if (header and header[2]) or re.search(r'^BREAKING[ -]CHANGE:[ \t]+\S', message, re.M):
            return f'{major + 1}.0.0'
        if header:
            types.add(header[1].lower())
    if 'feat' in types:
        return f'{major}.{minor + 1}.0'
    if 'fix' in types or chart_changed:
        return f'{major}.{minor}.{patch + 1}'
    return current


def previous_release():
    # Generated releases are tagged children of main. Only count changes after their parent.
    for tag in git('tag', '--list', 'v*', '--sort=-version:refname').splitlines():
        if not re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+', tag):
            continue
        commit = git('rev-parse', 'refs/tags/' + tag + '^{commit}')
        if subprocess.run(['git', 'merge-base', '--is-ancestor', commit, 'HEAD']).returncode == 0:
            return tag[1:], commit
        parent = git('show', '-s', '--format=%P', commit)
        if (re.fullmatch('[0-9a-f]{40}', parent)
                and git('show', '-s', '--format=%B', commit) == f'chore(release): {tag}\n\nPrintBench-Source: {parent}'
                and subprocess.run(['git', 'merge-base', '--is-ancestor', parent, 'HEAD']).returncode == 0):
            return tag[1:], parent
    raise SystemExit('Fetch the release tags and full Git history before versioning')


def plan():
    version = re.search(r"^__version__ = '([0-9]+\.[0-9]+\.[0-9]+)'$", APP.read_text(), re.M)
    if not version or git('rev-parse', '--is-shallow-repository') != 'false':
        raise SystemExit('Expected a semantic app version and full Git history')
    current = version[1]
    previous, base = previous_release()
    # A newer explicit version already covers this merge.
    target = current
    if tuple(map(int, current.split('.'))) <= tuple(map(int, previous.split('.'))):
        messages = git('log', '-z', '--format=%B', base + '..HEAD').split('\0')
        chart_diff = git('diff', '--name-only', base, 'HEAD', '--', str(CHART.parent))
        target = next_version(previous, messages, chart_changed=bool(chart_diff))
    if target != previous and git('tag', '--list', 'v' + target):
        raise SystemExit(f'Tag v{target} already belongs to a different history')
    return current, previous, target


def prepare(current, previous, version):
    if git('status', '--porcelain') or git('branch', '--show-current'):
        raise SystemExit('Prepare versions only in a clean detached checkout')
    if APP.read_bytes() != SKILL.read_bytes():
        raise SystemExit('Run tools/sync_skill.py to synchronize the skill')
    notes = Path(f'releases/v{version}.md')
    chart = CHART.read_text().splitlines(keepends=True)
    for field in (f'version: {current}', f'appVersion: "{current}"'):
        matches = [i for i, line in enumerate(chart) if line.rstrip('\n') == field]
        if len(matches) != 1:
            raise SystemExit('Chart and application versions disagree')
        i = matches[0]
        chart[i] = chart[i].replace(current, version)
    with notes.open('x') as out:
        if previous == version:
            out.write(git('show', f'refs/tags/v{version}:{notes}') + '\n')
        else:
            out.write(f'PrintBench v{version}\n\n[Changes since v{previous}]'
                      f'(https://github.com/whzy1314/printbench/compare/v{previous}...v{version})\n')
    APP.write_text(APP.read_text().replace(f"__version__ = '{current}'", f"__version__ = '{version}'"))
    SKILL.write_bytes(APP.read_bytes())
    CHART.write_text(''.join(chart))
    git('add', '--', str(APP), str(SKILL), str(CHART), str(notes))
    # The read-only tests and the publisher independently reproduce the same commit.
    date = git('show', '-s', '--format=%cI', 'HEAD')
    git('-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
        'commit', '-m', f'chore(release): v{version}', '-m', 'PrintBench-Source: ' + git('rev-parse', 'HEAD'),
        env=dict(os.environ, GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prepare', action='store_true', help='commit the bump locally in a clean CI checkout')
    args = parser.parse_args()
    current, previous, version = plan()
    if args.prepare and current != version:
        prepare(current, previous, version)
    print(f'v{previous} -> v{version}')
