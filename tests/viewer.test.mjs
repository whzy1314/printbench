import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {parseModel, parseSTL, projectTriangles, paintTriangles, gridStep, VIEWS, MAX_PREVIEW_BYTES, STLViewer, viewerPreferences} from '../web/viewer.mjs';
import {loadMesh, partLists} from '../web/preview.mjs';

function binary() {
  const buffer = new ArrayBuffer(134);
  const view = new DataView(buffer);
  view.setUint32(80,1,true);
  [0,0,0,30,0,0,0,20,3].forEach((v,i)=>view.setFloat32(96+i*4,v,true));
  return buffer;
}

test('binary STL uses actual vertices and computes bounds',()=>{
  const mesh = parseSTL(binary());
  assert.equal(mesh.triangles.length,1);
  assert.deepEqual(mesh.dimensions,[30,20,3]);
  assert.deepEqual(mesh.triangles[0][1],[30,0,0]);
});
test('ASCII STL renders and rotation changes projected geometry',()=>{
  const text = 'solid tile\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 30 0 0\nvertex 0 20 3\nendloop\nendfacet\nendsolid tile';
  const mesh = parseSTL(new TextEncoder().encode(text).buffer);
  const first = projectTriangles(mesh,0.3,0.5,1,600,400);
  const rotated = projectTriangles(mesh,1.2,0.8,1,600,400);
  assert.notDeepEqual(first,rotated);
  assert.equal(first.length,1);
  assert.ok(first.flatMap(t=>t.points.flat()).every(Number.isFinite));
});
test('hidden back faces cannot paint over a visible triangle',()=>{
  const visible=[[0,0,0],[30,0,0],[0,20,3]];
  const mesh={triangles:[visible,[...visible].reverse()],dimensions:[30,20,3],center:[15,10,1.5]};
  assert.equal(projectTriangles(mesh,0.3,0.5,1,600,400).length,1);
});

test('malformed, empty, nonfinite, oversized and truncated STL reject',()=>{
  for (const buffer of [new ArrayBuffer(0),binary().slice(0,130),new TextEncoder().encode('not STL').buffer]) {
    assert.throws(()=>parseSTL(buffer));
  }
  const nan = binary(); new DataView(nan).setFloat32(96,NaN,true);
  assert.throws(()=>parseSTL(nan));
  const large = binary(); new DataView(large).setUint32(80,1000000,true);
  assert.throws(()=>parseSTL(large));
});

test('STL selectors preserve order, ignore non-STLs and initially pair the same part', () => {
  const project = (...names) => ({artifacts: names.map(name => ({name}))});
  const a = project('drawing.svg', 'left.STL', 'notes.stl.txt', 'base.stl');
  const b = project('right.stl', 'lid.stl', 'base.stl');
  const [first, second] = partLists([a,b]);
  assert.deepEqual(first.parts.map(p => p.name), ['left.STL', 'base.stl']);
  assert.equal(first.initial, 1);
  assert.equal(second.initial, 2);
  assert.equal(partLists([a])[0].initial, 0);
  assert.deepEqual(partLists([a, project('renamed.stl')]).map(l => l.initial), [0,0]);
  assert.deepEqual(partLists([project('abc.pdf'), a])[0].parts, []);
  assert.deepEqual(partLists([a, project('right.stl','left.stl')]).map(l => l.initial), [0,1]);
  // Prefer an exact filename match even if a case-insensitive match comes first.
  assert.deepEqual(partLists([a, project('left.stl','base.stl')]).map(l => l.initial), [1,1]);
});

test('preview only parses the selected verified revision artifact', async t => {
  const project = {id:'case', revision:'r2'};
  const data = binary();
  const part = {name:'base.STL', bytes:data.byteLength, sha256:createHash('sha256').update(new Uint8Array(data)).digest('hex')};
  const controller = new AbortController();
  const {signal} = controller;
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/projects/case/revisions/r2/files/base.STL');
    assert.equal(options.signal, signal);
    return new Response(data);
  });
  await assert.rejects(loadMesh(project, {...part, bytes:MAX_PREVIEW_BYTES+1}, signal), /50 MiB/);
  assert.equal(mock.mock.callCount(), 0);
  assert.deepEqual((await loadMesh(project, part, signal)).dimensions, [30,20,3]);
  await assert.rejects(loadMesh(project, {...part, sha256:'0'.repeat(64)}, signal), /hash mismatch/);
  await assert.rejects(loadMesh(project, {...part, bytes:50}, signal), /size mismatch/);
  mock.mock.mockImplementationOnce(async () => new Response(null, {status:409}));
  await assert.rejects(loadMesh(project, part, signal), /integrity or download/);
  // A superseded request may finish downloading before its abort takes effect.
  controller.abort();
  await assert.rejects(loadMesh(project, part, signal), {name:'AbortError'});
});

test('standard views use +Z up in front and side, +Y up on top', () => {
  const mesh = {triangles:[[[0,0,0],[1,2,3],[2,4,1]]], dimensions:[2,4,3], center:[0,0,0]};
  for (const [name, point] of [['Front',[51,47]], ['Side',[52,47]], ['Top',[51,48]]]) {
    const [projection] = projectTriangles(mesh, ...VIEWS[name], 1, 100, 100, 80, true);
    assert.deepEqual(projection.points[1], point);
  }
});

test('wireframe includes rear faces and solid view culls them', () => {
  const mesh = parseSTL(binary());
  mesh.triangles.push([...mesh.triangles[0]].reverse());
  const params = [mesh, ...VIEWS.Top, 1, 300, 300, 40];
  assert.equal(projectTriangles(...params).length, 1);
  assert.equal(projectTriangles(...params, true).length, 2);
});

test('comparison uses one physical scale even when selected parts have different sizes', () => {
  const mesh = parseSTL(binary());
  const smaller = {...mesh, triangles:mesh.triangles.map(t=>t.map(v=>v.map(x=>x/2))),
    dimensions:mesh.dimensions.map(x=>x/2), center:mesh.center.map(x=>x/2)};
  const span = Math.hypot(...mesh.dimensions);
  function width(part, zoom) {
    const [t] = projectTriangles(part, ...VIEWS.Top, zoom, 500, 400, span);
    return t.points[1][0] - t.points[0][0];
  }
  assert.ok(Math.abs(width(mesh,1)/width(smaller,1)-2) < 1e-10);
  assert.equal(width(smaller,2), width(mesh,1));
});

test('grid uses mm intervals that stay readable at different zoom scales', () => {
  for (const [scale, expected] of [[30,1], [20,2], [7,5], [4,10], [60,0.5], [0.1,500]]) {
    assert.equal(gridStep(scale), expected);
    assert.ok(gridStep(scale) * scale >= 28);
  }
});

test('saved viewer preferences accept known options and ignore corrupt local data', () => {
  const expected = {grid:false,wireframe:true,color:'Sky',material:'Metal'};
  assert.deepEqual(viewerPreferences(expected),expected);
  for (const invalid of [undefined, [], null, 'Sky',
    {color:'constructor',material:'Glass',grid:0,wireframe:'false'}, {color:{toString:null}}]) {
    assert.deepEqual(viewerPreferences(invalid),{grid:true,wireframe:false,color:'Jade',material:'Satin'});
  }
});

test('surface finishes modify highlights and wireframe never fills the model', () => {
  const ctx = {beginPath(){},moveTo(){},lineTo(){},closePath(){},stroke(){},fill(){this.last=this.fillStyle;}};
  const triangles = [{points:[[0,0],[10,0],[0,10]],light:0.5,highlight:1}];
  const color = [60,120,160];
  const shade = material => {
    paintTriangles(ctx,triangles,false,color,material);
    return ctx.last;
  };
  assert.equal(shade('Matte'),'rgb(30,60,80)');
  assert.equal(new Set(['Matte','Satin','Metal'].map(shade)).size,3);
  ctx.last=null;
  paintTriangles(ctx,triangles,true,color);
  assert.equal(ctx.last,null);
  assert.equal(ctx.strokeStyle,'rgb(60,120,160)');
});

test('dense STL previews measure every triangle and bound drawing complexity', () => {
  const ascii = new TextEncoder().encode('solid a\n' +
    'vertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\n'.repeat(50000) +
    'vertex 50 0 1\nvertex 50 0 1.0001\nvertex 50 0 1.0002\nendsolid a');
  const small = parseSTL(ascii.buffer);
  assert.equal(small.sourceTriangles,50001);
  assert.equal(small.triangles.length,1);
  assert.deepEqual(small.dimensions,[50,1,1.0002]);
  const data = new ArrayBuffer(84 + 50001*50);
  const view = new DataView(data);
  view.setUint32(80,50001,true);
  for(let i=0;i<50001;i++){
    view.setFloat32(96+i*50,i,true);
    view.setFloat32(112+i*50,4,true);
    view.setFloat32(128+i*50,8,true);
  }
  const dense = parseSTL(data);
  assert.equal(dense.sourceTriangles,50001);
  assert.deepEqual(dense.dimensions,[50000,4,8]);
  assert.ok(dense.triangles.length<=50000);
  view.setFloat32(96+50000*50,NaN,true);
  assert.throws(()=>parseSTL(data),/Nonfinite/);
});

test('STL preview accepts exactly 50 MiB and rejects the next byte', () => {
  assert.equal(MAX_PREVIEW_BYTES,50*1024**2);
  const bytes=new Uint8Array(MAX_PREVIEW_BYTES).fill(32);
  bytes.set(new TextEncoder().encode('solid a\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendsolid a'));
  assert.deepEqual(parseSTL(bytes.buffer).dimensions,[1,1,0]);
  assert.throws(()=>parseSTL(new ArrayBuffer(MAX_PREVIEW_BYTES+1)),/50 MiB/);
});

test('either canvas drives both cameras, coalesces frames and releases listeners on teardown', t => {
  const canvases = [new EventTarget(), new EventTarget()];
  let pending;
  const previous = new Map();
  const mockGlobals = {
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame(fn) {
      assert.equal(pending, undefined);
      pending = fn;
      return 1;
    },
    cancelAnimationFrame() { pending = undefined; },
  };
  for (const [key, value] of Object.entries(mockGlobals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    globalThis[key] = value;
  }
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const viewer = new STLViewer(canvases);
  const rendered = [];
  viewer.draw = (canvas, mesh, span) => rendered.push([canvas, viewer.yaw, viewer.pitch, viewer.zoom, span]);
  const mesh = parseSTL(binary());
  viewer.setMesh(canvases[0], mesh);
  viewer.setMesh(canvases[1], {...mesh, dimensions:[0,0,60]});
  const key = (index, name) => canvases[index].dispatchEvent(Object.assign(new Event('keydown'), {key:name}));
  key(1, 'ArrowLeft');
  viewer.zoomBy(10);
  function flush() {
    const fn = pending;
    pending = undefined;
    fn();
    return rendered.splice(0);
  }
  const [yaw, pitch] = VIEWS.Isometric;
  assert.deepEqual(flush(), canvases.map(c => [c, yaw-0.2, pitch, 3, 60]));
  key(0, 'Home');
  assert.deepEqual(flush(), canvases.map(c => [c, yaw, pitch, 1, 60]));
  viewer.setMesh(canvases[1], null);
  assert.deepEqual(flush(), [[canvases[0], yaw, pitch, 1, Math.hypot(...mesh.dimensions)]]);
  viewer.view('Side');
  viewer.destroy();
  key(1, 'Home');
  assert.equal(viewer.yaw, VIEWS.Side[0]);
  assert.equal(pending, undefined);
});

test('preset changes take the shortest turn, finish exactly, and allow manual interruption', t => {
  const previous = new Map();
  let pending;
  for (const [key,value] of Object.entries({
    matchMedia:()=>({matches:true}), ResizeObserver:class {disconnect(){}},
    requestAnimationFrame(fn){pending=fn;return 1;},cancelAnimationFrame(){pending=undefined;},
  })) {
    previous.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    globalThis[key]=value;
  }
  t.after(()=>{
    for(const [key,descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis,key,descriptor);
      else delete globalThis[key];
    }
  });
  const viewer = new STLViewer([]);
  viewer.rotate(6*Math.PI);
  viewer.view('Front');
  const start = viewer.transition.start;
  pending(start+80);
  assert.ok(viewer.yaw<0 && viewer.yaw>VIEWS.Isometric[0]);
  pending(start+240);
  assert.deepEqual([viewer.yaw,viewer.pitch],VIEWS.Front);
  assert.equal(viewer.transition,null);
  viewer.view('Top');
  viewer.rotate(0.2);
  pending(start+500);
  assert.deepEqual([viewer.yaw,viewer.pitch],[0.2,0]);
  assert.equal(viewer.preset,null);
  globalThis.matchMedia = () => ({matches:false});
  viewer.view('Side');
  assert.deepEqual([viewer.yaw,viewer.pitch],VIEWS.Side);
  viewer.destroy();
});

test('uploads over 64 MiB report the upload limit before reading the file',async()=>{
  const file={size:64*1024**2+1};
  await assert.rejects(parseModel('large.3mf',file,{upload:true}),/64 MiB/);
  await assert.rejects(parseModel('large.3mf',file),/50 MiB/);
});
