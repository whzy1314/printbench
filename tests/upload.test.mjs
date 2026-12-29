import test from 'node:test';
import assert from 'node:assert/strict';
import {assemblyDimensions, fileBatch, uploadBody, tagsFrom, suggestedRevision} from '../web/upload.mjs';

test('file batches normalize spaces and reject collisions, unsafe names, count and size overflow',()=>{
  const file=(name,size=5)=>({name,size});
  assert.deepEqual(fileBatch([file('Part one.STL'),file('spec.step')]).map(f=>f.name),['Part-one.STL','spec.step']);
  assert.throws(()=>fileBatch([file('Part one.STL'),file('Part-one.STL')]),/Duplicate/);
  for(const name of ['../part.stl','manifest.json','x'.repeat(121),'.env','x/part.stl'])
    assert.throws(()=>fileBatch([file(name)]));
  assert.throws(()=>fileBatch([file('part',64*1024**2),file('extra')]),/64 MiB/);
  assert.throws(()=>fileBatch(Array.from({length:101},(_,i)=>file('file'+i))),/100/);
});

test('tag parsing and next revision avoid duplicate identifiers',()=>{
  assert.deepEqual(tagsFrom(' Part,   blue-green '),['part','blue-green']);
  assert.throws(()=>tagsFrom('one,One'));
  assert.throws(()=>tagsFrom('bad tag'));
  assert.throws(()=>tagsFrom(Array.from({length:25},(_,i)=>'t'+i).join(',')));
  assert.equal(suggestedRevision(['r1','r3','r4']),'r5');
});

test('upload body keeps UTF-8 byte length, order, zero-length files and raw binary bytes',async()=>{
  const files=[new File([''],'a'),new File([Uint8Array.of(0,255,3)],'b')];
  const spec={id:'x',name:'Crème',artifacts:['a','b']};
  const body=uploadBody(spec,files);
  assert.equal(body.type,'application/octet-stream');
  const bytes=Buffer.from(await body.arrayBuffer());
  const end=4+bytes.readUInt32BE(0);
  assert.deepEqual(JSON.parse(bytes.subarray(4,end)),{spec,sizes:[0,3]});
  assert.deepEqual([...bytes.subarray(end)],[0,255,3]);
  assert.throws(()=>uploadBody(spec,files.reverse()));
  assert.throws(()=>uploadBody({...spec,name:'x'.repeat(1024**2)},files.reverse()),/1 MiB/);
});

test('reused files take null size slots and no bytes, including empty artifacts',async()=>{
  const inherited=(name,size)=>({name,size,inherited:true});
  const files=[inherited('a',0),new File(['xyz'],'b'),inherited('c',64*1024**2),new File([],'d')];
  const spec={artifacts:files.map(f=>f.name)};
  const bytes=Buffer.from(await uploadBody(spec,files).arrayBuffer());
  const end=4+bytes.readUInt32BE(0);
  assert.deepEqual(JSON.parse(bytes.subarray(4,end)),{spec,sizes:[null,3,null,0]});
  assert.equal(bytes.subarray(end).toString(),'xyz');
  const tooMany=Array.from('abcde',name=>inherited(name,64*1024**2));
  assert.throws(()=>uploadBody({artifacts:[...'abcde']},tooMany),/256 MiB/);
});

test('assembly dimensions use the bounding box of every part in the original coordinate system',()=>{
  const box={dimensions:[10,4,2],center:[-8,0,5]};
  const lid={dimensions:[6,2,2],center:[9,0,-2]};
  assert.deepEqual(assemblyDimensions([box,lid]),[25,4,9]);
  assert.deepEqual(assemblyDimensions([box,box]),[10,4,2]);
});
