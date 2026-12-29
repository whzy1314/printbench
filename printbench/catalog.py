"""Small browser summaries. Each project is read from a single committed index."""
from datetime import datetime, timezone
import json
import os

from .attempts import read_attempt
from .integrity import revision_manifest
from .common import BenchError, child_directory, directory, identifier


def modified(fd):
    stamp = os.stat('manifest.json', dir_fd=fd, follow_symlinks=False).st_mtime
    return datetime.fromtimestamp(stamp, timezone.utc).isoformat(timespec='microseconds')


def summarize(pfd, project, index, terms):
    revision = index['current']
    with child_directory(pfd, 'revisions') as revs, child_directory(revs, revision) as rfd:
        _, p = revision_manifest(rfd, project, revision)
        updated = modified(rfd)
    tags = p.get('tags', [])
    if terms:
        text = '\n'.join([project, revision, p['name'], p['notes'], *p['requirements'], *tags]).casefold()
        if not all(term in text for term in terms):
            return None
    latest = None
    ids = index.get('attempts', {}).get(revision, [])
    if ids:
        attempt = ids[-1]
        try:
            with child_directory(pfd, 'attempts') as attempts, child_directory(attempts, revision) as runs, \
                    child_directory(runs, attempt) as afd:
                report = read_attempt(afd, project, revision, attempt)
                updated = max(updated, modified(afd))
                latest = {'id':attempt, 'result':report['result']}
        except (OSError, ValueError, RecursionError, OverflowError):
            latest = {'id':attempt, 'unavailable':True}
    parts = [a for a in p['artifacts'] if a['name'].lower().endswith(('.stl', '.3mf'))]

    def preview(suffix):
        return next(({k:a[k] for k in ('name','bytes','sha256')} for a in parts
                     if a['bytes'] <= 50*1024*1024 and a['name'].lower().endswith(suffix)), None)

    stl = preview('.stl')
    result = {key:p[key] for key in ('id','revision','name','dimensions_mm','status')}
    if 'recommended' in index:
        result['recommended'] = index['recommended']
    result.update(tags=tags, updated_at=updated, latest_attempt=latest,
                  thumbnail=p.get('thumbnail'), stl=stl, part_count=len(parts))
    if stl is None and (model := preview('.3mf')):
        result['three_mf'] = model
    json.dumps(result, ensure_ascii=False, allow_nan=False).encode()
    return result


def catalog(store, query):
    if not isinstance(query, str) or len(query) > 256:
        raise BenchError('Search query exceeds 256 characters')
    terms = query.casefold().split()
    result = {'projects':[], 'warnings':[]}
    if not store.root.exists() and not store.root.is_symlink():
        return result
    with directory(store.root) as root:
        for project in sorted(os.listdir(root)):
            visible = False
            try:
                with child_directory(root, identifier(project)) as pfd:
                    try:
                        index = store._visible_index(pfd, project)
                    except FileNotFoundError:
                        continue  # Hidden project, or publication not committed yet.
                    visible = True
                    summary = summarize(pfd, project, index, terms)
                    if summary is not None:
                        result['projects'].append(summary)
            except (OSError, ValueError, KeyError, RecursionError, OverflowError):
                # Don't expose untrusted filenames or IDs whose visibility is unknown.
                subject = f'Project {project}' if visible else 'A library entry'
                result['warnings'].append(f'{subject} could not be read. Run printbench verify.')
    return result
