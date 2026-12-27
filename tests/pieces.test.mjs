import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assemble, renderBuffers} from '../web/geometry.mjs';
import {splitShells, MAX_SHELLS} from '../web/pieces.mjs';

const triangle=x=>[[x,0,0],[x+1,0,0],[x,1,0]];
const buffers=triangles=>renderBuffers(assemble([{triangles}]));

test('a single shell, including vertex contact at signed zero, stays intact',()=>{
  const positions=new Float32Array([...triangle(0).flat(),-0,0,0,-1,0,0,0,-1,0]);
  const before=positions.slice();
  assert.equal(splitShells(positions,new Float32Array(18)),null);
  assert.deepEqual(positions,before);
  assert.throws(()=>splitShells(positions,new Float32Array(9)),/Matching/);
});

test('interleaved shells preserve first appearance, winding and normals through late joins',()=>{
  const faces=[triangle(0),triangle(10),triangle(20),[[1,0,0],[20,0,0],[5,5,0]],triangle(1e-6)];
  const {positions,normals}=buffers(faces);
  const order=[0,2,3,1,4];
  const expected=buffer=>order.flatMap(i=>[...buffer.subarray(i*9,i*9+9)]);
  const geometry=expected(positions), shading=expected(normals);
  assert.deepEqual(splitShells(positions,normals),[3,1,1]);
  assert.deepEqual([...positions],geometry);
  assert.deepEqual([...normals],shading);
});

test('duplicate faces and high-valence vertices are grouped without recursion',()=>{
  const count=50000, positions=new Float32Array(count*18), normals=new Float32Array(count*18);
  for(let i=0;i<count;i++){
    positions.set([0,0,0,i+1,0,0,i,1,0],18*i);
    positions.set([-5,0,0,-4,0,0,-5,1,0],18*i+9);
    normals[i*18]=i+1;
    normals[i*18+9]=-i-1;
  }
  assert.deepEqual(splitShells(positions,normals),[count,count]);
  for(let i=0;i<count;i++){
    assert.equal(normals[i*9],i+1);
    assert.equal(normals[(count+i)*9],-i-1);
  }
});

test('the shell limit applies after joins, and oversized models retain their buffers',()=>{
  for(const count of [MAX_SHELLS,MAX_SHELLS+1]){
    const faces=Array.from({length:count+2},(_,i)=>triangle(i*10));
    faces.push([[0,0,0],[10,0,0],[20,0,0]]);
    const {positions,normals}=buffers(faces);
    const original=positions.slice(), shading=normals.slice();
    const pieces=splitShells(positions,normals);
    if(count===MAX_SHELLS){
      assert.equal(pieces.length,count);
      assert.equal(pieces[0],4);
    } else {
      assert.equal(pieces,null);
      assert.deepEqual(positions,original);
      assert.deepEqual(normals,shading);
    }
  }
});
