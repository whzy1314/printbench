"""Complete revision ZIP downloads with integrity checks before response headers."""
from contextlib import contextmanager
from tempfile import TemporaryFile
from zipfile import ZipFile, ZipInfo

from .integrity import check_file, revision_manifest
from .common import BenchError, child_directory, directory, identifier


@contextmanager
def revision_zip(store, project, revision):
    """Yield a seekable archive and byte count only after every file has passed."""
    identifier(project)
    identifier(revision)
    with TemporaryFile() as stream:
        with directory(store.root) as root, child_directory(root, project) as pfd:
            index = store._visible_index(pfd, project)
            if revision not in index['revisions']:
                raise BenchError('Revision is not published')
            with child_directory(pfd, 'revisions') as parent, child_directory(parent, revision) as fd:
                raw, manifest = revision_manifest(fd, project, revision)
                # Fixed timestamps and stored members keep repeat downloads deterministic.
                with ZipFile(stream, 'w') as archive:
                    archive.writestr(ZipInfo('manifest.json'), raw)
                    for entry in manifest['artifacts']:
                        with archive.open(ZipInfo(entry['name']), 'w') as member:
                            check_file(fd, entry, member)
        size = stream.tell()
        stream.seek(0)
        yield stream, size
