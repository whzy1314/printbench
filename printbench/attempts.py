"""Physical print records are observations, independent of revision check evidence."""
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import uuid

from .common import (BenchError, MAX_FILE, child_directory, directory, identifier, read_json,
                     validate_attempt, validate_file_entry)
from .store import StateChanged, encoded, install_record, state_tag, verified_file


def record(store, project, revision, spec, content, expected):
    identifier(project)
    identifier(revision)
    validate_attempt(spec)
    if set(content) != set(spec.get('attachments', [])) or sum(map(len, content.values())) > MAX_FILE:
        raise BenchError('Expected all specified attachments within 64 MiB total')
    attachments = [{'name': name, 'bytes': len(content[name]), 'sha256': hashlib.sha256(content[name]).hexdigest()}
                   for name in spec.get('attachments', [])]
    attempt = spec['id']
    with store._writer() as root, child_directory(root, project) as pfd:
        index, data = store._index(pfd, project)
        if expected is not None and state_tag(data) != expected:
            raise StateChanged('Project state changed')
        if index['archived']:
            raise BenchError('Cannot record an attempt for an archived project')
        store._manifest(pfd, project, index, revision)
        ids = index.setdefault('attempts', {}).setdefault(revision, [])
        if attempt in ids:
            raise BenchError('Duplicate attempt ID for this revision')
        ids.append(attempt)
        index['version'] = uuid.uuid4().hex
        index_bytes = encoded(index, compact=True)
        manifest = dict(spec, schema=1, project=project, revision=revision, attachments=attachments,
                        recorded_at=datetime.now(timezone.utc).isoformat())
        manifest_bytes = encoded(manifest)
        with child_directory(pfd, 'attempts', create=True) as history, \
                child_directory(history, revision, create=True) as parent:
            install_record(pfd, parent, attempt, content, manifest_bytes, index_bytes, ancestor=history)
    return manifest


def read_attempt(fd, project, revision, attempt):
    record = read_json(fd, 'manifest.json')
    if (not isinstance(record, dict) or record.get('schema') != 1 or record.get('project') != project
            or record.get('revision') != revision or record.get('id') != attempt
            or not isinstance(record.get('recorded_at'), str) or not isinstance(record.get('attachments'), list)):
        raise BenchError('Invalid attempt manifest')
    for entry in record['attachments']:
        validate_file_entry(entry)
    spec = {k: v for k, v in record.items() if k not in ('schema', 'project', 'revision', 'recorded_at')}
    spec['attachments'] = [entry['name'] for entry in record['attachments']]
    validate_attempt(spec)
    return record


@contextmanager
def attempt_directory(store, project, revision):
    identifier(project)
    identifier(revision)
    with directory(store.root) as root, child_directory(root, project) as pfd:
        index = store._visible_index(pfd, project)
        if revision not in index['revisions']:
            raise BenchError('Revision is not published')
        ids = index.get('attempts', {}).get(revision, [])
        if not ids:
            # Older libraries have no attempts directory. Reads never create it.
            yield None, ids
            return
        with child_directory(pfd, 'attempts') as history, child_directory(history, revision) as parent:
            yield parent, ids


def read_attempts(store, project, revision):
    with attempt_directory(store, project, revision) as (parent, ids):
        records = []
        for attempt in ids:
            with child_directory(parent, attempt) as fd:
                records.append(read_attempt(fd, project, revision, attempt))
        return records


def read_page(store, project, revision, before=None):
    """Use a committed ID as the cursor so new appends never shift older pages."""
    with attempt_directory(store, project, revision) as (parent, ids):
        end = len(ids)
        if before is not None:
            identifier(before)
            try:
                end = ids.index(before)
            except ValueError:
                raise FileNotFoundError('Attempt not found') from None
        start = max(0, end - 20)
        reports = []
        for attempt in reversed(ids[start:end]):
            try:
                with child_directory(parent, attempt) as fd:
                    reports.append(read_attempt(fd, project, revision, attempt))
            except (OSError, ValueError, RecursionError):
                # Only the index establishes identity when the manifest is unreadable.
                reports.append({'id': attempt, 'unavailable': True})
        return {'reports': reports, 'before': ids[start] if start else None}


def read_entry(store, project, revision, attempt, name=None):
    identifier(attempt)
    with attempt_directory(store, project, revision) as (parent, ids):
        if attempt not in ids:
            raise FileNotFoundError('Attempt not found')
        with child_directory(parent, attempt) as fd:
            record = read_attempt(fd, project, revision, attempt)
            return record if name is None else verified_file(fd, record['attachments'], name)
