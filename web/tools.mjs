import {app, el, link, icon, toast, copyText, getTheme, setTheme, preference, remember, statuses} from './api.mjs';

function page(title, description) {
  const area = el('section', undefined, 'tools-page');
  const intro = el('div', undefined, 'tools-intro');
  intro.append(el('h1', title), el('p', description, 'muted'));
  area.append(intro);
  app.replaceChildren(area);
  return area;
}

function button(label, glyph, onClick, style) {
  const node = el('button', label, style);
  node.type = 'button';
  if (glyph) node.prepend(icon(glyph, 16));
  node.addEventListener('click', onClick);
  return node;
}

const COMMIT = /^[0-9a-f]{40}$/;

export function settings(version, commit) {
  const area = page('Settings', 'Your preferences apply to this browser.');
  function choices(title, description, values, current, save) {
    const group = el('section', undefined, 'panel tool-setting');
    group.append(el('h2', title), el('p', description, 'muted'));
    const options = el('div', undefined, 'tool-options');
    options.setAttribute('role', 'group');
    options.setAttribute('aria-label', title);
    for (const [label, glyph] of values) {
      const value = label.toLowerCase();
      const choice = button(label, glyph, () => {
        save(value);
        for (const item of options.children) item.setAttribute('aria-pressed', String(item === choice));
      });
      choice.setAttribute('aria-pressed', String(value === current));
      options.append(choice);
    }
    group.append(options);
    area.append(group);
    return options;
  }
  const themes = choices('Appearance', 'System follows the light or dark theme of your device.',
    [['System','monitor'], ['Light','sun'], ['Dark','moon']], getTheme(), setTheme);
  // The top bar can also change the theme while Settings is open.
  new MutationObserver(() => {
    for (const item of themes.children)
      item.setAttribute('aria-pressed', String(item.textContent.toLowerCase() === getTheme()));
  }).observe(document.documentElement, {attributes:true, attributeFilter:['data-theme']});
  choices('Library view', 'Choose how projects open in the library.',
    [['Grid','layout-grid'], ['List','list']], preference('view') === 'list' ? 'list' : 'grid',
    value => remember('view', value));
  const profiles = link('Printer profiles', '/?view=printers', 'button');
  profiles.prepend(icon('printer'));
  area.append(profiles);
  if (typeof version === 'string' && version) {
    const identity = typeof commit === 'string' && COMMIT.test(commit)
      ? `PrintBench v${version} (${commit.slice(0, 7)})`
      : 'PrintBench v' + version;
    area.append(el('p', identity, 'muted'));
  }
}

function saved(key) {
  try { return JSON.parse(preference(key, null)); }
  catch { return null; }
}

const validDimensions = values => Array.isArray(values) && values.length === 3 &&
  values.every(n => Number.isFinite(n) && n > 0);
const validName = name => typeof name === 'string' && name.trim() && name.length <= 80;

// The viewer can change the build volume directly, including in older workspaces.
export function printerState(profiles, build, selectedName) {
  const list = Array.isArray(profiles) ? profiles.filter(p => validName(p?.name) && validDimensions(p.dimensions)) : [];
  if (!validDimensions(build)) return {list};
  const matches = list.filter(p => p.dimensions.every((n, i) => n === build[i]));
  const current = matches.find(p => p.name === selectedName) || matches[0];
  return {list, current, custom:current ? undefined : build};
}

export function printers() {
  const area = page('Printers', 'Choose a build volume for fit checks in the 3D viewer. Profiles stay in this browser.');
  const {list, current, custom} = printerState(saved('printers.v1'), saved('build-mm'), preference('printer'));
  const selected = current || (custom && {name:'', dimensions:custom});
  const editor = el('div');
  const cards = el('div', undefined, 'printer-cards');
  const add = button('Add printer', 'plus', () => edit(), 'primary');
  area.append(add, editor, cards);

  function save(next, active, message) {
    try {
      localStorage.setItem('printbench.printers.v1', JSON.stringify(next));
      if (active) {
        localStorage.setItem('printbench.build-mm', JSON.stringify(active.dimensions));
        localStorage.setItem('printbench.printer', active.name);
      } else {
        localStorage.removeItem('printbench.build-mm');
        localStorage.removeItem('printbench.printer');
      }
    } catch {
      toast('Check browser storage permissions to save printers.');
      return;
    }
    printers();
    const target = app.querySelector('.selected-printer button') || app.querySelector('.tools-page > button');
    target.focus();
    toast(message);
  }

  function edit(profile) {
    const form = el('form', undefined, 'panel printer-form');
    const fields = el('div', undefined, 'printer-fields');
    const error = el('p', undefined, 'tools-error');
    error.setAttribute('role', 'alert');
    function field(text, type, value) {
      const label = el('label', text);
      const input = el('input');
      input.type = type;
      input.value = value ?? '';
      input.required = true;
      if (type === 'number') {
        input.inputMode = 'decimal';
        input.step = 'any';
        input.min = 0;
      } else input.maxLength = 80;
      label.append(input);
      fields.append(label);
      return input;
    }
    const name = field('Printer name', 'text', profile?.name);
    const axes = ['X', 'Y', 'Z'].map((axis, i) => field(axis + ' (mm)', 'number', profile?.dimensions[i]));
    const submit = el('button', 'Save printer', 'primary');
    const actions = el('div', undefined, 'tool-actions');
    actions.append(submit, button('Cancel', null, () => {
      editor.replaceChildren();
      cards.hidden = false;
      add.hidden = false;
      add.focus();
    }));
    form.append(el('h2', profile?.name ? 'Edit printer' : 'New printer'),
      el('p', 'Enter the usable build volume in millimetres. Saving selects this printer for fit checks.', 'muted'),
      fields, error, actions);
    form.onsubmit = event => {
      event.preventDefault();
      const draft = {name:name.value.trim(), dimensions:axes.map(input => input.valueAsNumber)};
      if (!validName(draft.name)) error.textContent = 'Enter a printer name.';
      else if (list.some(p => p !== profile && p.name.toLowerCase() === draft.name.toLowerCase()))
        error.textContent = 'Choose a unique printer name.';
      else if (!validDimensions(draft.dimensions)) error.textContent = 'Enter three positive dimensions.';
      else {
        const next = list.includes(profile) ? list.map(p => p === profile ? draft : p) : [...list, draft];
        save(next, draft, 'Printer selected for fit checks');
      }
    };
    add.hidden = true;
    cards.hidden = true;
    editor.replaceChildren(form);
    name.focus();
  }

  function card(profile, temporary = false) {
    const active = temporary || profile === current;
    const node = el('article', undefined, 'panel printer-card');
    if (active) node.classList.add('selected-printer');
    const title = el('div', undefined, 'printer-title');
    title.append(icon('printer', 22), el('h2', profile.name));
    if (active) title.append(el('span', 'Selected', 'printer-selected'));
    const controls = el('div', undefined, 'tool-actions');
    controls.append(active
      ? button('Clear selection', null, () => save(list, null, 'Fit checks cleared'))
      : button('Use for fit', 'check', () => save(list, profile, 'Printer selected for fit checks')));
    if (temporary) controls.append(button('Save as profile', 'plus', () => edit({dimensions:custom})));
    else {
      const remove = button('Delete', 'trash-2', () => {
        const confirm = button('Confirm delete', 'trash-2', () =>
          save(list.filter(p => p !== profile), active ? null : selected, 'Printer removed'),
          'tools-error');
        const cancel = button('Cancel', null, () => {
          confirm.replaceWith(remove);
          cancel.remove();
          remove.focus();
        });
        remove.replaceWith(confirm, cancel);
        cancel.focus();
      });
      controls.append(button('Edit', 'pencil', () => edit(profile)), remove);
    }
    node.append(title, el('p', profile.dimensions.join(' × ') + ' mm', 'printer-size'), controls);
    cards.append(node);
  }

  if (custom) card({name:'Custom volume', dimensions:custom}, true);
  for (const profile of list) card(profile);
  if (!cards.childElementCount) {
    const empty = el('div', undefined, 'panel tools-empty');
    empty.append(icon('printer', 36), el('h2', 'No printer profiles yet'),
      el('p', 'Save a printer to check which parts fit, including after rotation.', 'muted'));
    cards.append(empty);
  }
}

export {page, button, saved};

export function publishInstructions(spec, fromZip = false) {
  const section = el('section', undefined, 'panel publish-instructions');
  const command = 'python3 -m printbench --data "/path/to/library" publish --spec "/path/to/spec.json" --source "/path/to/artifacts"';
  const json = JSON.stringify(spec, null, 2);
  const details = el('details');
  details.append(el('summary', 'Publication spec'), el('pre', json));
  const buttons = el('div', undefined, 'tool-actions');
  buttons.append(button('Copy spec', 'copy', async () => { if (!await copyText(json)) details.open = true; }),
    button('Copy command', 'copy', () => copyText(command)));
  section.append(el('h2', 'Publish from the command line'),
    el('p', (fromZip ? 'Extract trusted artifacts to an empty directory. ' : 'Use the filenames listed in the spec. ') +
      'Save the spec separately as spec.json. Choose a new revision ID if this one already exists.'),
    details, el('p', 'From the PrintBench checkout, replace the paths below and run the command.'), el('pre', command), buttons);
  return section;
}

async function showArchive({spec, preview}, area) {
  const files = el('details', undefined, 'archive-files');
  files.append(el('summary', spec.artifacts.length + (spec.artifacts.length === 1 ? ' artifact' : ' artifacts')));
  const list = el('ul');
  for (const name of spec.artifacts) list.append(el('li', name));
  files.append(list);
  const card = el('article', undefined, 'panel archive-project');
  card.append(el('p', spec.id + ' · ' + spec.revision, 'eyebrow'), el('h2', spec.name),
    el('p', spec.dimensions_mm.join(' × ') + ' mm'), statuses(spec), el('p', spec.notes), files);
  area.replaceChildren(card, publishInstructions(spec, true));
  if (!preview) return;
  const {parseModel, STLViewer} = await import('./viewer.mjs');
  let mesh;
  try { mesh = await parseModel(preview.name, preview.buffer); }
  catch {
    card.append(el('p', 'No 3D preview available for ' + preview.name + '.', 'muted'));
    return;
  }
  const canvas = el('canvas');
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', preview.name + '. Drag or use arrow keys to rotate. Home resets.');
  const pieces=el('div',undefined,'piece-controls');
  card.append(pieces,canvas, el('p', preview.name + ' · Drag or use arrow keys to rotate', 'muted'));
  if (mesh.sourceTriangles && !mesh.detail) card.append(el('p', 'Simplified preview', 'muted'));
  const viewer = new STLViewer([canvas], saved('viewer.v1'));
  viewer.setMesh(canvas, mesh, pieces);
  return viewer;
}

export function importArchive(restore, initialFile) {
  const area = page('Import ZIP', 'Check a PrintBench export on this device before restoring a project.');
  area.firstChild.append(link('Start with individual files', '/?view=import'));
  const drop = el('section', undefined, 'archive-drop');
  const picker = el('input');
  picker.type = 'file';
  picker.accept = '.zip,application/zip';
  picker.hidden = true;
  const choose = button('Choose ZIP', 'folder-open', () => picker.click(), 'primary');
  const label = el('h2', 'Drop a PrintBench ZIP here');
  const status = el('div', undefined, 'archive-status');
  const result = el('div', undefined, 'archive-result');
  const message = (text, error = false) => {
    status.setAttribute('role', error ? 'alert' : 'status');
    status.classList.toggle('tools-error', error);
    status.textContent = text;
  };
  let viewer;
  async function inspect(files) {
    if (choose.disabled) return;
    viewer?.destroy();
    result.replaceChildren();
    drop.classList.remove('has-file');
    label.textContent = 'Drop a PrintBench ZIP here';
    if (files.length !== 1) return message('Choose one revision ZIP at a time.', true);
    const file = files[0];
    choose.disabled = true;
    message('Checking ' + file.name + '…');
    try {
      const {inspectArchive} = await import('./archive.mjs');
      const archive = await inspectArchive(file, !!restore);
      viewer = await showArchive(archive, result);
      if (restore) result.prepend(restore(archive, drop));
      drop.classList.add('has-file');
      label.textContent = file.name;
      message('Artifact hashes verified against the included manifest. Confirm the source before publishing.');
      status.prepend(icon('shield-check', 18));
    } catch (error) {
      result.replaceChildren();
      message(error instanceof SyntaxError ? 'Invalid revision manifest.' : error.message, true);
    } finally {
      choose.disabled = false;
    }
  }
  picker.onchange = () => {
    inspect(picker.files);
    picker.value = '';
  };
  drop.ondragover = event => {
    event.preventDefault();
    drop.classList.add('dragging');
  };
  drop.ondragleave = () => drop.classList.remove('dragging');
  drop.ondrop = event => {
    event.preventDefault();
    drop.classList.remove('dragging');
    inspect(event.dataTransfer.files);
  };
  drop.append(icon('file-archive', 38), label,
    el('p', 'Use the ZIP downloaded from a project revision.', 'muted'), choose, picker);
  area.append(drop, status, result);
  if (initialFile) inspect([initialFile]);
}
