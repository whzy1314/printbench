"""Print reports and model annotations are independent of revision check evidence."""
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import uuid

from .common import (BenchError, MAX_FILE, check_annotation, child_directory, directory, identifier,
                     read_json, validate_annotation, validate_attempt, validate_file_entry)
from .store import StateChanged, encoded, install_record, state_tag, verified_file

# Keep the full revision response and its interactive marker layer bounded.
MAX_ANNOTATIONS = 500


def record(store, project, revision, spec, content, expected, *, kind='attempts'):
    identifier(project)
    identifier(revision)
    if kind == 'annotations':
        validate_annotation(spec)
    else:
        validate_attempt(spec)
    if set(content) != set(spec.get('attachments', [])) or sum(map(len, content.values())) > MAX_FILE:
        raise BenchError('Expected all specified attachments within 64 MiB total')
    attachments = [{'name': name, 'bytes': len(content[name]), 'sha256': hashlib.sha256(content[name]).hexdigest()}
                   for name in spec.get('attachments', [])]
    key = spec['id']
    with store._writer() as root, child_directory(root, project) as pfd:
        index, data = store._index(pfd, project)
        if expected is not None and state_tag(data) != expected:
            raise StateChanged('Project state changed')
        if index['archived']:
            raise BenchError('Cannot add a record to an archived project')
        model = store._manifest(pfd, project, index, revision)
        if kind == 'annotations' and not any(a['name'] == spec['file'] for a in model['artifacts']):
            raise BenchError('Model is not published on this revision')
        ids = index.setdefault(kind, {}).setdefault(revision, [])
        if key in ids:
            raise BenchError('Duplicate record ID for this revision')
        if kind == 'annotations' and len(ids) >= MAX_ANNOTATIONS:
            raise BenchError('Annotation limit reached')
        ids.append(key)
        index['version'] = uuid.uuid4().hex
        index_bytes = encoded(index, compact=True)
        manifest = dict(spec, schema=1, project=project, revision=revision, recorded_at=datetime.now(timezone.utc).isoformat())
        if kind == 'attempts':
            manifest['attachments'] = attachments
        manifest_bytes = encoded(manifest)
        with child_directory(pfd, kind, create=True) as history, \
                child_directory(history, revision, create=True) as parent:
            install_record(pfd, parent, key, content, manifest_bytes, index_bytes, ancestor=history)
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
def record_directory(store, project, revision, kind='attempts'):
    identifier(project)
    identifier(revision)
    with directory(store.root) as root, child_directory(root, project) as pfd:
        index = store._visible_index(pfd, project)
        if revision not in index['revisions']:
            raise BenchError('Revision is not published')
        ids = index.get(kind, {}).get(revision, [])
        if not ids:
            # Reads never create record directories.
            yield None, ids, None
            return
        files = None
        if kind == 'annotations':
            files = {item['name'] for item in store._manifest(pfd, project, index, revision)['artifacts']}
        with child_directory(pfd, kind) as history, child_directory(history, revision) as parent:
            yield parent, ids, files


def read_annotation(fd, project, revision, key, files):
    pin = read_json(fd, 'manifest.json')
    check_annotation(pin, project, revision, files)
    if pin['id'] != key:
        raise BenchError('Annotation identity mismatch')
    return pin


def read_annotations(store, project, revision):
    records = []
    with record_directory(store, project, revision, 'annotations') as (parent, ids, files):
        for key in ids:
            try:
                with child_directory(parent, key) as fd:
                    records.append(read_annotation(fd, project, revision, key, files))
            except (OSError, ValueError, RecursionError):
                records.append({'id':key, 'unavailable':True})
    return records


def read_attempts(store, project, revision):
    with record_directory(store, project, revision) as (parent, ids, _):
        records = []
        for attempt in ids:
            with child_directory(parent, attempt) as fd:
                records.append(read_attempt(fd, project, revision, attempt))
        return records


def read_page(store, project, revision, before=None):
    """Use a committed ID as the cursor so new appends never shift older pages."""
    with record_directory(store, project, revision) as (parent, ids, _):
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
    with record_directory(store, project, revision) as (parent, ids, _):
        if attempt not in ids:
            raise FileNotFoundError('Attempt not found')
        with child_directory(parent, attempt) as fd:
            record = read_attempt(fd, project, revision, attempt)
            return record if name is None else verified_file(fd, record['attachments'], name)
