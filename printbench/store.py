"""Folder/JSON storage. Only project.json makes an installed revision visible."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import uuid

from .common import (BenchError, MAX_FILE, MAX_JSON, VERSION, child_directory, decode_json,
                     directory, filename, identifier, local_content, read_bytes, read_json,
                     validate_file_entry, validate_spec, write_bytes)

MAX_TOTAL = 256 * 1024 * 1024


class StateChanged(BenchError):
    pass


def state_tag(data):
    # The committed bytes include project identity, full state and (on writes) a fresh nonce.
    return hashlib.sha256(data).hexdigest()[:32]


def encoded(value, *, compact=False):
    data = (json.dumps(value, indent=None if compact else 2, separators=(',', ':') if compact else None,
                       ensure_ascii=False, allow_nan=False) + '\n').encode()
    if len(data) > MAX_JSON:
        raise BenchError('Serialized JSON exceeds reader size limit')
    return data


def replace_index(pfd, data):
    pointer = '.pointer-' + uuid.uuid4().hex
    try:
        write_bytes(pfd, pointer, data)
        os.replace(pointer, 'project.json', src_dir_fd=pfd, dst_dir_fd=pfd)
    finally:
        try:
            os.unlink(pointer, dir_fd=pfd)
        except FileNotFoundError:
            pass
    os.fsync(pfd)


def verified_file(fd, entries, name):
    entry = next((a for a in entries if a['name'] == name), None)
    if entry is None:
        raise BenchError('Artifact is not published')
    data = read_bytes(fd, name)
    if len(data) != entry['bytes'] or hashlib.sha256(data).hexdigest() != entry['sha256']:
        raise BenchError('Artifact integrity check failed')
    return data, entry


def install_record(pfd, parent, key, content, manifest_bytes, index_bytes, *, ancestor=None):
    """Install immutable files before publishing the pointer, under the writer lock."""
    try:
        os.stat(key, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        raise BenchError('Record path already exists (possibly an unpublished orphan)')
    stage = '.stage-' + uuid.uuid4().hex
    installed = committed = False
    os.mkdir(stage, mode=0o700, dir_fd=parent)
    try:
        with child_directory(parent, stage) as staging:
            for name, data in content.items():
                write_bytes(staging, name, data)
            write_bytes(staging, 'manifest.json', manifest_bytes)
            os.fsync(staging)
        os.rename(stage, key, src_dir_fd=parent, dst_dir_fd=parent)
        installed = True
        os.fsync(parent)
        if ancestor is not None:
            os.fsync(ancestor)
        replace_index(pfd, index_bytes)
        committed = True
    finally:
        if installed and not committed:
            # A replace can succeed and still raise before returning. Keep the
            # installed record if reading back the committed pointer fails.
            try:
                committed = read_bytes(pfd, 'project.json', MAX_JSON) == index_bytes
            except FileNotFoundError:
                pass
        if not committed:
            shutil.rmtree(key if installed else stage, dir_fd=parent)


class Store:
    def __init__(self, root):
        self.root = Path(os.path.abspath(root))

    @contextmanager
    def _writer(self, *, create=False):
        with directory(self.root, create=create) as root:
            fcntl.flock(root, fcntl.LOCK_EX)
            yield root

    def _index(self, pfd, project):
        # Atomic replacement leaves an already-open fd on one complete index snapshot.
        data = read_bytes(pfd, 'project.json', MAX_JSON)
        index = decode_json(data)
        if not isinstance(index, dict) or index.get('schema') != 1 or index.get('id') != project:
            raise BenchError('Invalid project index')
        revisions = index.get('revisions')
        if not isinstance(revisions, list) or not revisions:
            raise BenchError('Invalid revision list')
        for rev in revisions:
            identifier(rev)
        if len(set(revisions)) != len(revisions) or index.get('current') not in revisions:
            raise BenchError('Invalid current revision pointer')
        attempts = index.get('attempts', {})
        if not isinstance(attempts, dict) or set(attempts) - set(revisions):
            raise BenchError('Invalid attempt index')
        for ids in attempts.values():
            if not isinstance(ids, list):
                raise BenchError('Invalid attempt list')
            for attempt in ids:
                identifier(attempt)
            if len(set(ids)) != len(ids):
                raise BenchError('Duplicate attempt ID')
        if 'version' not in index and 'archived' not in index:
            index['archived'] = False
        elif (type(index.get('archived')) is not bool or not isinstance(index.get('version'), str)
                or not VERSION.fullmatch(index['version'])):
            raise BenchError('Invalid project visibility state')
        return index, data

    def _visible_index(self, pfd, project):
        index, _ = self._index(pfd, project)
        if index['archived']:
            raise FileNotFoundError('Project not found')
        return index

    def state(self, project):
        identifier(project)
        with directory(self.root) as root, child_directory(root, project) as pfd:
            index, data = self._index(pfd, project)
            return state_tag(data), {key:index[key] for key in ('current','archived')}

    def set_archived(self, project, archived, expected):
        identifier(project)
        with self._writer() as root, child_directory(root, project) as pfd:
            index, data = self._index(pfd, project)
            if state_tag(data) != expected:
                raise StateChanged('Project state changed')
            if index['archived'] == archived:
                raise BenchError('Project is already in that state')
            index.update(version=uuid.uuid4().hex, archived=archived)
            data = encoded(index, compact=True)
            replace_index(pfd, data)
            return state_tag(data), {key:index[key] for key in ('current','archived')}

    def history(self, project):
        identifier(project)
        with directory(self.root) as root, child_directory(root, project) as pfd:
            index = self._visible_index(pfd, project)
            return {key:index[key] for key in ('current','revisions')}

    def get(self, project, revision=None):
        identifier(project)
        if revision is not None:
            identifier(revision)
        with directory(self.root) as root, child_directory(root, project) as pfd:
            return self._manifest(pfd, project, self._visible_index(pfd, project), revision)

    def _manifest(self, pfd, project, index, revision=None):
        revision = revision or index['current']
        if revision not in index['revisions']:
            raise BenchError('Revision is not published')
        with child_directory(pfd, 'revisions') as revs, child_directory(revs, revision) as rfd:
            result = read_json(rfd, 'manifest.json')
        if not isinstance(result, dict) or result.get('id') != project or result.get('revision') != revision:
            raise BenchError('Invalid revision identity')
        artifacts = result.get('artifacts')
        if not isinstance(artifacts, list) or not artifacts:
            raise BenchError('Invalid artifact manifest')
        for entry in artifacts:
            validate_file_entry(entry)
        return result

    def catalog(self, query=''):
        from .catalog import catalog
        return catalog(self, query)

    def list(self):
        if not self.root.exists() and not self.root.is_symlink():
            return []
        projects = []
        with directory(self.root) as root:
            for project in sorted(os.listdir(root)):
                with child_directory(root, identifier(project)) as pfd:
                    try:
                        index = self._visible_index(pfd, project)
                    except FileNotFoundError:
                        continue  # A first publish may still be staging, or have failed.
                    projects.append(self._manifest(pfd, project, index))
        return projects

    def artifact(self, project, revision, name):
        identifier(project)
        identifier(revision)
        filename(name)
        with directory(self.root) as root, child_directory(root, project) as pfd:
            manifest = self._manifest(pfd, project, self._visible_index(pfd, project), revision)
            with child_directory(pfd, 'revisions') as revs, child_directory(revs, revision) as rfd:
                return verified_file(rfd, manifest['artifacts'], name)

    def attempts(self, project, revision):
        from .attempts import read_attempts
        return read_attempts(self, project, revision)

    def attempt_page(self, project, revision, before=None):
        from .attempts import read_page
        return read_page(self, project, revision, before)

    def attempt(self, project, revision, attempt):
        from .attempts import read_entry
        return read_entry(self, project, revision, attempt)

    def attempt_file(self, project, revision, attempt, name):
        from .attempts import read_entry
        filename(name)
        return read_entry(self, project, revision, attempt, name)

    def record_attempt(self, project, revision, spec, source=None):
        return self._record_attempt(project, revision, spec, local_content(spec, source))

    def _record_attempt(self, project, revision, spec, content, *, expected=None):
        from .attempts import record
        return record(self, project, revision, spec, content, expected)

    def publish(self, spec, source):
        validate_spec(spec)
        # Open/read sources before creating anything in the store.
        content = {}
        with directory(source) as sfd:
            for name in spec['artifacts']:
                content[name] = read_bytes(sfd, name)
                if sum(map(len, content.values())) > MAX_TOTAL:
                    raise BenchError('Total artifacts exceed 256 MiB')
        return self._publish(spec, content, os.path.abspath(source))

    def _publish(self, spec, content, source, *, expected=None):
        project, revision = spec['id'], spec['revision']
        manifest = {key:value for key,value in spec.items() if key != 'artifacts'}
        manifest['schema'] = 1
        manifest['status'] = dict.fromkeys(('mesh','slicer','physical'), 'unknown') | spec.get('status', {})
        manifest['status_evidence'] = spec.get('status_evidence', {})
        manifest['artifacts'] = [
            {'name':name, 'bytes':len(data), 'sha256':hashlib.sha256(data).hexdigest(),
             'provenance':{'source_directory':source, 'source_name':name}}
            for name,data in content.items()]
        manifest_bytes = encoded(manifest)
        create = expected in (None, '*')
        with self._writer(create=create) as root:
            with child_directory(root, project, create=create) as pfd:
                try:
                    index, data = self._index(pfd, project)
                except FileNotFoundError:
                    if not create:
                        raise StateChanged('Project state changed') from None
                    index = {'schema':1,'id':project,'current':None,'revisions':[], 'archived':False}
                else:
                    if expected == '*' or (expected is not None and state_tag(data) != expected):
                        raise StateChanged('Project state changed')
                if index['archived']:
                    raise BenchError('Archived project must be restored before publication')
                if revision in index['revisions']:
                    raise BenchError('Duplicate revision; publish a new revision ID')
                index['revisions'].append(revision)
                index['current'] = revision
                index['version'] = uuid.uuid4().hex
                index_bytes = encoded(index, compact=True)
                with child_directory(pfd, 'revisions', create=True) as revs:
                    install_record(pfd, revs, revision, content, manifest_bytes, index_bytes)
                    os.fsync(root)
        return manifest
