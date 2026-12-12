// Compare the recorded manifests. An unchanged filename alone says nothing about its content.
export function compareRevisions(before, after) {
  const files = [before, after].map(p => new Map(p.artifacts.map(a => [a.name, a])));
  const rows = [];
  function add(label, values, kind = 'text', changed = values[0] !== values[1]) {
    rows.push({label, values, kind, changed});
  }
  const pair = read => [read(before), read(after)];
  function reference(label, names) {
    const entries = names.map((name, i) => files[i].get(name));
    add(label, entries, 'file', names[0] !== names[1] || entries[0]?.sha256 !== entries[1]?.sha256);
  }
  add('Project name', pair(p => p.name));
  add('Tags', pair(p => [...(p.tags || [])].sort().join(', ') || '—'));
  ['X', 'Y', 'Z'].forEach((axis, i) => add(axis, pair(p => p.dimensions_mm[i] + ' mm')));
  for (const key of ['mesh', 'slicer', 'physical']) {
    const title = key[0].toUpperCase() + key.slice(1);
    add(title + ' check', pair(p => p.status[key]), 'status');
    reference(title + ' evidence', pair(p => p.status_evidence[key]));
  }
  add('Requirements', pair(p => p.requirements), 'list',
      JSON.stringify(before.requirements) !== JSON.stringify(after.requirements));
  add('Revision notes', pair(p => p.notes));
  reference('Thumbnail', pair(p => p.thumbnail));
  const artifacts = [];
  for (const name of new Set([...files[0].keys(), ...files[1].keys()])) {
    const [a, b] = files.map(map => map.get(name));
    const label = !a ? 'Added' : !b ? 'Removed' : a.sha256 === b.sha256 ? 'Unchanged' : 'Modified';
    artifacts.push({label, values: [a, b], kind: 'file', changed: label !== 'Unchanged'});
  }
  return {rows, artifacts};
}
