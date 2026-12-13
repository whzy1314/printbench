"""Refresh or verify the portable PrintBench Agent Skill and optionally build a ZIP."""
import argparse
from contextlib import ExitStack, contextmanager
import os
from pathlib import Path
import stat
from zipfile import ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / 'skills' / 'printbench'
MODULES = ('__init__.py', 'client.py', 'common.py', 'insights.py', 'protocol.py')
EXAMPLES = ('sample.json', 'attempt.json')


@contextmanager
def parent_directory(path, create=False):
    """Pin each directory under the checkout without following symlinks."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as stack:
        fd = os.open(ROOT, flags)
        stack.callback(os.close, fd)
        for part in path.parent.relative_to(ROOT).parts:
            if create:
                try:
                    os.mkdir(part, dir_fd=fd)
                except FileExistsError:
                    pass
            fd = os.open(part, flags, dir_fd=fd)
            stack.callback(os.close, fd)
        yield fd


def read_resource(path, optional=False):
    try:
        with parent_directory(path) as parent:
            fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            with os.fdopen(fd, 'rb') as stream:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    raise OSError('Expected a regular file')
                return stream.read()
    except OSError as exc:
        if optional and isinstance(exc, FileNotFoundError):
            return None
        raise SystemExit(f'Cannot read {path.relative_to(ROOT)}: {exc}') from exc


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='report stale resources without updating them')
    parser.add_argument('--zip', type=Path, help='create a new ZIP containing only the portable skill')
    args = parser.parse_args()

    # Snapshot every allowlisted input before writing. Never reopen paths for the ZIP.
    files = {SKILL / name: read_resource(SKILL / name)
             for name in ('SKILL.md', 'scripts/__main__.py', 'assets/sample.txt')}
    copies = {SKILL / 'scripts' / 'printbench' / name: ROOT / 'printbench' / name for name in MODULES}
    copies.update({SKILL / 'assets' / name: ROOT / 'examples' / name for name in EXAMPLES})
    stale = []
    for target, source in copies.items():
        files[target] = read_resource(source)
        if read_resource(target, optional=True) != files[target]:
            stale.append(target)
    if stale and args.check:
        names = ', '.join(str(path.relative_to(ROOT)) for path in stale)
        raise SystemExit('Run python3 tools/sync_skill.py to refresh ' + names)
    for target in stale:
        with parent_directory(target, create=True) as parent:
            fd = os.open(target.name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW,
                         0o644, dir_fd=parent)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(files[target])

    if args.zip:
        args.zip.parent.mkdir(parents=True, exist_ok=True)
        with ZipFile(args.zip, 'x') as archive:
            for path, data in sorted(files.items()):
                info = ZipInfo(path.relative_to(SKILL.parent).as_posix())
                info.create_system = 3  # Unix modes for extractors that preserve permissions.
                info.external_attr = (stat.S_IFREG | 0o644) << 16
                archive.writestr(info, data)


if __name__ == '__main__':
    main()
