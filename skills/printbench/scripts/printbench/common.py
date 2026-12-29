"""Specifications and bounded file access shared by the local and hosted CLIs."""
import argparse
from contextlib import contextmanager
from datetime import datetime
import json
import os
from pathlib import Path
import re
import stat
import sys
import unicodedata

ID = re.compile(r'[a-z0-9][a-z0-9-]{0,63}\Z')
FILENAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,119}\Z')
MAX_FILE = 64 * 1024 * 1024
MAX_JSON = 1024 * 1024
VERSION = re.compile(r'[a-f0-9]{32}')


class BenchError(ValueError):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise BenchError(message)


def identifier(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise BenchError('IDs must be 1–64 lowercase letters, digits or hyphens')
    return value


def filename(value):
    if not isinstance(value, str) or not FILENAME.fullmatch(value):
        raise BenchError('Artifact names must be safe basenames (1–120 characters)')
    return value


@contextmanager
def directory(path, create=False):
    """Walk with no-follow dirfds, including every ancestor of absolute paths."""
    path = Path(os.path.abspath(path))
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            if create:
                try:
                    os.mkdir(part, mode=0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


@contextmanager
def child_directory(fd, name, create=False):
    if create:
        try:
            os.mkdir(name, mode=0o700, dir_fd=fd)
        except FileExistsError:
            pass
    child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
    try:
        yield child
    finally:
        os.close(child)


def read_bytes(fd, name, limit=MAX_FILE):
    handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    with os.fdopen(handle, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise BenchError('Expected a regular file within size limit')
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise BenchError('File exceeds size limit')
        return data


def decode_json(data):
    try:
        return json.loads(data)
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise BenchError('Invalid JSON manifest') from exc


def read_json(fd, name):
    return decode_json(read_bytes(fd, name, MAX_JSON))


def write_bytes(fd, name, data):
    handle = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o600, dir_fd=fd)
    with os.fdopen(handle, 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def validate_spec(spec):
    if not isinstance(spec, dict):
        raise BenchError('Specification must be an object')
    allowed = {'id','revision','name','requirements','dimensions_mm','notes','status',
               'status_evidence','artifacts','thumbnail','tags'}
    if set(spec) - allowed:
        raise BenchError('Unknown specification fields')
    identifier(spec.get('id'))
    identifier(spec.get('revision'))
    for key in ['name','notes']:
        if not isinstance(spec.get(key), str) or not spec[key].strip() or len(spec[key]) > 10000:
            raise BenchError(f'{key} must be nonempty text (max 10000 characters)')
    tags = spec.get('tags', [])
    if not isinstance(tags, list) or len(tags) > 24:
        raise BenchError('Expected up to 24 tags')
    for tag in tags:
        identifier(tag)
    if len(set(tags)) != len(tags):
        raise BenchError('Duplicate tag')
    req = spec.get('requirements')
    if not isinstance(req, list) or not req or len(req) > 100 or any(
            not isinstance(v, str) or not v.strip() or len(v) > 10000 for v in req):
        raise BenchError('requirements must be a nonempty list of text')
    dims = spec.get('dimensions_mm')
    if not isinstance(dims, list) or len(dims) != 3 or any(
            type(v) not in (int,float) or not 0 < v <= sys.float_info.max for v in dims):
        raise BenchError('dimensions_mm must contain three positive finite float-range numbers')
    names = spec.get('artifacts')
    if not isinstance(names, list) or not names or len(names) > 100:
        raise BenchError('artifacts must contain 1–100 basenames')
    for name in names:
        filename(name)
        if name == 'manifest.json':
            raise BenchError('manifest.json is reserved')
    if len(set(names)) != len(names):
        raise BenchError('Duplicate artifact name')
    if spec.get('thumbnail') is not None and (
            spec['thumbnail'] not in names or Path(spec['thumbnail']).suffix.lower() not in {'.png','.jpg','.jpeg'}):
        raise BenchError('thumbnail must name a supplied PNG or JPEG')
    statuses = spec.get('status', {})
    if not isinstance(statuses, dict) or set(statuses) - {'mesh','slicer','physical'} or any(
            v not in ('unknown','passed','failed','not-tested') for v in statuses.values()):
        raise BenchError('Invalid independent mesh/slicer/physical status')
    evidence = spec.get('status_evidence', {})
    if not isinstance(evidence, dict) or set(evidence) - {'mesh','slicer','physical'} or any(
            v not in names for v in evidence.values()):
        raise BenchError('Status evidence must reference supplied artifacts')
    for key, value in statuses.items():
        if value in ('passed','failed') and key not in evidence:
            raise BenchError(f'{key} status requires a supplied evidence artifact')


def validate_file_entry(entry):
    if not isinstance(entry, dict):
        raise BenchError('Invalid artifact entry')
    filename(entry.get('name'))
    if not isinstance(entry.get('sha256'), str) or not re.fullmatch('[a-f0-9]{64}', entry['sha256']):
        raise BenchError('Invalid artifact hash')
    if type(entry.get('bytes')) is not int or not 0 <= entry['bytes'] <= MAX_FILE:
        raise BenchError('Invalid artifact size')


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


def validate_annotation(spec):
    if not isinstance(spec, dict) or set(spec) != {'id', 'file', 'point', 'text'}:
        raise BenchError('Expected a model annotation')
    identifier(spec['id'])
    if not filename(spec['file']).lower().endswith(('.stl', '.3mf')):
        raise BenchError('Expected an STL or 3MF file')
    point = spec['point']
    if not isinstance(point, list) or len(point) != 3 or any(
            type(v) not in (int, float) or not -sys.float_info.max <= v <= sys.float_info.max for v in point):
        raise BenchError('Expected three finite coordinates')
    text = spec['text']
    if (not isinstance(text, str) or not text.strip() or len(text) > 2000 or
            any(unicodedata.category(c) in ('Cc', 'Cf', 'Cs') and c not in '\t\n\r' for c in text)):
        raise BenchError('Expected annotation text (max 2000 characters)')


def check_annotation(record, project, revision, files):
    if (not isinstance(record, dict) or record.get('schema') != 1 or record.get('project') != project
            or record.get('revision') != revision or not isinstance(record.get('recorded_at'), str)):
        raise BenchError('Invalid annotation identity')
    validate_annotation({k:v for k,v in record.items() if k not in ('schema','project','revision','recorded_at')})
    if record['file'] not in files or datetime.fromisoformat(record['recorded_at']).tzinfo is None:
        raise BenchError('Invalid annotation target or timestamp')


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
