import {el, link, api, icon, projectURL} from './api.mjs';
import {page, saved, button, importArchive, publishInstructions} from './tools.mjs';
import {parseModel, STLViewer} from './viewer.mjs';

const MiB = 1024 ** 2;
const validID = value => /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const endpoint = id => '/manage/v1/projects/' + encodeURIComponent(id);
const sameOrigin = {mode:'same-origin', redirect:'error', cache:'no-store'};
const total = files => files.reduce((sum, f) => sum + f.size, 0);

export function fileBatch(files) {
  if (!files.length || files.length > 100) throw Error('Choose 1–100 files.');
  if (total(files) > 64 * MiB) throw Error('Choose up to 64 MiB of files in total.');
  const names = new Set();
  return files.map(file => {
    const name = file.name.replace(/ +/g, '-');
    if (name === 'manifest.json' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(name))
      throw Error('Rename “' + file.name + '”. Use 1–120 letters, numbers, dots, underscores or hyphens, starting with a letter or number. manifest.json is reserved.');
    if (names.has(name)) throw Error('Duplicate filename “' + name + '”. Rename one file first.');
    names.add(name);
    return name === file.name ? file : new File([file], name, {type:file.type});
  });
}

export function tagsFrom(value) {
  const tags = value.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (tags.length > 24 || tags.some(tag => !validID(tag)) || new Set(tags).size !== tags.length)
    throw Error('Use up to 24 different tags, separated by commas. Use letters, numbers and hyphens, up to 64 characters each.');
  return tags;
}

export function suggestedRevision(revisions) {
  const taken = new Set(revisions);
  let n = revisions.length + 1;
  while (taken.has('r' + n)) n++;
  return 'r' + n;
}

// The existing hosted client protocol uses a big-endian length, UTF-8 metadata
// and each original file in manifest order. Blob parts avoid a second full copy.
export function uploadBody(spec, files) {
  if (files.length !== spec.artifacts.length || files.some((f,i) => f.name !== spec.artifacts[i]))
    throw Error('The selected files do not match the revision.');
  if (total(files) > 64 * MiB) throw Error('Browser uploads are limited to 64 MiB.');
  const meta = new TextEncoder().encode(JSON.stringify({spec, sizes:files.map(f => f.size)}));
  if (meta.length > MiB) throw Error('Project metadata must fit within 1 MiB.');
  const prefix = new DataView(new ArrayBuffer(4));
  prefix.setUint32(0, meta.length);
  return new Blob([prefix, meta, ...files], {type:'application/octet-stream'});
}

async function currentProject(id) {
  if (!validID(id)) throw Error('Invalid project ID.');
  const state = await fetch(endpoint(id) + '/state', sameOrigin);
  const etag = state.headers.get('ETag');
  if (!state.ok || !/^"[a-f0-9]{32}"$/.test(etag)) throw Error('Cannot read the current project state.');
  const {current, archived} = await state.json();
  if (archived || !validID(current)) throw Error('This project is unavailable.');
  const base = '/api/projects/' + id;
  const [project, history] = await Promise.all([api(base + '/revisions/' + current), api(base + '/history')]);
  if (project.id !== id || project.revision !== current || history.current !== current)
    throw Error('The project changed. Reload to start from its latest revision.');
  return {project, revisions:history.revisions, etag};
}

async function publish(spec, files, etag) {
  const headers = etag ? {'If-Match':etag} : {'If-None-Match':'*'};
  const body = uploadBody(spec, files);
  const unknown = 'Could not confirm publication. Check the project history before retrying.';
  let result;
  try {
    result = await fetch(endpoint(spec.id), {...sameOrigin, method:'PUT', headers, body});
  } catch { throw Error(unknown); }
  if (result.status === 412) throw Error(etag
    ? 'This project changed. Check the latest revision and reload before publishing.'
    : 'This project ID already exists. Choose another ID or add a revision to the existing project.');
  if (result.status === 409) throw Error('Publication conflict. Check the revision ID and project history.');
  if (result.status === 413) throw Error('Upload too large for this server. Reduce the file size.');
  if ([401,403,404,405].includes(result.status)) throw Error('Publishing is unavailable on this server.');
  if (result.status === 400) throw Error('The server rejected this revision. Check its fields and files.');
  if (result.status !== 201) throw Error(unknown);
  const manifest = await result.json().catch(() => null);
  if (manifest?.id !== spec.id || manifest.revision !== spec.revision) throw Error(unknown);
  return projectURL(spec.id, spec.revision);
}

function field(group, label, value = '', options = {}) {
  const wrapper = el('label', label);
  const {multiline, ...attrs} = options;
  const input = el(multiline ? 'textarea' : 'input');
  Object.assign(input, {value, required:true}, attrs);
  wrapper.append(input);
  group.append(wrapper);
  return input;
}

function publication(form, label, drop, action) {
  const submit = el('button', label, 'primary');
  const error = el('p', '', 'tools-error');
  error.setAttribute('role', 'alert');
  const controls = el('div', undefined, 'tool-actions');
  controls.append(submit);
  form.append(error, controls);
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    error.textContent = '';
    submit.disabled = drop.inert = true;
    const fields = form.querySelector('fieldset');
    fields.disabled = true;
    submit.textContent = 'Preparing…';
    try {
      const destination = await action(() => { submit.textContent = 'Publishing…'; });
      if (destination) {
        submit.textContent = 'Published';
        location.assign(destination);
        return;
      }
    } catch (e) {
      error.textContent = e.message;
    }
    submit.disabled = drop.inert = fields.disabled = false;
    submit.textContent = label;
  };
  return submit;
}

function restoreForm({spec, files}, drop) {
  const form = el('form', undefined, 'panel upload-form restore-form');
  form.append(el('h2', 'Restore as a new project'));
  if (!files) {
    form.append(el('p', 'This export exceeds the 64 MiB browser limit. Use the local CLI below.'));
    return form;
  }
  const fields = el('fieldset');
  const id = field(fields, 'Project ID', spec.id, {maxLength:64});
  form.append(fields, el('p', 'Publishes the verified files and metadata as revision ' + spec.revision + '. Existing projects are protected.', 'muted'));
  publication(form, 'Restore project', drop, async sending => {
    if (!validID(id.value)) throw Error('Enter a valid lowercase project ID.');
    sending();
    return publish({...spec, id:id.value}, files);
  });
  return form;
}

const isModel = f => /\.(stl|3mf)$/i.test(f.name);
const displaySize = n => n < 1024 ? n + ' B' : n < MiB ? Math.ceil(n/1024) + ' KiB' : (n/MiB).toFixed(2) + ' MiB';

function filePanel(panel, updateDimensions) {
  const list = el('div', undefined, 'upload-list');
  const preview = el('div', undefined, 'archive-project');
  const title = el('h2');
  panel.append(title, list, preview);
  let viewer, selected, measured, sizeSource, generation = 0;
  function useSize(force = false) {
    updateDimensions(measured || [], force);
    sizeSource = measured && selected;
  }
  async function show(file, suggest) {
    const request = ++generation;
    selected = file;
    viewer?.destroy();
    viewer = null;
    preview.replaceChildren();
    for (const item of list.querySelectorAll('button[aria-pressed]'))
      item.setAttribute('aria-pressed', String(item.value === file?.name));
    measured = null;
    if (suggest) useSize();
    if (!file) {
      preview.append(el('p', 'Add an STL or 3MF for a 3D preview, or enter dimensions manually.', 'muted'));
      return;
    }
    preview.append(el('p', 'Opening ' + file.name + '…', 'muted'));
    try {
      const mesh = await parseModel(file.name, file);
      if (request !== generation) return;
      const canvas = el('canvas');
      canvas.tabIndex = 0;
      canvas.setAttribute('role','img');
      canvas.setAttribute('aria-label', file.name + '. Drag or use arrow keys to rotate. Home resets.');
      const dims = mesh.dimensions.map(n => Number(n.toPrecision(7)));
      const info = el('p', file.name + ' · ' + dims.join(' × ') + ' mm', 'muted');
      preview.replaceChildren(canvas, info);
      if (dims.every(n => n > 0)) {
        measured = dims;
        if (suggest || !sizeSource) useSize();
        preview.append(button('Use these dimensions', null, () => useSize(true)));
      }
      viewer = new STLViewer([canvas], saved('viewer.v1'));
      viewer.setMesh(canvas, mesh);
    } catch (e) {
      if (request !== generation) return;
      preview.replaceChildren(el('p', 'Cannot preview ' + file.name + '. ' + e.message +
        ' You can still include this file and enter dimensions manually.', 'muted'));
    }
  }
  return (files, remove) => {
    list.replaceChildren();
    panel.hidden = !files.length;
    title.textContent = files.length + (files.length === 1 ? ' file' : ' files') + ' · ' + displaySize(total(files));
    for (const file of files) {
      const row = el('div');
      const name = isModel(file) ? button(file.name, 'box', () => show(file, false)) : el('span', file.name);
      if (isModel(file)) {
        name.value = file.name;
        name.setAttribute('aria-pressed', String(file === selected));
      }
      const discard = button('', 'x', () => remove(file));
      discard.setAttribute('aria-label', 'Remove ' + file.name);
      row.append(name, el('small', displaySize(file.size), 'muted'), discard);
      list.append(row);
    }
    const replaceSize = !files.includes(sizeSource);
    if (!files.includes(selected)) show(files.find(isModel), replaceSize);
    else if (replaceSize) useSize();
  };
}

export async function importProject(params, writable) {
  const restore = writable ? restoreForm : null;
  if (params.has('zip')) return importArchive(restore);
  const append = params.get('append');
  if (append !== null && !writable) throw Error('Browser publishing is disabled for this library.');
  const {project, revisions, etag} = append !== null ? await currentProject(append) : {};
  const area = page(project ? 'Add revision' : writable ? 'New project' : 'Prepare project',
    project ? project.name + ' · Current revision ' + project.revision + '. Include every file for the new revision. Earlier revisions stay intact.'
      : 'Choose your files, check the preview and fill in the project details.');
  document.title = area.querySelector('h1').textContent + ' · PrintBench';
  if (!writable) area.firstChild.append(el('p', 'Browser publishing is disabled. Files stay on this device. Prepare a spec for the CLI or an agent.', 'muted'));
  const drop = el('section', undefined, 'archive-drop upload-drop');
  const picker = el('input');
  Object.assign(picker, {type:'file', multiple:true, hidden:true});
  const choose = button('Choose files', 'folder-open', () => picker.click(), 'primary');
  const heading = el('h2', 'Drop project files here');
  drop.append(icon('folder-input',32), heading,
    el('p', 'STL, 3MF, STEP and supporting files · Up to 100 files, 64 MiB total', 'muted'), choose, picker);
  const zip = link('Import ZIP', '/?view=import&zip=1', 'button');
  if (!project) drop.append(zip);
  const warning = el('p', '', 'tools-error');
  warning.setAttribute('role','alert');
  const layout = el('div', undefined, 'upload-layout');
  const panel = el('section', undefined, 'panel upload-files');
  const form = el('form', undefined, 'panel upload-form');
  const result = el('div');
  area.append(drop, warning, layout, result);
  layout.append(panel, form);
  form.append(el('h2', 'Project details'));
  const fields = el('fieldset');
  form.append(fields);
  const name = field(fields, 'Project name', project?.name, {maxLength:10000, placeholder:'e.g. Shelf bracket'});
  const identifiers = el('div', undefined, 'upload-pair');
  fields.append(identifiers);
  const id = field(identifiers, 'Project ID', project?.id, {maxLength:64, readOnly:!!project});
  const revision = field(identifiers, 'Revision ID', project ? suggestedRevision(revisions) : 'r1', {maxLength:64});
  fields.append(el('small','IDs use lowercase letters, numbers and hyphens. Start with a letter or number.', 'muted'));
  const notes = field(fields, 'Description', '', {multiline:true, maxLength:10000, rows:3,
    placeholder:project ? 'What changed in this revision?' : 'What is this project for?'});
  const tags = field(fields, 'Tags', project?.tags?.join(', '), {required:false, placeholder:'functional, workshop'});
  const bounds = el('div', undefined, 'upload-bounds');
  fields.append(el('strong', 'Overall dimensions'), bounds);
  const axes = ['X','Y','Z'].map(axis => field(bounds, axis + ' (mm)', '', {type:'number', step:'any', min:0}));
  fields.append(el('small','Check the overall size. Preview measurements cover one part and assume STL units are millimetres.', 'muted'));
  const requirements = field(fields, 'Requirements', project?.requirements.join('\n'), {
    required:false, multiline:true, rows:2, placeholder:'Optional · one requirement per line'});
  form.append(el('p', writable ? 'Files stay local until you publish. Checks start as unknown.' : 'No files will be uploaded.', 'muted'));

  let files = [], manualSize = false, customID = !!project;
  const updateDimensions = (dims, force) => {
    if (manualSize && !force) return;
    axes.forEach((input,i) => input.value = dims[i] ?? '');
    manualSize = false;
    result.replaceChildren();
  };
  const draw = filePanel(panel, updateDimensions);
  for (const axis of axes) axis.oninput = () => { manualSize = true; };
  id.oninput = () => { customID = !!id.value; };
  name.oninput = () => {
    if (!customID) id.value = name.value.toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,64).replace(/^-|-$/g,'');
  };
  form.oninput = () => result.replaceChildren();
  const action = project ? 'Publish revision' : 'Publish project';
  const submit = publication(form, writable ? action : 'Prepare spec', drop, async sending => {
    if (!validID(id.value) || !validID(revision.value)) throw Error('Enter valid project and revision IDs.');
    if (revisions?.includes(revision.value)) throw Error('That revision already exists. Choose a new revision ID.');
    if (!name.value.trim() || !notes.value.trim()) throw Error('Enter a project name and description.');
    const dims = axes.map(input => input.valueAsNumber);
    if (!dims.every(n => Number.isFinite(n) && n > 0)) throw Error('All three dimensions must be greater than zero.');
    const req = requirements.value.split('\n').map(line => line.trim()).filter(Boolean);
    if (req.length > 100 || req.some(s => s.length > 10000)) throw Error('Use up to 100 requirements of 10,000 characters each.');
    const spec = {id:id.value, revision:revision.value, name:name.value.trim(), notes:notes.value.trim(),
      requirements:req.length ? req : ['No requirements specified.'], dimensions_mm:dims,
      tags:tagsFrom(tags.value), artifacts:files.map(f => f.name)};
    if (writable) {
      sending();
      return publish(spec, files, etag);
    } else {
      result.replaceChildren(publishInstructions(spec));
      result.scrollIntoView({block:'nearest'});
    }
  });
  function refresh() {
    result.replaceChildren();
    warning.textContent = '';
    submit.disabled = !files.length;
    layout.classList.toggle('has-files', !!files.length);
    zip.hidden = !!files.length;
    drop.classList.toggle('has-file', !!files.length);
    heading.textContent = files.length ? 'Add more files' : 'Drop project files here';
    draw(files, file => {
      if (drop.inert) return;
      files = files.filter(item => file !== item);
      refresh();
    });
  }
  function add(batch) {
    if (drop.inert || !batch.length) return;
    if (batch.some(f => /\.zip$/i.test(f.name))) {
      if (!project && !files.length && batch.length === 1) return importArchive(restore, batch[0]);
      warning.textContent = 'Import one PrintBench ZIP separately from individual files.';
      return;
    }
    try {
      files = fileBatch([...files, ...batch]);
      if (!name.value.trim()) {
        name.value = (batch.find(isModel) || batch[0]).name.replace(/\.[^.]+$/, '').replace(/[-_]+/g,' ');
        name.oninput();
      }
      refresh();
    } catch (e) { warning.textContent = e.message; }
  }
  picker.onchange = () => {
    add([...picker.files]);
    picker.value = '';
  };
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('dragging'); };
  drop.ondragleave = () => drop.classList.remove('dragging');
  drop.ondrop = e => {
    e.preventDefault();
    drop.classList.remove('dragging');
    add([...e.dataTransfer.files]);
  };
  refresh();
}
