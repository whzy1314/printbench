import {test} from 'node:test';
import assert from 'node:assert/strict';
import {compareRevisions} from '../web/comparison.mjs';

function fixture(){
  return {name:'Tile',dimensions_mm:[30,20,3],requirements:['Flat underside','Round corners'],
    notes:'Test',status:{mesh:'passed',slicer:'unknown',physical:'not-tested'},
    status_evidence:{mesh:'report.txt'},
    artifacts:[{name:'tile.stl',sha256:'1'},{name:'report.txt',sha256:'2'}]};
}

test('identical data under a different revision and provenance is unchanged',()=>{
  const a=fixture(), b=fixture();
  b.revision='r2';
  b.artifacts.reverse();
  b.artifacts[0].provenance={source_directory:'/tmp'};
  const {rows,artifacts}=compareRevisions(a,b);
  assert.equal(rows.some(row=>row.changed),false);
  assert.deepEqual(artifacts.map(row=>row.label),['Unchanged','Unchanged']);
});

test('classifies files by name and hash, including changed evidence under the same name',()=>{
  const a=fixture(), b=fixture();
  b.artifacts=[{name:'report.txt',sha256:'3'},{name:'new.STL',sha256:'1'}];
  b.dimensions_mm[1]=21;
  b.status.physical='passed';
  b.status_evidence.physical='report.txt';
  b.requirements=['Flat underside'];
  b.notes='New version';
  const {rows,artifacts}=compareRevisions(a,b);
  assert.deepEqual(rows.filter(row=>row.changed).map(row=>row.label),
    ['Y','Mesh evidence','Physical check','Physical evidence','Requirements','Revision notes']);
  assert.deepEqual(artifacts.map(row=>row.label),['Removed','Modified','Added']);
  assert.equal(artifacts[0].values[1],undefined);
  assert.equal(artifacts[2].values[0],undefined);
  assert.deepEqual(compareRevisions(b,a).artifacts.map(row=>row.label),['Modified','Removed','Added']);
});

test('changing an evidence reference is visible even for identical bytes',()=>{
  const a=fixture(), b=fixture();
  b.artifacts.push({name:'replacement.txt',sha256:'2'});
  b.status_evidence.mesh='replacement.txt';
  const {rows}=compareRevisions(a,b);
  assert.deepEqual(rows.filter(row=>row.changed).map(row=>row.label),['Mesh evidence']);
});

test('tag order is immaterial and thumbnail changes follow the recorded hash',()=>{
  const a=fixture(), b=fixture();
  a.tags=['one','two'];
  b.tags=['two','one'];
  const changed=()=>compareRevisions(a,b).rows.filter(row=>row.changed).map(row=>row.label);
  assert.deepEqual(changed(),[]);
  b.tags.pop();
  b.thumbnail='photo.png';
  b.artifacts.push({name:'photo.png',sha256:'123'});
  assert.deepEqual(changed(),['Tags','Thumbnail']);
  a.thumbnail='photo.png';
  a.artifacts.push({name:'photo.png',sha256:'456'});
  assert.deepEqual(changed(),['Tags','Thumbnail']);
  a.artifacts.at(-1).sha256='123';
  assert.deepEqual(changed(),['Tags']);
});
