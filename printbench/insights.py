"""Read-only JSON reports for people and agents, shared by both CLIs."""
from .common import BenchError, check_annotation, identifier, validate_file_entry, validate_spec

CHECKS = ('mesh', 'slicer', 'physical')
COMMANDS = ('diff', 'tasks', 'brief')


def add_commands(commands):
    diff = commands.add_parser('diff', help='compare two revision manifests by name and recorded hash')
    diff.add_argument('project')
    diff.add_argument('--from', dest='before', required=True, metavar='REV')
    diff.add_argument('--to', dest='after', required=True, metavar='REV')
    commands.add_parser('tasks', help='list outstanding checks on current visible revisions')
    brief = commands.add_parser('brief', help='summarize failed prints and checks for design review')
    brief.add_argument('project')
    brief.add_argument('--revision', required=True)


def files_by_name(manifest):
    files = {}
    for entry in manifest['artifacts']:
        validate_file_entry(entry)
        files[entry['name']] = {key: entry[key] for key in ('name', 'bytes', 'sha256')}
    return files


def checks(manifest, files):
    return {key: {'status': manifest['status'][key],
                  'evidence': files.get(manifest['status_evidence'].get(key))}
            for key in CHECKS}


def changes(before, after):
    return {key: {'before': before[key], 'after': after[key]} for key in before if before[key] != after[key]}


def design(manifest):
    return {key: manifest[key] for key in ('name', 'dimensions_mm', 'requirements', 'notes')} | {
        'tags': sorted(manifest.get('tags', []))}


def difference(before, after):
    left, right = files_by_name(before), files_by_name(after)
    files = []
    for name in sorted(left.keys() | right.keys()):
        a, b = left.get(name), right.get(name)
        if a is None or b is None:
            change = 'added' if a is None else 'removed'
        else:
            change = 'modified' if a['sha256'] != b['sha256'] else 'unchanged'
        files.append({'name': name, 'change': change, 'before': a, 'after': b})
    fields = changes(design(before) | {'thumbnail': left.get(before.get('thumbnail'))},
                     design(after) | {'thumbnail': right.get(after.get('thumbnail'))})
    return {'project': before['id'], 'from': before['revision'], 'to': after['revision'],
            'fields': fields, 'checks': changes(checks(before, left), checks(after, right)), 'files': files}


def pending(status, latest):
    # A later report informs triage only. It never edits published evidence.
    effective = status.copy()
    if latest is not None:
        effective['physical'] = latest.get('result') if not latest.get('unavailable') else None
    return [key for key in CHECKS if effective[key] != 'passed']


def tasks(catalog):
    if (not isinstance(catalog, dict) or not isinstance(catalog.get('projects'), list)
            or not isinstance(catalog.get('warnings'), list)
            or not all(isinstance(w, str) for w in catalog['warnings'])):
        raise BenchError('Invalid project catalog')
    items = []
    seen = set()
    for project in catalog['projects']:
        if (not isinstance(project, dict) or not isinstance(project.get('name'), str)
                or not project['name'].strip() or 'latest_attempt' not in project):
            raise BenchError('Invalid catalog project')
        key = identifier(project.get('id'))
        identifier(project.get('revision'))
        if key in seen:
            raise BenchError('Repeated project in catalog')
        seen.add(key)
        status = project.get('status')
        if (not isinstance(status, dict) or set(status) != set(CHECKS)
                or any(value not in ('unknown','not-tested','passed','failed') for value in status.values())):
            raise BenchError('Invalid catalog check status')
        latest = project['latest_attempt']
        if latest is not None:
            if not isinstance(latest, dict):
                raise BenchError('Invalid latest attempt')
            identifier(latest.get('id'))
            if not ((set(latest) == {'id', 'result'} and latest['result'] in ('passed', 'failed'))
                    or (set(latest) == {'id', 'unavailable'} and latest['unavailable'] is True)):
                raise BenchError('Invalid latest attempt')
        outstanding = pending(project['status'], latest)
        if outstanding:
            items.append({'project': project['id'], 'revision': project['revision'], 'name': project['name'],
                          'status': project['status'], 'latest_attempt': latest, 'pending_checks': outstanding})
            if 'recommended' in project:
                items[-1]['recommended'] = identifier(project['recommended'])
    return {'tasks': items, 'warnings': catalog['warnings']}


def reports(reader, project, revision):
    before = None
    seen = set()
    while True:
        page = reader.attempt_page(project, revision, before)
        rows = page['reports']
        for report in rows:
            key = identifier(report['id'])
            if key in seen:
                raise BenchError('Repeated print attempt in history')
            seen.add(key)
            if report != {'id': key, 'unavailable': True}:
                if (report.get('project'), report.get('revision')) != (project, revision):
                    raise BenchError('Print attempt identity mismatch')
                if report.get('result') not in ('passed', 'failed'):
                    raise BenchError('Invalid print result')
            yield report
        before = page['before']
        if before is None:
            return
        if not rows or before != rows[-1]['id']:
            raise BenchError('Invalid print history cursor')


def brief(reader, manifest):
    project, revision = manifest['id'], manifest['revision']
    files = files_by_name(manifest)
    history = reader.history(project)
    if (not isinstance(history, dict) or not isinstance(history.get('revisions'), list)
            or revision not in history['revisions']):
        raise BenchError('Revision missing from history')
    recommended = history.get('recommended')
    if recommended is not None and identifier(recommended) not in history['revisions']:
        raise BenchError('Invalid recommended revision')
    # Older servers expose history without pin counts or an annotations endpoint.
    counts = history.get('annotation_counts', {})
    count = counts.get(revision, 0) if isinstance(counts, dict) else None
    if type(count) is not int or count < 0:
        raise BenchError('Invalid annotation counts')
    pins = reader.annotations(project, revision) if count else []
    if not isinstance(pins, list) or len(pins) < count:
        raise BenchError('Invalid annotation list')
    annotations, missing_pins, seen = [], [], set()
    for pin in pins:
        key = identifier(pin.get('id') if isinstance(pin, dict) else None)
        if key in seen:
            raise BenchError('Repeated annotation ID')
        seen.add(key)
        if pin == {'id': key, 'unavailable': True}:
            missing_pins.append(key)
        else:
            check_annotation(pin, project, revision, files)
            annotations.append(pin)
    latest = latest_pass = None
    failed, unavailable = [], []
    for report in reports(reader, project, revision):
        if latest is None:
            latest = {key: report[key] for key in ('id', 'result', 'unavailable') if key in report}
        if report.get('unavailable'):
            unavailable.append(report['id'])
        elif report['result'] == 'failed':
            failed.append(report)
        elif latest_pass is None:
            latest_pass = report
    outstanding = pending(manifest['status'], latest)
    steps = []
    if unavailable:
        steps.append('Recover unreadable reports before drawing conclusions from the history.')
    if missing_pins:
        steps.append('Recover unreadable annotations before acting on model feedback.')
    if failed:
        if latest_pass:
            steps.append(f"Compare failed settings and feedback with passing attempt {latest_pass['id']} before changing the design.")
        else:
            steps.append('Check the failures against the requirements and isolate print settings from design changes.')
        steps.append('For a proposed revision, identify the affected requirement and a repeatable acceptance test.')
    if outstanding:
        steps.append('Collect evidence for outstanding checks: ' + ', '.join(outstanding) + '.')
    return {'project': project, 'revision': revision, 'design': design(manifest),
            'model_files': [f for f in files.values() if f['name'].lower().endswith(('.stl', '.3mf'))],
            'recommended': recommended, 'annotations': annotations, 'unavailable_annotations': missing_pins,
            'status': manifest['status'], 'evidence': manifest['status_evidence'],
            'evidence_files': {key: files[name] for key, name in manifest['status_evidence'].items()},
            'latest_attempt': latest,
            'failed_attempts': failed, 'latest_pass': latest_pass, 'unavailable_attempts': unavailable,
            'pending_checks': outstanding,
            'next_steps': steps}


def run(reader, args):
    if args.command == 'tasks':
        return tasks(reader.catalog())

    def revision(key):
        manifest = reader.get(args.project, key)
        if not isinstance(manifest, dict) or (manifest.get('id'), manifest.get('revision')) != (args.project, key):
            raise BenchError('Revision identity mismatch')
        if not isinstance(manifest.get('artifacts'), list) or 'status' not in manifest or 'status_evidence' not in manifest:
            raise BenchError('Incomplete revision manifest')
        spec = {k: v for k, v in manifest.items() if k != 'schema'}
        spec['artifacts'] = [entry.get('name') if isinstance(entry, dict) else None for entry in manifest['artifacts']]
        validate_spec(spec)
        if set(spec['status']) != set(CHECKS):
            raise BenchError('Incomplete check metadata')
        return manifest

    if args.command == 'diff':
        return difference(revision(args.before), revision(args.after))
    return brief(reader, revision(args.revision))
