import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {crc32} from 'node:zlib';
import {inspectArchive} from '../web/archive.mjs';
import {printerState} from '../web/tools.mjs';

const mesh = Buffer.from('mesh');
const artifact = {
  name:'part.STL', bytes:mesh.length, sha256:createHash('sha256').update(mesh).digest('hex'),
  provenance:{source_name:'part.STL', source_directory:'/not/copied'},
};
const record = {
  schema:1, id:'mount', revision:'r3', name:'Bracket', notes:'α', requirements:['Fits'],
  dimensions_mm:[10,20,30], artifacts:[artifact], tags:['functional'],
  status:{mesh:'passed', slicer:'unknown', physical:'not-tested'}, status_evidence:{mesh:'part.STL'},
};

// Construct tiny ZIP_STORED archives so either header, CRC or payload can be varied independently.
function zip(manifest = record, files = [[artifact.name, mesh]]) {
  const local = [], directory = [];
  let offset = 0;
  for (const [name, data] of [['manifest.json', Buffer.from(JSON.stringify(manifest))], ...files]) {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, Buffer.from(name), data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    header.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    directory.push(central, Buffer.from(name));
    offset += header.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length + 1, 8);
  end.writeUInt16LE(files.length + 1, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...directory, end]);
}

test('verified ZIP yields a publish spec without remote provenance and the checked STL bytes', async () => {
  const {spec, preview} = await inspectArchive(new Blob([zip()]));
  const {schema, ...fields} = record;
  assert.deepEqual(spec, {...fields, artifacts:['part.STL'], thumbnail:null});
  assert.equal(preview.name, artifact.name);
  assert.deepEqual(Buffer.from(preview.buffer), mesh);
});

test('ZIP rejects mismatched hashes, sizes, CRCs, evidence and metadata', async () => {
  const archive = zip();
  archive[archive.indexOf('part.STLmes') + artifact.name.length] ^= 1;
  await assert.rejects(inspectArchive(new Blob([archive])), /checksum mismatch/);
  await assert.rejects(inspectArchive(new Blob([zip(record, [[artifact.name, Buffer.from('fake')]])])), /SHA-256/);
  for (const change of [
    {id:'..'}, {schema:2}, {artifacts:[{...artifact, bytes:8}]}, {status_evidence:{}},
    {dimensions_mm:[10,20,-1]}, {notes:''}, {requirements:[]}, {tags:['home','home']},
    {thumbnail:artifact.name}, {artifacts:[{...artifact, provenance:null}]},
  ]) await assert.rejects(inspectArchive(new Blob([zip({...record,...change})])), /manifest/);
});

test('ZIP rejects unsafe names, unexpected files, duplicate entries and malformed headers', async () => {
  const valid = zip();
  const entry = [artifact.name, mesh];
  for (const bytes of [
    valid.subarray(0, -1), Buffer.concat([valid, Buffer.from('extra')]), zip(record, [['../part', mesh]]),
    zip(record, [entry,entry]), zip(record, [entry,['unlisted',mesh]]),
  ]) await assert.rejects(inspectArchive(new Blob([bytes])));
  const directory = valid.readUInt32LE(valid.length - 6);
  for (const [offset, value] of [[0,0],[6,1],[8,8],[30,0],[directory+8,1],[directory+10,8],
    [directory+41,0xa0],[directory+42,2],[valid.length-12,1]]) {
    const bytes = Buffer.from(valid);
    bytes[offset] = value;
    await assert.rejects(inspectArchive(new Blob([bytes])));
  }
  await assert.rejects(inspectArchive({size:258 * 1024 ** 2}), /PrintBench/);
});

test('printer profiles respect manual and cleared fit values and ignore damaged local data', () => {
  const dimensions = [200,210,230];
  const a = {name:'A', dimensions};
  const b = {name:'B', dimensions};
  assert.deepEqual(printerState([a, null, {}, {name:'C', dimensions:[1,-1,1]}, b], [...dimensions], 'B'),
    {list:[a,b], current:b, custom:undefined});
  assert.equal(printerState([a,b], dimensions).current, a);
  assert.deepEqual(printerState(null, dimensions), {list:[], current:undefined, custom:dimensions});
  assert.deepEqual(printerState([a], [100,120,140], 'A').custom, [100,120,140]);
  for (const bad of [null, 'bad', [10,'20',80], [0,10,10], [1e999,1,1], [1,2,3,4]])
    assert.deepEqual(printerState([a], bad, 'A'), {list:[a]});
});
