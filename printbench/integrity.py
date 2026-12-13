"""Read-only inspection of the library, including archived projects and physical reports."""
from contextlib import contextmanager
from datetime import datetime
import fcntl
import hashlib
import os
import stat

from .attempts import read_attempt
from .common import (BenchError, MAX_FILE, MAX_JSON, child_directory, decode_json,
                     directory, identifier, read_bytes, validate_file_entry, validate_spec)
from .store import MAX_TOTAL


def revision_manifest(fd, project, revision):
    """Validate the exact manifest bytes that will be inspected or exported."""
    raw = read_bytes(fd, 'manifest.json', MAX_JSON)
    record = decode_json(raw)
    if (not isinstance(record, dict) or record.get('schema') != 1 or record.get('id') != project
            or record.get('revision') != revision or not isinstance(record.get('artifacts'), list)):
        raise BenchError('Invalid revision manifest')
    entries = record['artifacts']
    for entry in entries:
        validate_file_entry(entry)
        source = entry.get('provenance')
        if (not isinstance(source, dict) or source.get('source_name') != entry['name']
                or not isinstance(source.get('source_directory'), str)):
            raise BenchError('Invalid artifact provenance')
    spec = {key: value for key, value in record.items() if key != 'schema'}
    spec['artifacts'] = [entry['name'] for entry in entries]
    validate_spec(spec)
    if set(spec.get('status', {})) != {'mesh', 'slicer', 'physical'} or 'status_evidence' not in spec:
        raise BenchError('Incomplete check metadata')
    if sum(entry['bytes'] for entry in entries) > MAX_TOTAL:
        raise BenchError('Revision exceeds 256 MiB')
    return raw, record


def check_file(fd, entry, destination=None):
    """Check bytes in bounded chunks. A destination must stay private until success."""
    handle = os.open(entry['name'], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    with os.fdopen(handle, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size != entry['bytes']:
            raise BenchError('Expected a regular file of the recorded size')
        digest = hashlib.sha256()
        remaining = entry['bytes']
        while remaining:
            data = source.read(min(remaining, 1024 * 1024))
            if not data:
                raise BenchError('Unexpected end of file')
            digest.update(data)
            if destination is not None:
                destination.write(data)
            remaining -= len(data)
        if source.read(1) or digest.hexdigest() != entry['sha256']:
            raise BenchError('Artifact integrity check failed')


def verify(store):
    """Inspect every committed record under a shared lock. Never follow unindexed entries."""
    issues = []
    counts = dict(projects=0, archived=0, revisions=0, attempts=0, files=0)

    def issue(path, message):
        # Non-UTF-8 filenames should be diagnosable in a valid JSON response.
        path = path.encode('utf-8', 'backslashreplace').decode()
        issues.append({'path': path, 'error': message})

    @contextmanager
    def inspecting(path):
        try:
            yield
        except (OSError, ValueError, RecursionError) as error:
            issue(path, str(error))

    def unexpected(fd, path, allowed):
        for name in sorted(set(os.listdir(fd)) - set(allowed)):
            issue(f'{path}/{name}', 'Unindexed entry')

    def files(fd, path, entries):
        unexpected(fd, path, {'manifest.json', *(entry['name'] for entry in entries)})
        for entry in entries:
            counts['files'] += 1
            with inspecting(f"{path}/{entry['name']}"):
                check_file(fd, entry)

    def revisions(pfd, project, ids):
        path = f'{project}/revisions'
        with inspecting(path), child_directory(pfd, 'revisions') as parent:
            unexpected(parent, path, ids)
            for rev in ids:
                counts['revisions'] += 1
                name = f'{path}/{rev}'
                with inspecting(name), child_directory(parent, rev) as fd:
                    with inspecting(name + '/manifest.json'):
                        _, manifest = revision_manifest(fd, project, rev)
                        files(fd, name, manifest['artifacts'])

    def reports(parent, folder, project, rev, ids):
        unexpected(parent, folder, ids)
        for attempt in ids:
            counts['attempts'] += 1
            name = f'{folder}/{attempt}'
            with inspecting(name), child_directory(parent, attempt) as fd:
                with inspecting(name + '/manifest.json'):
                    report = read_attempt(fd, project, rev, attempt)
                    if datetime.fromisoformat(report['recorded_at']).tzinfo is None:
                        raise BenchError('Missing time zone in report timestamp')
                    entries = report['attachments']
                    if sum(entry['bytes'] for entry in entries) > MAX_FILE:
                        raise BenchError('Attachments exceed 64 MiB')
                    files(fd, name, entries)

    def attempts(pfd, project, index):
        path = f'{project}/attempts'
        by_revision = index.get('attempts', {})
        if not by_revision and 'attempts' not in os.listdir(pfd):
            return
        with inspecting(path), child_directory(pfd, 'attempts') as history:
            # An unsuccessful first attempt can leave an empty per-revision directory.
            revisions = set(index['revisions'])
            unexpected(history, path, revisions)
            for rev in sorted(set(by_revision) | (set(os.listdir(history)) & revisions)):
                folder = f'{path}/{rev}'
                with inspecting(folder), child_directory(history, rev) as parent:
                    reports(parent, folder, project, rev, by_revision.get(rev, []))

    with inspecting('.'), directory(store.root) as root:
        # Writers use the matching exclusive lock. Never report a live stage as an orphan.
        try:
            fcntl.flock(root, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            raise BenchError('Library busy, verify when writers are idle') from None
        for project in sorted(os.listdir(root)):
            with inspecting(project), child_directory(root, identifier(project)) as pfd:
                unexpected(pfd, project, {'project.json', 'revisions', 'attempts'})
                with inspecting(f'{project}/project.json'):
                    index, _ = store._index(pfd, project)
                    counts['projects'] += 1
                    counts['archived'] += int(index['archived'])
                    revisions(pfd, project, index['revisions'])
                    attempts(pfd, project, index)
    return {'ok': not issues, **counts, 'issues': issues}
