"""Physical print records are observations, independent of revision check evidence."""
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import sys
import uuid

from .store import (BenchError, MAX_FILE, StateChanged, child_directory, directory, encoded,
                    filename, identifier, install_record, read_bytes, read_json, state_tag,
                    validate_file_entry, verified_file)


def validate_attempt(spec):
    fields = {'id', 'printer', 'material', 'result', 'feedback', 'layer_height_mm',
              'infill_percent', 'attachments'}
    if not isinstance(spec, dict) or set(spec) - fields:
        raise BenchError('Expected an attempt object with known fields')
    identifier(spec.get('id'))
    for key, limit in [('printer', 256), ('material', 256), ('feedback', 10000)]:
        value = spec.get(key)
        if not isinstance(value, str) or not value.strip() or len(value) > limit:
            raise BenchError(f'{key} must be nonempty text (max {limit} characters)')
    if spec.get('result') not in ('passed', 'failed'):
        raise BenchError('Attempt result must be passed or failed')
    if 'layer_height_mm' in spec:
        height = spec['layer_height_mm']
        if type(height) not in (int, float) or not 0 < height <= sys.float_info.max:
            raise BenchError('layer_height_mm must be a positive finite number')
    if 'infill_percent' in spec:
        infill = spec['infill_percent']
        if type(infill) not in (int, float) or not 0 <= infill <= 100:
            raise BenchError('infill_percent must be between 0 and 100')
    names = spec.get('attachments', [])
    if not isinstance(names, list) or len(names) > 100:
        raise BenchError('Expected up to 100 attachment filenames')
    for name in names:
        if filename(name) == 'manifest.json':
            raise BenchError('manifest.json is reserved')
    if len(set(names)) != len(names):
        raise BenchError('Duplicate attachment name')


def local_content(spec, source):
    validate_attempt(spec)
    content = {}
    if spec.get('attachments'):
        if source is None:
            raise BenchError('Attachments require --source')
        remaining = MAX_FILE
        with directory(source) as sfd:
            for name in spec['attachments']:
                content[name] = read_bytes(sfd, name, remaining)
                remaining -= len(content[name])
    return content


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
