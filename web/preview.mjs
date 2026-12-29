import {assemble, ASSEMBLY_TRIANGLES, BOUNDS_TOLERANCE, checkMesh, checkModelSize, compareBounds, printerFit, surfaceArea} from './geometry.mjs';
import {COLORS, MATERIALS, MAX_PREVIEW_BYTES, parseModel, STLViewer, VIEWS, VIEWER_KEY} from './viewer.mjs';
import {annotations} from './annotations.mjs';
import {el as element, icon, link} from './api.mjs';

export function partLists(projects) {
  const lists = projects.map(p => p.artifacts.filter(a => /\.(stl|3mf)$/i.test(a.name)));
  const match = key => lists[0].find(a => lists.every(parts => parts.some(b => key(b) === key(a))));
  const exact = match(a => a.name);
  const key = exact ? a => a.name : a => a.name.toLowerCase();
  const shared = exact || match(key);
  return lists.map(parts => ({parts, initial: shared ? parts.findIndex(a => key(a) === key(shared)) : 0}));
}

export async function loadMesh(project, part, signal, fullDetail, upload = false) {
  const format = /\.3mf$/i.test(part.name) ? '3MF' : 'STL';
  checkModelSize(part.bytes,upload);
  if (!globalThis.crypto?.subtle) throw Error('Open over HTTPS or localhost to verify models');
  const path = [project.id, 'revisions', project.revision, 'files', part.name].map(encodeURIComponent).join('/');
  const response = await fetch('/api/projects/' + path, {signal});
  if (!response.ok) throw Error(format + ' integrity or download failure');
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength !== part.bytes) throw Error(format + ' size mismatch');
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  signal.throwIfAborted();
  const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  if (hash !== part.sha256) throw Error(format + ' hash mismatch');
  return parseModel(part.name, buffer, {signal,fullDetail,upload});
}

export async function loadAssembly(project, parts, signal) {
  if (parts.reduce((total,part)=>total+part.bytes,0)>MAX_PREVIEW_BYTES) throw Error('Assembly limit: 50 MiB');
  const meshes=[];
  let count=0;
  for (const part of parts) {
    signal.throwIfAborted();
    try {
      const mesh=await loadMesh(project,part,signal,false);
      count+=mesh.triangles.length;
      if (count>ASSEMBLY_TRIANGLES) throw Error('Assembly limit: 50,000 triangles');
      meshes.push(mesh);
    } catch (error) {
      signal.throwIfAborted();
      throw Error(part.name+': '+error.message);
    }
  }
  return assemble(meshes,parts.map(p=>p.name));
}

const metric = n => Number(n.toPrecision(6)).toLocaleString('en-US',{maximumSignificantDigits:6});
const sizeText = dimensions => dimensions.map(n=>Number(n.toPrecision(6))).join(' × ');

function describeMesh(panel, mesh, assembly, signal) {
  const {project,parts,geometry}=panel;
  const area=surfaceArea(mesh);
  const axes=compareBounds(mesh.dimensions,project.dimensions_mm,parts.length>1 && !assembly);
  const description={
    match:'Matches the declared dimensions.',
    rotated:'Matches the declared dimensions with axes reordered.',
    mismatch:'Bounds differ from the declared dimensions. Check units and orientation.',
    part:'The declared dimensions describe the project and may differ from this part.',
  }[axes];
  const tolerance=axes==='part' ? '' : ' · ±'+BOUNDS_TOLERANCE+' mm';
  const bounds=element('p',description,'mesh-dimensions');
  if (axes==='mismatch') bounds.classList.add('mesh-warning');
  const areaText=area===null ? 'Unavailable' : metric(area)+' mm²';
  const check=element('button','Check mesh');
  check.type='button';
  check.setAttribute('aria-label','Check mesh for '+project.revision);
  const result=element('p',undefined,'mesh-topology');
  result.setAttribute('aria-live','polite');
  check.addEventListener('click',()=>{
    const {message,volume}=checkMesh(mesh);
    result.textContent=message+' '+(volume===null ? 'Volume unavailable.' :
      'Estimated volume · '+metric(volume)+' mm³. Assumes no self-intersections.');
    result.classList.toggle('mesh-warning',volume===null);
    check.hidden=true;
  }, {signal});
  const row=element('div',undefined,'mesh-measures');
  if (panel.comparing) geometry.append(element('strong',project.revision));
  if (mesh.sourceTriangles)
    row.append(element('span','Dimensions use the full model. Surface area and mesh checks are limited to 50,000 source triangles.'));
  else row.append(element('span','Surface area · '+areaText),check);
  geometry.append(row,bounds,element('p','Declared · '+sizeText(project.dimensions_mm)+' mm'+tolerance,'muted'),result);
  if (assembly) geometry.append(element('p','All models in their original coordinates. Check that they share an origin.','muted'));
}

function printerControls(container, panels, signal) {
  const key='printbench.build-mm';
  const details=element('details',undefined,'printer-fit');
  const fields=element('div',undefined,'build-fields');
  let saved;
  try { saved=JSON.parse(localStorage.getItem(key)); } catch { /* Storage may be disabled. */ }
  const inputs=['X','Y','Z'].map((axis,i)=>{
    const label=element('label',axis);
    const input=element('input');
    input.type='number';
    input.min='0';
    input.step='any';
    input.inputMode='decimal';
    input.setAttribute('aria-label','Build '+axis+' (mm)');
    if (Array.isArray(saved) && Number.isFinite(saved[i]) && saved[i]>0) input.value=saved[i];
    label.append(input);
    fields.append(label);
    return input;
  });
  const clear=element('button','Clear');
  clear.type='button';
  fields.append(clear);
  const results=element('div');
  results.setAttribute('aria-live','polite');
  const summary=element('summary','Printer fit');
  summary.prepend(icon('printer',16));
  const hint=element('p','Enter your usable build volume in mm. Checks axis-aligned bounds before supports or margins. ','muted');
  hint.append(link('Manage printers','/?view=printers'));
  details.append(summary,hint,fields,results);
  container.append(details);
  function update() {
    const build=inputs.map(input=>input.valueAsNumber);
    const valid=build.every(n=>Number.isFinite(n) && n>0);
    results.replaceChildren();
    if (!valid) {
      if (inputs.some(input=>input.value || input.validity.badInput)) {
        results.append(element('p','Enter three positive printer dimensions in mm.','mesh-warning'));
      }
      return;
    }
    for (const {project,dimensions,select} of panels) {
      if (!dimensions) continue;
      const order=printerFit(dimensions,build);
      const text=!order ? 'No axis-aligned fit' : order.every((axis,i)=>axis===i) ? 'Fits as supplied' :
        'Fits after rotation · Align model '+order.map(axis=>'XYZ'[axis]).join('/')+' with printer X/Y/Z';
      const result=element('p',project.revision+' · '+select.value+' · '+text,'printer-fit-result');
      if (!order) result.classList.add('mesh-warning');
      results.append(result);
    }
  }
  fields.addEventListener('input',()=>{
    const values=inputs.map(input=>input.valueAsNumber);
    try {
      if (values.every(n=>Number.isFinite(n) && n>0)) localStorage.setItem(key,JSON.stringify(values));
      else localStorage.removeItem(key);
    } catch { /* Continue with the current inputs. */ }
    update();
  },{signal});
  clear.addEventListener('click',()=>{
    for (const input of inputs) input.value='';
    try { localStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
    update();
  },{signal});
  return update;
}

function bindPart(panel, viewer, events, update) {
  const {project, parts, canvas, status, select, geometry} = panel;
  let request;
  async function load() {
    request?.abort();
    request = new AbortController();
    const {signal} = request;
    const assembly = select.value==='assembly';
    const part = parts[select.selectedIndex];
    const label = assembly ? 'assembly' : part.name;
    viewer.setMesh(canvas, null, panel.pieceHost);
    if (!panel.comparing && !assembly) viewer.annotations=annotations(panel,viewer,part.name,signal);
    geometry.replaceChildren();
    panel.dimensions=null;
    panel.loadFailed=false;
    update();
    status.textContent = 'Loading ' + label + '…';
    try {
      const mesh = assembly ? await loadAssembly(project,parts,signal) : await loadMesh(project,part,signal);
      if (signal.aborted) return;
      canvas.setAttribute('aria-label', project.revision+' · '+label+'. Use arrow keys to rotate or Home to reset.');
      viewer.setMesh(canvas, mesh, panel.pieceHost);
      const count = (mesh.sourceTriangles ?? mesh.triangles.length).toLocaleString();
      const detail = mesh.sourceTriangles && !mesh.detail ? 'Simplified preview · '+count+' source' : count;
      status.textContent = sizeText(mesh.dimensions)+' mm · '+detail+' triangles · SHA-256 verified';
      describeMesh(panel,mesh,assembly,signal);
      panel.dimensions=mesh.dimensions;
      update();
    } catch (error) {
      if (signal.aborted) return;
      panel.loadFailed=true;
      status.textContent = 'Preview unavailable: ' + error.message;
    }
  }
  select.addEventListener('change', load, {signal: events});
  events.addEventListener('abort', () => request?.abort(), {once: true});
  load();
}

function action(label, glyph, run, text = '') {
  const button = element('button', text, 'viewer-button');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  if (glyph) button.prepend(icon(glyph,17));
  if (run) button.addEventListener('click', run);
  return button;
}

function popover(host, trigger, body, signal) {
  function show(open) {
    body.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
  }
  body.tabIndex = -1; // Keep clicks on headings and padding within the popover.
  show(false);
  trigger.addEventListener('click', () => show(body.hidden));
  host.append(trigger,body);
  document.addEventListener('pointerdown', e => {
    if (!host.contains(e.target)) show(false);
  }, {signal});
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !body.hidden) {
      e.preventDefault();
      show(false);
      trigger.focus();
    }
  }, {signal});
  // A click on non-focusable content inside the menu can blur the trigger.
  document.addEventListener('focusin', e => {
    if (!host.contains(e.target)) show(false);
  }, {signal});
  return () => {
    show(false);
    trigger.focus();
  };
}

function controls(container, stage, viewer, signal, update) {
  const {preferences} = viewer;
  function apply(key,value) {
    preferences[key] = value;
    try { localStorage.setItem(VIEWER_KEY, JSON.stringify(preferences)); } catch { /* Session only. */ }
    viewer.schedule();
    update();
  }
  const cube = element('div',undefined,'view-cube');
  for (const name of Object.keys(VIEWS)) {
    const face = action(name, name==='Isometric' ? 'box' : null, () => viewer.view(name), name==='Isometric' ? '' : name);
    face.classList.add('face-'+name);
    cube.append(face);
  }
  viewer.onView = name => {
    for (const face of cube.children) face.setAttribute('aria-pressed', String(face.title===name));
  };
  const bar = element('div',undefined,'viewer-controls');
  bar.setAttribute('role','group');
  bar.setAttribute('aria-label','View controls');
  bar.append(action('Zoom out','minus', () => viewer.zoomBy(1/1.2)),
    action('Zoom in','plus', () => viewer.zoomBy(1.2)),
    action('Reset view','rotate-ccw', () => viewer.reset()));
  for (const [key,title,glyph] of [['grid','Grid','grid-3x3'],['wireframe','Wireframe','boxes']]) {
    const toggle = action(title,glyph, () => {
      apply(key,!preferences[key]);
      toggle.setAttribute('aria-pressed', String(preferences[key]));
    });
    toggle.setAttribute('aria-pressed', String(preferences[key]));
    bar.append(toggle);
  }
  const appearance = element('div',undefined,'viewer-appearance');
  const options = element('div',undefined,'viewer-options');
  const swatches = element('div',undefined,'viewer-swatches');
  for (const [name,rgb] of Object.entries(COLORS)) {
    const button = action(name,'check', () => {
      apply('color',name);
      for (const item of swatches.children) item.setAttribute('aria-pressed', String(item===button));
    });
    button.style.backgroundColor = 'rgb('+rgb+')';
    button.setAttribute('aria-pressed', String(preferences.color===name));
    swatches.append(button);
  }
  const label = element('label','Material');
  const select = element('select');
  select.setAttribute('aria-label','Material');
  for (const material of MATERIALS) select.append(element('option',material));
  select.value = preferences.material;
  select.addEventListener('change', () => apply('material',select.value));
  label.append(select);
  options.append(element('strong','Model color'),swatches,label);
  popover(appearance,action('Appearance','palette'),options,signal);
  bar.append(appearance);
  if (document.fullscreenEnabled) {
    const full = action('Fullscreen','maximize',async () => {
      try {
        if (document.fullscreenElement === container) await document.exitFullscreen();
        else await container.requestFullscreen();
      } catch {
        full.title = 'Fullscreen unavailable';
        full.disabled = true;
      }
    });
    container.addEventListener('fullscreenchange', () => {
      const active = document.fullscreenElement === container;
      full.title = active ? 'Exit fullscreen' : 'Fullscreen';
      full.setAttribute('aria-label',full.title);
      full.replaceChildren(icon(active ? 'minimize' : 'maximize',17));
      viewer.schedule();
    }, {signal});
    bar.append(full);
  }
  stage.append(cube,bar);
}

function partsBar(panels, signal) {
  const header = element('div',undefined,'mesh-parts');
  const host = element('div',undefined,'parts-menu');
  const choices = element('div',undefined,'parts-list');
  const trigger = action('Parts','layers');
  const close = popover(host,trigger,choices,signal);
  header.append(host);
  for (const panel of panels) {
    const {project,parts,initial,select,comparing} = panel;
    if (!parts.length) continue;
    const label = element('label',comparing ? project.revision : undefined);
    header.append(label);
    select.setAttribute('aria-label', 'Part for ' + project.revision);
    if (comparing) choices.append(element('strong',project.revision));
    for (const part of parts) select.append(element('option',part.name));
    if (parts.length>1) {
      const all = element('option','Assembly (all parts)');
      all.value = 'assembly';
      select.append(all);
    }
    select.selectedIndex = initial;
    select.disabled = parts.length===1;
    label.append(select);
    const list = element('div');
    for (const option of select.options) {
      const index = option.index;
      const pick = action(option.text,'box',()=>{
        if (select.selectedIndex !== index || panel.loadFailed) {
          select.selectedIndex = index;
          select.dispatchEvent(new Event('change'));
        }
        close();
      },option.text);
      if (parts[index]) pick.append(element('small',metric(Math.ceil(parts[index].bytes/1024))+' KiB'));
      list.append(pick);
    }
    function mark() {
      Array.from(list.children).forEach((item,i) => item.setAttribute('aria-pressed', String(select.selectedIndex===i)));
    }
    mark();
    select.addEventListener('change',mark);
    choices.append(list);
  }
  return header;
}

function comparisonControls(stage, panels, viewer, header) {
  const switcher = element('div',undefined,'mesh-modes');
  const delta = element('div',undefined,'mesh-delta');
  const divider = element('div',undefined,'wipe-divider');
  const slider = element('input');
  slider.type = 'range';
  slider.min = 0;
  slider.max = 100;
  slider.value = 50;
  slider.setAttribute('aria-label','Comparison split');
  slider.addEventListener('input',()=>stage.style.setProperty('--split',slider.value+'%'));
  stage.append(divider,slider);
  header.append(switcher);
  const update = () => {
    const [a,b] = panels;
    const ready = Boolean(a.dimensions && b.dimensions);
    if (!ready) viewer.mode = 'split';
    stage.dataset.mode = viewer.mode;
    divider.hidden = slider.hidden = viewer.mode!=='wipe';
    for (const button of switcher.children) {
      button.disabled = !ready && button.title!=='Split';
      button.setAttribute('aria-pressed', String(button.title.toLowerCase()===viewer.mode));
    }
    delta.replaceChildren();
    delta.hidden = !ready;
    const {color} = viewer.preferences;
    const other = color==='Amber' ? 'Sky' : 'Amber';
    for (const [index,panel] of panels.entries()) {
      const dot = panel.caption.querySelector('.revision-dot');
      dot.hidden = viewer.mode!=='overlay';
      dot.style.backgroundColor = 'rgb('+COLORS[index ? other : color]+')';
    }
    if (!ready) return;
    delta.append(element('span','Model change · mm'));
    b.dimensions.forEach((size,i) => {
      const change = size - a.dimensions[i];
      const tag = element('strong','XYZ'[i]+' '+(change>0 ? '+' : '')+metric(change));
      if (change) tag.classList.add('axis-change');
      delta.append(tag);
    });
  };
  for (const [name,glyph] of [['Split','columns-2'],['Wipe','square-split-horizontal'],['Overlay','blend']]) {
    switcher.append(action(name,glyph, () => {
      viewer.mode = name.toLowerCase();
      update();
      viewer.schedule();
    },name));
  }
  return {delta,update};
}

export function renderPreview(container, projects, publishing = false) {
  const events = new AbortController();
  const {signal} = events;
  const comparing = projects.length===2;
  container.classList.add('mesh-preview');
  const stage = element('div',undefined,'mesh-stage');
  const captions = element('div',undefined,'mesh-captions');
  const analysis = element('details',undefined,'mesh-analysis');
  const summary = element('summary','Geometry analysis');
  summary.prepend(icon('scan-line',16));
  analysis.append(summary);
  const panels = partLists(projects).map(({parts,initial},index) => {
    const project = projects[index];
    const select = element('select');
    const pane = element('div',undefined,'model-window');
    const canvas = element('canvas');
    canvas.hidden = true;
    canvas.tabIndex = 0;
    canvas.setAttribute('role','img');
    pane.append(canvas,icon('box',42));
    stage.append(pane);
    const status = element('p','No STL or 3MF supplied for this revision.');
    status.setAttribute('role','status');
    const caption = element('div',undefined,'mesh-pane');
    if (comparing) {
      const dot = element('span',undefined,'revision-dot');
      dot.hidden = true;
      caption.append(dot,element('strong',project.revision));
    }
    caption.append(status);
    captions.append(caption);
    const geometry = element('div',undefined,'mesh-geometry');
    analysis.append(geometry);
    return {project,parts,initial,select,canvas,status,geometry,caption,comparing};
  });
  const active = panels.filter(p => p.parts.length);
  if (!active.length) {
    stage.classList.add('no-model');
    container.replaceChildren(stage,captions);
    return () => events.abort();
  }
  let saved;
  try { saved = JSON.parse(localStorage.getItem(VIEWER_KEY)); } catch { /* Safe defaults. */ }
  const viewer = new STLViewer(active.map(p => p.canvas),saved,56);
  const header = partsBar(panels,signal);
  container.replaceChildren(header,stage,captions);
  const comparison = comparing ? comparisonControls(stage,panels,viewer,header) : null;
  if (comparison) container.append(comparison.delta);
  const hint = comparing ? 'When both models load, they share a scale and are centered separately. ' : '';
  container.append(element('p', hint + 'Drag or use arrow keys to rotate · Home to reset · STL units assumed mm.', 'viewer-help'));
  if (!comparing) {
    const pieceHost=element('div',undefined,'piece-controls');
    const notes=element('section',undefined,'mesh-annotations');
    const pins=element('div',undefined,'pin-layer');
    stage.before(pieceHost);
    stage.prepend(pins);
    container.append(notes);
    Object.assign(panels[0],{pieceHost,notes,pins,header,publishing});
  }
  container.append(analysis);
  const fit = printerControls(container,active,signal);
  function update() {
    fit();
    comparison?.update();
    analysis.hidden = !active.some(panel => panel.dimensions);
  }
  controls(container,stage,viewer,signal,update);
  for (const panel of active) bindPart(panel,viewer,signal,update);
  return () => {
    events.abort();
    viewer.destroy();
  };
}
