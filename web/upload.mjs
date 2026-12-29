import {el, link, api, icon, projectURL, projectState, frameBody, validID, management, sameOrigin, refreshConflict} from './api.mjs';
import {compareRevisions} from './comparison.mjs';
import {loadMesh} from './preview.mjs';
import {page, saved, button, importArchive, publishInstructions} from './tools.mjs';
import {assemble, ASSEMBLY_TRIANGLES, MAX_UPLOAD_BYTES} from './geometry.mjs';
import {MAX_PREVIEW_BYTES, parseModel, STLViewer} from './viewer.mjs';

const MiB = 1024 ** 2;
const total = files => files.reduce((sum, f) => sum + f.size, 0);

function checkLimits(files) {
  if (!files.length || files.length > 100) throw Error('Choose 1–100 files.');
  if (total(files.filter(f => !f.inherited)) > MAX_UPLOAD_BYTES) throw Error('Choose up to 64 MiB of new files.');
  if (total(files) > 256 * MiB) throw Error('A revision can contain up to 256 MiB including reused files.');
}

export function fileBatch(files) {
  checkLimits(files);
  return normalizeFiles(files);
}

function normalizeFiles(files) {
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

const splitTags = value => value.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
export function tagsFrom(value) {
  const tags = splitTags(value);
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

// A null size reuses a verified file from the revision protected by If-Match.
export function uploadBody(spec, files) {
  if (files.length !== spec.artifacts.length || files.some((f,i) => f.name !== spec.artifacts[i]))
    throw Error('The selected files do not match the revision.');
  checkLimits(files);
  return frameBody(spec, files.map(f => f.inherited ? null : f.size), files.filter(f => !f.inherited));
}

async function currentProject(id) {
  if (!validID(id)) throw Error('Invalid project ID.');
  const state = await projectState(id);
  const {current} = state;
  const base = '/api/projects/' + id;
  const [project, history] = await Promise.all([api(base + '/revisions/' + current), api(base + '/history')]);
  if (project.id !== id || project.revision !== current || history.current !== current)
    throw Error('The project changed. Reload to start from its latest revision.');
  return {project, revisions:history.revisions, state};
}

async function publish(spec, files, state) {
  const headers = state ? {'If-Match':state.etag} : {'If-None-Match':'*'};
  const body = uploadBody(spec, files);
  const unknown = 'Could not confirm publication. Check the project history before retrying.';
  let result;
  try {
    result = await fetch(management(spec.id), {...sameOrigin, method:'PUT', headers, body});
  } catch { throw Error(unknown); }
  if (result.status === 412) throw Error(state
    ? await refreshConflict(state)
    : 'This project ID already exists. Choose another ID or add a revision to the existing project.');
  if ([404,409].includes(result.status) && files.some(f => f.inherited))
    throw Error('Could not publish this revision. Check the project history and verify that reused files are still available.');
  if (result.status === 409) throw Error('Publication conflict. Check the revision ID and project history.');
  if (result.status === 413) throw Error('Upload too large for this server. Reduce the file size.');
  if ([401,403,404,405].includes(result.status)) throw Error('Publishing is unavailable on this server.');
  if (result.status === 400) throw Error('The server rejected this revision. Check its fields and files.');
  if (result.status !== 201) throw Error(unknown);
  const manifest = await result.json().catch(() => null);
  if (manifest?.id !== spec.id || manifest.revision !== spec.revision ||
      !Array.isArray(manifest.artifacts) || manifest.artifacts.length !== files.length ||
      manifest.artifacts.some((a,i) => a?.name !== files[i].name || a.bytes !== files[i].size ||
        (files[i].inherited && a.sha256 !== files[i].sha256))) throw Error(unknown);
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
export const displaySize = n => n < 1024 ? n + ' B' : n < MiB ? Math.ceil(n/1024) + ' KiB' : (n/MiB).toFixed(2) + ' MiB';

const rounded = dims => dims.map(n => Number(n.toPrecision(7)));
const sizeText = dims => rounded(dims).join(' × ') + ' mm';
const usable = dims => dims?.every(n => Number.isFinite(n) && n > 0);

// Bounds need only six numbers per file, even when drawing all the triangles
// together would exceed the preview limits.
export function assemblyDimensions(parts) {
  return [0,1,2].map(axis => {
    const edge = (part, sign) => part.center[axis] + sign * part.dimensions[axis] / 2;
    return Math.max(...parts.map(part => edge(part, 1))) - Math.min(...parts.map(part => edge(part, -1)));
  });
}

function filePanel(panel, source, axes, hint, result, project, review) {
  const list = el('div', undefined, 'upload-list');
  const preview = el('div', undefined, 'archive-project');
  const title = el('h2');
  const assembly = button('Assembly (all parts)', 'boxes', () => show('assembly'));
  const combined = el('small', '', 'muted');
  const summary = el('div', undefined, 'upload-assembly');
  summary.append(assembly, combined);
  panel.append(title, list, summary, preview);

  const records = new Map();
  let parts = [], selected, pinned, viewer, previewRequest, active = 0;
  let dimensions, failure;
  const find = key => parts.find(part => part.file.name === key);
  const automatic = () => parts.length > 1 ? 'assembly' : parts[0]?.file.name || 'manual';
  const model = (file, options) => file.inherited
    ? loadMesh(project, file, options.signal, options.fullDetail, options.upload)
    : parseModel(file.name, file, options);

  function fill() {
    const key = source.value;
    const dims = key === 'current' ? project.dimensions_mm : key === 'assembly' ? dimensions : find(key)?.dimensions;
    if (key !== 'manual' || pinned !== 'manual') {
      const values = key === 'current' ? dims : usable(dims) ? rounded(dims) : [];
      axes.forEach((axis,i) => axis.value = values[i] ?? '');
    }
    if (key === 'current') hint.textContent = 'Using the declared size from ' + project.revision + '.';
    else if (key === 'manual') hint.textContent = 'Enter the overall size in millimetres.';
    else if (key === 'assembly' && failure) hint.textContent = failure + ' Choose a model or enter the size manually.';
    else if (find(key)?.error || (dims && !usable(dims))) hint.textContent = 'No usable size. Choose another source or enter dimensions manually.';
    else if (!dims) hint.textContent = 'Measuring models…';
    else if (parts.some(p => p.buildItems > 1 && (key === 'assembly' || p.file.name === key)))
      hint.textContent = 'Includes spacing between parts and print plates. Enter the finished size manually if it differs.';
    else if (key === 'assembly') hint.textContent = 'Uses all STL and 3MF files in their original positions. Check that the models share an origin.';
    else if (/\.3mf$/i.test(key)) hint.textContent = 'Measured from the 3MF build in millimetres.';
    else hint.textContent = 'Measured from one model. STL coordinates are assumed to be millimetres.';
    axes[0].setCustomValidity(key !== 'manual' && !usable(dims) ? hint.textContent : '');
    review();
  }

  function choose(key) {
    // The preview button lives outside the form's disabled fieldset.
    if (source.matches(':disabled')) return;
    pinned = source.value = key;
    result.replaceChildren();
    fill();
  }
  source.onchange = () => {
    choose(source.value);
    if (!['manual','current'].includes(source.value)) show(source.value);
  };
  for (const axis of axes) axis.oninput = () => choose('manual');

  function updateSizes() {
    dimensions = failure = null;
    if (parts.length > 1) {
      const bad = parts.find(part => part.error);
      if (bad) failure = 'Cannot measure ' + bad.file.name + '.';
      else if (parts.every(part => part.dimensions)) {
        dimensions = assemblyDimensions(parts);
        if (!dimensions.every(Number.isFinite)) failure = 'The assembly has no usable overall size.';
      }
      combined.textContent = failure || (dimensions ? sizeText(dimensions) : 'Measuring…');
    }
    fill();
  }

  async function show(key, measured) {
    selected = key;
    previewRequest?.abort();
    previewRequest = new AbortController();
    const {signal} = previewRequest;
    viewer?.destroy();
    viewer = null;
    preview.replaceChildren();
    for (const part of parts) part.button.setAttribute('aria-pressed', String(key === part.file.name));
    const all = key === 'assembly';
    assembly.setAttribute('aria-pressed', String(all));
    if (!key) {
      preview.append(el('p', 'Add an STL or 3MF for a 3D preview, or enter dimensions manually.', 'muted'));
      return;
    }
    const name = all ? 'Assembly (all parts)' : key;
    const targets = all ? parts : [find(key)];
    preview.append(el('p', 'Opening ' + name + '…', 'muted'));
    try {
      if (all && failure) throw Error(failure);
      if (targets.some(part => part.error)) throw Error(targets.find(part => part.error).error);
      if (targets.some(part => !part.dimensions)) return;
      // A dense part that collapsed during assembly measurement can still open alone in WebGL.
      const unavailable = targets.find(part => part.previewError && (all || part.file.size>MAX_PREVIEW_BYTES || measured));
      if (unavailable) throw Error(unavailable.previewError + ' Dimensions measured from the original model.');
      if (all && total(parts.map(p => p.file)) > MAX_PREVIEW_BYTES) throw Error('Assembly limit: 50 MiB.');
      if (all && parts.reduce((n,p) => n + p.count, 0) > ASSEMBLY_TRIANGLES) throw Error('Assembly limit: 50,000 triangles.');
      const meshes = [];
      for (const part of targets) {
        const cached=all || part.mesh?.detail ? part.mesh : null;
        meshes.push(measured || cached || await model(part.file, {signal,fullDetail:!all}));
        if (signal.aborted) return;
      }
      const mesh = all ? assemble(meshes,targets.map(p=>p.file.name)) : meshes[0];
      const canvas = el('canvas');
      canvas.tabIndex = 0;
      canvas.setAttribute('role','img');
      canvas.setAttribute('aria-label', name + '. Drag or use arrow keys to rotate. Home resets.');
      const pieces=el('div',undefined,'piece-controls');
      preview.replaceChildren(pieces,canvas, el('p', name + ' · ' + sizeText(mesh.dimensions), 'muted'));
      if (mesh.sourceTriangles && !mesh.detail) preview.append(el('p', 'Simplified preview. Dimensions use the full model.', 'muted'));
      if (usable(mesh.dimensions)) preview.append(button('Use these dimensions', null, () => choose(key)));
      viewer = new STLViewer([canvas], saved('viewer.v1'));
      viewer.setMesh(canvas, mesh, pieces);
    } catch (e) {
      if (signal.aborted) return;
      preview.replaceChildren(el('p', 'Cannot preview ' + name + '. ' + e.message, 'muted'));
    }
  }

  // Limit concurrent reads and keep at most one assembly's worth of meshes.
  // Removed files cannot update a new selection, even if names are reused.
  async function measure(part) {
    part.started = true;
    active++;
    let mesh;
    const fullDetail=selected===part.file.name;
    try {
      part.controller = new AbortController();
      mesh = await model(part.file, {upload:true, signal:part.controller.signal,fullDetail});
      if (records.get(part.file) !== part) return;
      part.dimensions = mesh.dimensions;
      part.center = mesh.center;
      part.previewError = mesh.previewError;
      part.buildItems = mesh.buildItems;
      part.count = mesh.triangles.length;
      const cached = parts.reduce((n,p) => n + (p.mesh?.triangles.length || 0), 0);
      if (cached + part.count <= ASSEMBLY_TRIANGLES)
        part.mesh = mesh.sourceTriangles ? {...mesh,detail:undefined,pieces:undefined} : mesh;
      part.label.textContent = sizeText(mesh.dimensions);
    } catch (e) {
      part.error = e.message || 'Unreadable model.';
      part.label.textContent = 'Unavailable';
    } finally {
      active--;
      pump();
    }
    if (records.get(part.file) !== part) return;
    updateSizes();
    if (selected === part.file.name) show(selected,fullDetail ? mesh : undefined);
    else if (selected === 'assembly' && (failure || dimensions)) show(selected);
  }

  function pump() {
    while (active < 2) {
      const next = parts.find(p => !p.started && p.file.name === selected) || parts.find(p => !p.started);
      if (!next) break;
      measure(next);
    }
  }

  return (files, remove, replace) => {
    const previous = parts;
    for (const [file,part] of records) if (!files.includes(file)) {
      part.controller?.abort();
      records.delete(file);
    }
    list.replaceChildren();
    parts = [];
    panel.hidden = !files.length;
    title.textContent = files.length + (files.length === 1 ? ' file' : ' files') + ' · ' + displaySize(total(files));
    for (const file of files) {
      const row = el('div');
      if (isModel(file)) {
        if (!records.has(file)) {
          const pick = button(file.name, 'box', () => show(file.name));
          records.set(file, {file, button:pick, label:el('small', 'Measuring…', 'muted')});
        }
        const part = records.get(file);
        parts.push(part);
        const details = el('div', undefined, 'upload-part');
        details.append(part.button, part.label);
        row.append(details);
      } else row.append(el('span', file.name));
      const discard = button('', 'x', () => remove(file));
      discard.setAttribute('aria-label', 'Remove ' + file.name);
      const actions = el('div', undefined, 'upload-actions');
      if (project) {
        const pick = button('Replace', null, () => replace(file));
        pick.setAttribute('aria-label', 'Replace ' + file.name);
        actions.append(pick);
      }
      actions.append(discard);
      row.append(el('small', displaySize(file.size), 'muted'), actions);
      list.append(row);
    }

    summary.hidden = parts.length < 2;
    source.replaceChildren();
    if (project) source.add(new Option('Current revision (' + project.revision + ')', 'current'));
    if (!summary.hidden) source.add(new Option('Assembly (all parts)', 'assembly'));
    for (const {file} of parts) source.add(new Option(file.name, file.name));
    source.add(new Option('Manual', 'manual'));
    if (pinned && !Array.from(source.options).some(o => o.value === pinned)) pinned = null;
    const unchanged = project && parts.every(p => p.file.inherited) && parts.length === project.artifacts.filter(isModel).length;
    source.value = pinned || (project && (!parts.length || unchanged) ? 'current' : automatic());
    updateSizes();
    // Changing a supporting file should leave the current canvas and camera intact.
    const changed = previous.length !== parts.length || parts.some((p,i) => p !== previous[i]);
    const newAssembly = previous.length < 2 && parts.length > 1 && source.value === 'assembly';
    const keep = selected === 'assembly' ? !summary.hidden : previous.includes(find(selected));
    if (!keep || newAssembly) {
      const next = ['manual','current'].includes(source.value) ? automatic() : source.value;
      show(next === 'manual' ? undefined : next);
    } else if (changed && selected === 'assembly') show(selected);
    pump();
  };
}

async function revisionFiles(files, batch, originals, target) {
  const next = files.slice();
  if (batch.length > 100 || total(batch) > 256 * MiB) throw Error('Choose up to 100 files and 256 MiB per revision.');
  for (const file of normalizeFiles(batch)) {
    const match = next.findIndex(f => f.name === file.name);
    if (target && match >= 0 && next[match] !== target) throw Error('Duplicate filename “' + file.name + '”.');
    const index = target ? next.indexOf(target) : match;
    const original = originals.get(file.name);
    let selected = file;
    if (original && file.size === original.size) {
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      if (hash === original.sha256) selected = original;
    }
    next[index < 0 ? next.length : index] = selected;
  }
  checkLimits(next);
  return next;
}

function revisionReview(section, project, draft, files, undo) {
  const {rows, artifacts} = compareRevisions(project, {...draft, artifacts:files,
    status:{mesh:'unknown', slicer:'unknown', physical:'unknown'}, status_evidence:{}});
  const list = el('ul');
  for (const {label, values:[before, after], changed} of artifacts) {
    const filename = (before || after).name;
    const item = el('li');
    item.append(el('b', label, changed ? '' : 'muted'), el('span', filename));
    if (before && changed) {
      const revert = button('Restore', null, () => undo(filename));
      revert.setAttribute('aria-label', 'Restore ' + filename);
      item.append(revert);
    }
    list.append(item);
  }
  section.replaceChildren(el('h2', 'Changes from ' + project.revision), list);
  for (const {label, values, kind, changed} of rows) {
    if (!changed) continue;
    const detail = el('details');
    const [from,to] = values.map(v => (kind === 'file' ? v?.name : kind === 'list' ? v.join('\n') : v) || '—');
    detail.append(el('summary', label), el('p', 'Before · ' + from, 'muted'), el('p', 'After · ' + to));
    section.append(detail);
  }
}

export async function importProject(params, writable) {
  const restore = writable ? restoreForm : null;
  if (params.has('zip')) return importArchive(restore);
  const append = params.get('append');
  if (append !== null && !writable) throw Error('Browser publishing is disabled for this library.');
  const {project, revisions, state} = append !== null ? await currentProject(append) : {};
  const area = page(project ? 'Add revision' : writable ? 'New project' : 'Prepare project',
    project ? project.name + ' · Reusing files from ' + project.revision + '. Add files with matching names to replace them. Earlier revisions stay intact.'
      : 'Choose your files, check the preview and fill in the project details.');
  document.title = area.querySelector('h1').textContent + ' · PrintBench';
  if (!writable) area.firstChild.append(el('p', 'Browser publishing is disabled. Files stay on this device. Prepare a spec for the CLI or an agent.', 'muted'));
  const drop = el('section', undefined, 'archive-drop upload-drop');
  const picker = el('input');
  Object.assign(picker, {type:'file', multiple:true, hidden:true});
  const choose = button('Choose files', 'folder-open', () => picker.click(), 'primary');
  const heading = el('h2', 'Drop project files here');
  drop.append(icon('folder-input',32), heading,
    el('p', 'STL, 3MF, STEP and supporting files · Up to 100 files, 64 MiB of uploads', 'muted'), choose, picker);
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
  const source = el('select');
  source.setAttribute('aria-label','Dimension source');
  const sourceLabel = el('label', 'Dimension source');
  sourceLabel.append(source);
  const hint = el('small', '', 'muted');
  hint.setAttribute('role','status');
  fields.append(el('strong', 'Overall dimensions'), sourceLabel, bounds);
  const axes = ['X','Y','Z'].map(axis => field(bounds, axis + ' (mm)', '', {type:'number', step:'any', min:0}));
  fields.append(hint);
  const requirements = field(fields, 'Requirements', project?.requirements.join('\n'), {
    required:false, multiline:true, rows:2, placeholder:'Optional · one requirement per line'});
  const initialRequirements = requirements.value;
  const changes = el('section', undefined, 'upload-changes');
  if (project) form.append(changes);
  form.append(el('p', project ? 'Only new or modified files upload (64 MiB maximum). Checks start as unknown.' :
    writable ? 'Files stay local until you publish. Checks start as unknown.' : 'No files will be uploaded.', 'muted'));

  const originals = new Map(project?.artifacts.map((a,position) => [a.name, {...a, size:a.bytes, inherited:true, position}]));
  let files = [...originals.values()], customID = !!project;
  function draft() {
    const req = project && requirements.value === initialRequirements ? project.requirements :
      requirements.value.split('\n').map(line => line.trim()).filter(Boolean);
    const spec = {id:id.value, revision:revision.value, name:name.value.trim(), notes:notes.value.trim(),
      requirements:req.length ? req : ['No requirements specified.'], dimensions_mm:axes.map(input => input.valueAsNumber),
      tags:splitTags(tags.value), artifacts:files.map(f => f.name)};
    if (project?.thumbnail && spec.artifacts.includes(project.thumbnail)) spec.thumbnail = project.thumbnail;
    return spec;
  }
  function review() {
    if (!project) return;
    revisionReview(changes, project, draft(), files, filename => {
      if (drop.inert) return;
      const original = originals.get(filename);
      const next = files.slice();
      const index = next.findIndex(f => f.name === filename);
      if (index < 0) next.splice(original.position,0,original);
      else next[index] = original;
      try { checkLimits(next); }
      catch (e) { warning.textContent = e.message; return; }
      files = next;
      refresh();
    });
  }
  const draw = filePanel(panel, source, axes, hint, result, project, review);
  id.oninput = () => { customID = !!id.value; };
  name.oninput = () => {
    if (!customID) id.value = name.value.toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,64).replace(/^-|-$/g,'');
  };
  form.oninput = () => { result.replaceChildren(); review(); };
  const action = project ? 'Publish revision' : 'Publish project';
  const submit = publication(form, writable ? action : 'Prepare spec', drop, async sending => {
    if (!validID(id.value) || !validID(revision.value)) throw Error('Enter valid project and revision IDs.');
    if (revisions?.includes(revision.value)) throw Error('That revision already exists. Choose a new revision ID.');
    if (!name.value.trim() || !notes.value.trim()) throw Error('Enter a project name and description.');
    const spec = draft();
    const {dimensions_mm:dims, requirements:req} = spec;
    if (!dims.every(n => Number.isFinite(n) && n > 0)) throw Error('All three dimensions must be greater than zero.');
    if (req.length > 100 || req.some(s => s.length > 10000)) throw Error('Use up to 100 requirements of 10,000 characters each.');
    spec.tags = tagsFrom(tags.value);
    if (writable) {
      sending();
      return publish(spec, files, state);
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
    }, file => {
      const input = el('input');
      input.type = 'file';
      input.onchange = () => add([...input.files], file);
      input.click();
    });
  }
  async function add(batch, target) {
    if (drop.inert || !batch.length) return;
    if (batch.some(f => /\.zip$/i.test(f.name))) {
      if (!project && !files.length && batch.length === 1) return importArchive(restore, batch[0]);
      warning.textContent = 'Import one PrintBench ZIP separately from individual files.';
      return;
    }
    try {
      if (project) {
        drop.inert = panel.inert = submit.disabled = true;
        files = await revisionFiles(files, batch, originals, target);
      } else files = fileBatch([...files, ...batch]);
      if (!name.value.trim()) {
        name.value = (batch.find(isModel) || batch[0]).name.replace(/\.[^.]+$/, '').replace(/[-_]+/g,' ');
        name.oninput();
      }
      refresh();
    } catch (e) { warning.textContent = e.message; }
    finally {
      drop.inert = panel.inert = false;
      submit.disabled = !files.length;
    }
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
