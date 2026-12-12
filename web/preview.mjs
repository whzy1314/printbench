import {assemble, ASSEMBLY_TRIANGLES, BOUNDS_TOLERANCE, checkMesh, compareBounds, printerFit, surfaceArea} from './geometry.mjs';
import {MAX_PREVIEW_BYTES, parseSTL, STLViewer, VIEWS} from './viewer.mjs';

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function partLists(projects) {
  const lists = projects.map(p => p.artifacts.filter(a => /\.stl$/i.test(a.name)));
  const shared = lists[0].find(a => lists.every(parts => parts.some(b => b.name === a.name)));
  return lists.map(parts => ({parts, initial: shared ? parts.findIndex(a => a.name === shared.name) : 0}));
}

export async function loadMesh(project, part, signal) {
  if (part.bytes > MAX_PREVIEW_BYTES) throw Error('Preview limit: 20 MiB');
  if (!globalThis.crypto?.subtle) throw Error('Open over HTTPS or localhost to verify STL files');
  const path = [project.id, 'revisions', project.revision, 'files', part.name].map(encodeURIComponent).join('/');
  const response = await fetch('/api/projects/' + path, {signal});
  if (!response.ok) throw Error('STL integrity or download failure');
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength !== part.bytes) throw Error('STL size mismatch');
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  signal.throwIfAborted();
  const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  if (hash !== part.sha256) throw Error('STL hash mismatch');
  return parseSTL(buffer);
}

export async function loadAssembly(project, parts, signal) {
  if (parts.reduce((total,part)=>total+part.bytes,0)>MAX_PREVIEW_BYTES) throw Error('Assembly limit: 20 MiB');
  const meshes=[];
  let count=0;
  for (const part of parts) {
    signal.throwIfAborted();
    try {
      const mesh=await loadMesh(project,part,signal);
      count+=mesh.triangles.length;
      if (count>ASSEMBLY_TRIANGLES) throw Error('Assembly limit: 50,000 triangles');
      meshes.push(mesh);
    } catch (error) {
      signal.throwIfAborted();
      throw Error(part.name+': '+error.message);
    }
  }
  return assemble(meshes);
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
  row.append(element('span','Surface area · '+areaText),check);
  geometry.append(row,bounds,element('p','Declared · '+sizeText(project.dimensions_mm)+' mm'+tolerance,'muted'),result);
  if (assembly) geometry.append(element('p','All STL files in their original coordinates. Check that they share an origin.','muted'));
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
  details.append(element('summary','Printer fit'),element('p',
    'Enter your usable build volume in mm. Compares axis-aligned bounds only, before supports or margins.','muted'),fields,results);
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
        'Fits after rotation · Align STL '+order.map(axis=>'XYZ'[axis]).join('/')+' with printer X/Y/Z';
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

function bindPart(panel, viewer, events, updateFit) {
  const {project, parts, canvas, status, select, geometry} = panel;
  let request;
  async function load() {
    request?.abort();
    request = new AbortController();
    const {signal} = request;
    const assembly = select.value==='assembly';
    const part = parts[select.selectedIndex];
    const label = assembly ? 'assembly' : part.name;
    viewer.setMesh(canvas, null);
    geometry.replaceChildren();
    panel.dimensions=null;
    updateFit();
    status.textContent = 'Loading ' + label + '…';
    try {
      const mesh = assembly ? await loadAssembly(project,parts,signal) : await loadMesh(project,part,signal);
      if (signal.aborted) return;
      canvas.setAttribute('aria-label', project.revision+' · '+label+'. Use arrow keys to rotate or Home to reset.');
      viewer.setMesh(canvas, mesh);
      status.textContent = sizeText(mesh.dimensions)+' mm · '+mesh.triangles.length.toLocaleString()+' triangles · SHA-256 verified';
      describeMesh(panel,mesh,assembly,signal);
      panel.dimensions=mesh.dimensions;
      updateFit();
    } catch (error) {
      if (!signal.aborted) status.textContent = 'Preview unavailable: ' + error.message;
    }
  }
  select.addEventListener('change', load, {signal: events});
  events.addEventListener('abort', () => request?.abort(), {once: true});
  load();
}

function controls(container, viewer, signal) {
  const bar = element('div', undefined, 'viewer-controls');
  function button(label, action) {
    const node = element('button', label);
    node.type = 'button';
    node.addEventListener('click', action, {signal});
    bar.append(node);
    return node;
  }
  for (const name of Object.keys(VIEWS)) button(name, () => viewer.view(name));
  const wire = button('Wireframe', () => {
    viewer.wireframe = !viewer.wireframe;
    wire.setAttribute('aria-pressed', String(viewer.wireframe));
    viewer.schedule();
  });
  wire.setAttribute('aria-pressed', 'false');
  button('Rotate left', () => viewer.rotate(-0.4));
  button('Rotate right', () => viewer.rotate(0.4));
  button('Tilt', () => viewer.rotate(0, 0.3));
  button('Zoom in', () => viewer.zoomBy(1.2));
  button('Zoom out', () => viewer.zoomBy(1 / 1.2));
  button('Reset view', () => viewer.reset());
  if (document.fullscreenEnabled) {
    const full = button('Fullscreen', async () => {
      try {
        if (document.fullscreenElement === container) await document.exitFullscreen();
        else await container.requestFullscreen();
      } catch {
        full.textContent = 'Fullscreen unavailable';
        full.disabled = true;
      }
    });
    container.addEventListener('fullscreenchange', () => {
      full.textContent = document.fullscreenElement === container ? 'Exit fullscreen' : 'Fullscreen';
    }, {signal});
  }
  container.append(bar);
}

export function renderPreview(container, projects) {
  const events = new AbortController();
  const comparing = projects.length === 2;
  container.classList.add('mesh-preview');
  const panes = element('div', undefined, 'mesh-panes');
  container.replaceChildren(element('div', comparing ? 'STL PREVIEW · LINKED VIEWS' : 'STL PREVIEW', 'eyebrow'), panes);
  const panels = partLists(projects).map(({parts, initial}, index) => {
    const project = projects[index];
    const pane = element('div', undefined, 'mesh-pane');
    panes.append(pane);
    const label = element('label', comparing ? project.revision : 'Part');
    const select = element('select');
    if (parts.length) {
      select.setAttribute('aria-label', 'Part for ' + project.revision);
      for (const part of parts) select.append(element('option', part.name));
      if (parts.length>1) {
        const all=element('option','Assembly (all parts)');
        all.value='assembly';
        select.append(all);
      }
      select.selectedIndex = initial;
      select.disabled = parts.length === 1;
      label.append(select);
    }
    const canvas = element('canvas');
    canvas.hidden = true;
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    const status = element('p', 'No STL supplied for this revision.', 'muted');
    status.setAttribute('role', 'status');
    if (parts.length || comparing) pane.append(label);
    const geometry=element('div',undefined,'mesh-geometry');
    pane.append(canvas, status, geometry);
    return {project, parts, canvas, status, select, geometry};
  });
  const active = panels.filter(p => p.parts.length);
  if (!active.length) return () => events.abort();
  const viewer = new STLViewer(active.map(p => p.canvas));
  controls(container, viewer, events.signal);
  const hint = comparing ? 'When both parts are loaded, they share a scale and are centered separately. ' : '';
  container.append(element('p', hint + 'Drag or use arrow keys to rotate · Home resets. Coordinates assume mm. Preview only.', 'viewer-help'));
  const updateFit=printerControls(container,active,events.signal);
  for (const panel of active) bindPart(panel, viewer, events.signal, updateFit);
  return () => {
    events.abort();
    viewer.destroy();
  };
}
