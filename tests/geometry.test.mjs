import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {compareBounds, printerFit, surfaceArea, checkMesh, assemble, meshBuilder, renderBuffers} from '../web/geometry.mjs';
import {loadAssembly} from '../web/preview.mjs';
import {MAX_PREVIEW_BYTES} from '../web/viewer.mjs';

function tetra(x=0, y=0, z=0, scale=1) {
  const vertices = [[0,0,0], [3,0,0], [0,4,0], [0,0,12]]
    .map(v=>v.map((n,i)=>n*scale+[x,y,z][i]));
  return [[0,2,1],[0,1,3],[0,3,2],[1,2,3]]
    .map(face=>face.map(i=>vertices[i].slice()));
}
const mesh = (...triangles)=>assemble([{triangles}]);

test('declared bounds distinguish axis order, tolerance, multipart and disagreement', ()=>{
  assert.equal(compareBounds([10,20,30],[10.1,20,30]),'match');
  assert.equal(compareBounds([10,20,30],[10,20.101,30]),'mismatch');
  assert.equal(compareBounds([10,20,30],[30,10,20]),'rotated');
  assert.equal(compareBounds([10,20,30],[60,10,20],true),'part');
});

test('printer fit checks all right-angle orientations and rejects incomplete dimensions', ()=>{
  assert.deepEqual(printerFit([3,4,12],[3,4,12]),[0,1,2]);
  assert.deepEqual(printerFit([3,4,12],[12,3,4]),[2,0,1]);
  assert.equal(printerFit([3,4,12],[11.999,11.999,11.999]),null);
  for(const invalid of [[], [0,1,2], [1,-1,2], [1,2,NaN], [Infinity,2,3]]) {
    assert.throws(()=>printerFit([3,4,12],invalid),/positive/);
  }
});

test('closed oriented tetrahedra have translation- and winding-independent area and volume', ()=>{
  for(const triangles of [tetra(),tetra(1e9,-1e9,1e9),tetra().map(t=>t.reverse())]) {
    const shape=mesh(...triangles);
    assert.ok(Math.abs(surfaceArea(shape)-(48+Math.sqrt(936)))<1e-8);
    assert.equal(checkMesh(shape).volume,24);
  }
});

test('checks withhold volume for open, inconsistently oriented, duplicate or degenerate triangles', ()=>{
  const faces=tetra();
  const cases=[
    [faces.slice(1),/open/i],
    [[faces[0].slice().reverse(),...faces.slice(1)],/winding/i],
    [[...faces,faces[0]],/non-manifold/i],
    [[...faces,[[0,0,0],[1,1,1],[2,2,2]]],/degenerate/i],
    [[faces[0],faces[0].slice().reverse()],/coincident/i],
  ];
  for(const [triangles,pattern] of cases){
    const result=checkMesh(mesh(...triangles));
    assert.equal(result.volume,null);
    assert.match(result.message,pattern);
  }
});

test('an isolated vertex shared by two shells is non-manifold even with exactly paired edges', ()=>{
  const pinched=checkMesh(mesh(...tetra(),...tetra(0,0,0,-1)));
  assert.equal(pinched.volume,null);
  assert.match(pinched.message,/non-manifold vertex/i);
  const separate=checkMesh(mesh(...tetra(),...tetra(10)));
  assert.equal(separate.volume,null);
  assert.match(separate.message,/multiple shells/i);
});

test('arithmetic overflow produces unavailable metrics', ()=>{
  const shape = mesh(...tetra(0,0,0,1e160));
  assert.equal(surfaceArea(shape),null);
  assert.equal(checkMesh(shape).volume,null);
});

test('assembly preserves absolute coordinates, including gaps, and enforces combined triangle limit', ()=>{
  const a=tetra(-6,4,-10), b=tetra(8,-6,40);
  const result=assemble([{triangles:a},{triangles:b}]);
  assert.deepEqual(result.dimensions,[17,14,62]);
  assert.deepEqual(result.center,[2.5,1,21]);
  assert.deepEqual(result.triangles,[...a,...b]);
  assert.throws(()=>assemble([]),/bounds/);
  assert.throws(()=>assemble([mesh(...tetra(1e308,0,0)),mesh(...tetra(-1e308,0,0))]),/bounds/);
  assert.throws(()=>assemble([{triangles:Array(50000).fill(a[0])},{triangles:b}]),/50,000/);
});

function file(name,triangles){
  const body='solid part\n'+triangles.flat().map(v=>'vertex '+v.join(' ')).join('\n')+'\nendsolid part';
  return {body,entry:{name,bytes:Buffer.byteLength(body),sha256:createHash('sha256').update(body).digest('hex')}};
}
test('assembly downloads verify every part, respect total byte limit and abort on the first failure',async t=>{
  const a=file('a.stl',tetra()),b=file('b.stl',tetra(10));
  const project={id:'test',revision:'r1'};
  const req=new AbortController();
  const mock=t.mock.method(globalThis,'fetch',async url=>new Response(url.endsWith('a.stl')?a.body:b.body));
  const load=(...parts)=>loadAssembly(project,parts,req.signal);
  await assert.rejects(load(a.entry,{...b.entry,bytes:MAX_PREVIEW_BYTES}),/50 MiB/);
  assert.equal(mock.mock.callCount(),0);
  assert.deepEqual((await load(a.entry,b.entry)).dimensions,[13,4,12]);
  await assert.rejects(load({...a.entry,sha256:'0'.repeat(64)},b.entry),/a.stl: STL hash mismatch/);
  assert.equal(mock.mock.callCount(),3);
  req.abort();
  await assert.rejects(load(a.entry,b.entry),{name:'AbortError'});
  assert.equal(mock.mock.callCount(),3);
});

test('simplified drawings keep exact assembly extents and cannot supply geometry checks',()=>{
  const simplified={...mesh(...tetra()), sourceTriangles:60000, center:[-1,2,6], dimensions:[8,4,12]};
  const combined=assemble([simplified,mesh(...tetra(10))]);
  assert.deepEqual(combined.dimensions,[18,4,12]);
  assert.equal(combined.sourceTriangles,60004);
  for (const model of [simplified,combined]) {
    assert.equal(surfaceArea(model),null);
    assert.equal(checkMesh(model).volume,null);
    assert.match(checkMesh(model).message,/50,000/);
  }
});

test('a collapsed or tiny leading mesh does not erase later geometry',()=>{
  for (const extent of [0,1e-310]) {
    const builder=meshBuilder();
    const tiny=[[0,0,0],[extent,0,0],[0,extent,0]];
    for (let i=0;i<50001;i++) builder.add(tiny);
    for (const triangle of tetra(2,3,4)) builder.add(triangle);
    const result=builder.finish();
    assert.equal(result.sourceTriangles,50005);
    assert.deepEqual(result.dimensions,[5,7,16]);
    assert.deepEqual(result.triangles.slice(-4),tetra(2,3,4));
  }
});

test('dense GPU buffers preserve every face and centre the model before rounding',()=>{
  const builder=meshBuilder(false,true);
  const base=1e9;
  const [first,last]=tetra(base,base,base);
  for (let i=0;i<50000;i++) builder.add(first);
  builder.add(last);
  const mesh=builder.finish();
  assert.deepEqual(mesh.dimensions,[3,4,12]);
  assert.equal(mesh.detail.positions.length,50001*9);
  assert.deepEqual(mesh.detail.positions.slice(-9),new Float32Array(last.flatMap(p=>p.map((x,i)=>(x-mesh.center[i])/13))));
  assert.equal(mesh.detail.normals.length,mesh.detail.positions.length);
  assert.ok(mesh.detail.normals.every(Number.isFinite));
  assert.equal(mesh.triangles.length,2);
  assert.equal(surfaceArea(mesh),null);
  assert.equal(checkMesh(mesh).volume,null);
});

test('crease normals smooth a shallow bend but leave a square edge sharp',()=>{
  const a=[0,0,0], b=[1,0,0];
  const faces=[[a,b,[0,1,0]],[b,a,[0,-1,0.25]],[b,a,[0,0,1]]];
  const {positions,normals}=renderBuffers({triangles:faces,center:[0,0,0],dimensions:[1,0,0]});
  assert.deepEqual(positions,new Float32Array(faces.flat(2)));
  assert.deepEqual(normals.slice(0,3),normals.slice(12,15));
  assert.ok(normals[1]>0 && normals[1]<0.25);
  assert.ok(Math.abs(Math.hypot(...normals.slice(0,3))-1)<1e-6);
  assert.deepEqual([...normals.slice(18,21)],[0,1,0]);
  assert.deepEqual([...normals.slice(6,9)],[0,0,1]);
});

test('signed zero on a symmetry plane does not split the smooth surface',()=>{
  const a=[[0,0,0],[1,0,0],[0,1,0]], b=[[1,0,0],[-0,0,0],[0,-1,0.25]];
  const {positions,normals}=renderBuffers({triangles:[a,b],center:[0,0,0],dimensions:[1,2,0.25]});
  assert.equal(positions[12],0);
  assert.deepEqual(normals.slice(0,3),normals.slice(12,15));
});
