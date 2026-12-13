import {MAX_PREVIEW_BYTES, MAX_UPLOAD_BYTES} from './geometry.mjs';
// Read only the flat, uncompressed format emitted by printbench.export.
// No extraction, decompression, links, data descriptors, path resolution or requests.
const MiB = 1024 ** 2;
const decoder = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});

function requireArchive(ok, message = 'Choose an intact revision ZIP downloaded from PrintBench.') {
  if (!ok) throw Error(message);
}

async function read(file, offset, length) {
  requireArchive(offset >= 0 && offset + length <= file.size);
  const buffer = await file.slice(offset, offset + length).arrayBuffer();
  requireArchive(buffer.byteLength === length);
  return {
    bytes: new Uint8Array(buffer),
    view: new DataView(buffer),
  };
}

// ZIP CRC covers manifest.json too. SHA-256 below checks artifacts against the manifest.
const crcTable = Uint32Array.from({length:256}, (_, i) => {
  for (let b = 0; b < 8; b++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0);
  return i;
});

function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  return ~crc >>> 0;
}

async function members(file) {
  // EOCD, followed backwards by at most 101 fixed-format directory entries.
  requireArchive(file.size >= 22 && file.size <= 257 * MiB + 32768);
  const {view:end} = await read(file, file.size - 22, 22);
  const count = end.getUint16(10, true);
  const length = end.getUint32(12, true);
  const offset = end.getUint32(16, true);
  requireArchive(end.getUint32(0, true) === 0x06054b50 && !end.getUint32(4, true) &&
    count >= 2 && count <= 101 && count === end.getUint16(8, true) &&
    length <= count * (46 + 120) && offset + length === file.size - 22 && !end.getUint16(20, true));
  const {bytes, view} = await read(file, offset, length);
  const entries = new Map();
  let next = 0;
  for (let p = 0; p < length;) {
    requireArchive(p + 46 <= length && view.getUint32(p, true) === 0x02014b50);
    const nameSize = view.getUint16(p + 28, true);
    const size = view.getUint32(p + 24, true);
    const attributes = view.getUint32(p + 38, true);
    const kind = attributes >>> 28;
    requireArchive(nameSize <= 120 && p + 46 + nameSize <= length &&
      !view.getUint32(p + 8, true) && size === view.getUint32(p + 20, true) &&
      !view.getUint32(p + 30, true) && !view.getUint16(p + 34, true) &&
      !(attributes & 16) && (!kind || kind === 8) && view.getUint32(p + 42, true) === next);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameSize));
    requireArchive(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(name) && !entries.has(name));
    requireArchive(p === 0 ? name === 'manifest.json' && size <= MiB : size <= 64 * MiB);
    // Check corresponding local header, including flags, method, checksum, sizes and name.
    const header = await read(file, next, 30 + nameSize);
    requireArchive(header.view.getUint32(0, true) === 0x04034b50 &&
      header.bytes.subarray(4, 30).every((b, i) => b === bytes[p + 6 + i]) &&
      decoder.decode(header.bytes.subarray(30)) === name);
    next += 30 + nameSize;
    entries.set(name, {offset:next, size, crc:view.getUint32(p + 16, true)});
    next += size;
    p += 46 + nameSize;
  }
  requireArchive(next === offset && entries.size === count);
  return entries;
}

const validId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
const validText = text => typeof text === 'string' && text.trim() && [...text].length <= 10000;
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

function projectSpec(manifest, entries) {
  const invalid = 'Invalid revision manifest.';
  requireArchive(isObject(manifest) && manifest.schema === 1, invalid);
  const {id, revision, name, notes, dimensions_mm, requirements, artifacts, status, status_evidence,
    tags = [], thumbnail = null} = manifest;
  requireArchive(validId(id) && validId(revision) && validText(name) && validText(notes) &&
    Array.isArray(dimensions_mm) && dimensions_mm.length === 3 && dimensions_mm.every(n => Number.isFinite(n) && n > 0) &&
    Array.isArray(requirements) && requirements.length && requirements.length <= 100 && requirements.every(validText) &&
    Array.isArray(tags) && tags.length <= 24 && tags.every(validId) && new Set(tags).size === tags.length &&
    Array.isArray(artifacts) && artifacts.length === entries.size - 1, invalid);
  const names = new Set();
  let total = 0;
  for (const file of artifacts) {
    requireArchive(isObject(file) && file.name !== 'manifest.json' && !names.has(file.name) &&
      entries.has(file.name) && entries.get(file.name).size === file.bytes &&
      typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/.test(file.sha256) &&
      file.provenance?.source_name === file.name && typeof file.provenance.source_directory === 'string', invalid);
    total += file.bytes;
    names.add(file.name);
  }
  const checks = ['mesh', 'slicer', 'physical'];
  requireArchive(total <= 256 * MiB && (thumbnail === null || (names.has(thumbnail) && /\.jpe?g$|\.png$/i.test(thumbnail))) &&
    isObject(status) && Object.keys(status).length === 3 && isObject(status_evidence) &&
    Object.entries(status_evidence).every(([key, value]) => checks.includes(key) && names.has(value)) &&
    checks.every(key => ['unknown', 'not-tested'].includes(status[key]) ||
      (['passed', 'failed'].includes(status[key]) && Object.hasOwn(status_evidence, key))), invalid);
  // A publication spec uses artifact names, never paths or provenance from another machine.
  return {id, revision, name, notes, dimensions_mm, requirements, artifacts:[...names], status, status_evidence, tags, thumbnail};
}

export async function inspectArchive(archive, retainFiles = false) {
  requireArchive(globalThis.crypto?.subtle, 'Use HTTPS or localhost to check artifact hashes.');
  const entries = await members(archive);
  async function checked(name) {
    const {offset, size, crc} = entries.get(name);
    const {bytes} = await read(archive, offset, size);
    requireArchive(crc32(bytes) === crc, 'ZIP checksum mismatch for ' + name + '.');
    return bytes;
  }
  const manifest = JSON.parse(decoder.decode(await checked('manifest.json')));
  const spec = projectSpec(manifest, entries);
  let preview;
  // Snapshot only publishable exports. A disk-backed slice may change or
  // become unreadable between verification and the user's restore action.
  const size = manifest.artifacts.reduce((sum, file) => sum + file.bytes, 0);
  const files = retainFiles && size <= MAX_UPLOAD_BYTES ? [] : null;
  for (const file of manifest.artifacts) {
    const bytes = await checked(file.name);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    requireArchive(hash === file.sha256, 'SHA-256 mismatch for ' + file.name + '.');
    if (files) files.push(new File([bytes], file.name));
    if (!preview && /\.(stl|3mf)$/i.test(file.name) && file.bytes <= MAX_PREVIEW_BYTES)
      preview = {name:file.name, buffer:bytes.buffer};
  }
  return {spec, preview, files};
}
