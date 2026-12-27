// Local, dependency-free 3MF preview parser returning the mesh shape used by web/viewer.mjs.
// Supports simple Core 3MF ZIPs (stored or raw-deflate via DecompressionStream),
// units, build transforms and Production components stored inside the package.
import {checkModelSize, meshBuilder} from './geometry.mjs';

const MiB = 1024 ** 2;
const MAX_MODEL_BYTES = 50 * MiB;
const MAX_RELS_BYTES = 256 * 1024;
const MAX_CD_BYTES = 2 * MiB;
const MAX_ZIP_ENTRIES = 1024;
const MAX_XML_DEPTH = 64;
const MAX_XML_ELEMENTS = 1000000;
const MAX_XML_ATTRS = 64;
const MAX_XML_TOKEN = 65536;
const MAX_OBJECTS = 10000;
const MAX_VERTICES = 400000;
const MAX_RESOURCE_TRIANGLES = 650000;
const MAX_BUILD_ITEMS = 10000;
const MAX_COMPONENT_DEPTH = 32;
const MAX_TRIANGLES = 1000000;

const CORE_NS = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const PRODUCTION_NS = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const MODEL_REL = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

const UNITS = Object.assign(Object.create(null), {
  micron: 0.001, millimeter: 1, centimeter: 10, meter: 1000, inch: 25.4, foot: 304.8,
});
const OBJECT_TYPES = new Set(['model', 'surface', 'support', 'solidsupport', 'other']);
const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const POS_INT_RE = /^[1-9]\d*$/;
const INDEX_RE = /^(?:0|[1-9]\d*)$/;

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let b = 0; b < 8; b++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0);
  return i;
});

function check(ok, message) {
  if (!ok) throw Error(message);
}

function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  return (~crc) >>> 0;
}

async function readSlice(file, offset, length) {
  check(offset >= 0 && length >= 0 && offset + length <= file.size, 'Invalid or truncated 3MF ZIP archive');
  const buffer = await file.slice(offset, offset + length).arrayBuffer();
  check(buffer.byteLength === length, 'Truncated 3MF ZIP read');
  return { bytes: new Uint8Array(buffer), view: new DataView(buffer) };
}

function decodeUtf8(bytes, message) {
  try { return utf8.decode(bytes); }
  catch { throw Error(message); }
}

function validateZipPath(name, allowDir = false) {
  check(name && name.length <= 512 && !/[\x00-\x1f\x7f\\]/.test(name) && !name.startsWith('/'), 'Unsafe 3MF ZIP entry path');
  const trimmed = allowDir && name.endsWith('/') ? name.slice(0, -1) : name;
  check(trimmed && trimmed.split('/').every(s => s && s !== '.' && s !== '..'), 'Unsafe 3MF ZIP entry path');
  return trimmed;
}

async function readZipDirectory(file) {
  check(file.size >= 22, 'Invalid or truncated 3MF ZIP archive');
  const tailLen = Math.min(file.size, 22 + 65535);
  const tailStart = file.size - tailLen;
  const { view: tail } = await readSlice(file, tailStart, tailLen);

  let eocdPos = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === 0x06054b50 && tail.getUint16(i + 20, true) === tailLen - i - 22) {
      eocdPos = i;
      break;
    }
  }
  check(eocdPos >= 0, 'Invalid or truncated 3MF ZIP archive');

  const eocdOffset = tailStart + eocdPos;
  const disk = tail.getUint16(eocdPos + 4, true);
  const cdDisk = tail.getUint16(eocdPos + 6, true);
  const diskEntries = tail.getUint16(eocdPos + 8, true);
  const totalEntries = tail.getUint16(eocdPos + 10, true);
  const cdSize = tail.getUint32(eocdPos + 12, true);
  const cdOffset = tail.getUint32(eocdPos + 16, true);

  check(disk !== 0xffff && cdDisk !== 0xffff && diskEntries !== 0xffff && totalEntries !== 0xffff &&
    cdSize !== 0xffffffff && cdOffset !== 0xffffffff &&
    !(eocdPos >= 20 && tail.getUint32(eocdPos - 20, true) === 0x07064b50), 'Unsupported 3MF feature: ZIP64 archive');
  check(!disk && !cdDisk && diskEntries === totalEntries, 'Unsupported 3MF feature: multi-disk ZIP archive');
  check(totalEntries <= MAX_ZIP_ENTRIES, '3MF ZIP exceeds entry limit');
  check(cdSize <= MAX_CD_BYTES && cdOffset + cdSize <= eocdOffset, 'Invalid 3MF ZIP central directory');

  const { bytes, view } = await readSlice(file, cdOffset, cdSize);
  const entries = new Map();
  let p = 0;
  for (let i = 0; i < totalEntries; i++) {
    check(p + 46 <= cdSize && view.getUint32(p, true) === 0x02014b50, 'Invalid 3MF ZIP central directory entry');
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true);
    const compSize = view.getUint32(p + 20, true);
    const uncompSize = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    check(p + 46 + nameLen + extraLen + commentLen <= cdSize, 'Truncated 3MF ZIP central directory entry');
    check(compSize !== 0xffffffff && uncompSize !== 0xffffffff && localOffset !== 0xffffffff, 'Unsupported 3MF feature: ZIP64 entry');
    check(!(flags & 0x0041), 'Unsupported 3MF feature: encrypted ZIP entry');

    const name = decodeUtf8(bytes.subarray(p + 46, p + 46 + nameLen), 'Invalid UTF-8 filename in 3MF ZIP');
    validateZipPath(name, true);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) {
      check(!compSize && !uncompSize, 'Invalid 3MF ZIP directory entry');
      continue;
    }
    const key = name.toLowerCase();
    check(!entries.has(key), 'Duplicate entry in 3MF ZIP');
    const entry = { name, flags, method, crc, compSize, uncompSize, localOffset };
    entries.set(key, entry);
  }
  check(p === cdSize, 'Invalid 3MF ZIP central directory length');
  return { entries, cdOffset };
}

// extractEntry checks the advertised size against the per-entry cap before
// allocating. Stop decompression as soon as the stream exceeds that size.
async function inflateRawBounded(compressed, expectedSize) {
  check(typeof DecompressionStream === 'function', 'Browser lacks DecompressionStream support for 3MF preview');
  const reader = compressed.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const output = new Uint8Array(expectedSize);
  let offset = 0;
  while (true) {
    const {value, done} = await reader.read();
    if (done) break;
    if (offset + value.byteLength > expectedSize) {
      await reader.cancel().catch(() => {});
      throw Error('3MF ZIP uncompressed size mismatch');
    }
    output.set(value, offset);
    offset += value.byteLength;
  }
  return output.subarray(0, offset);
}

async function extractEntry(file, entry, cdOffset, maxBytes) {
  check(!(entry.flags & 0x0061), 'Unsupported 3MF ZIP entry flags');
  check(entry.method === 0 || entry.method === 8, `Unsupported 3MF compression method: ${entry.method}`);
  check(entry.uncompSize <= maxBytes, '3MF decompressed size limit exceeded');
  check(entry.method !== 0 || entry.compSize === entry.uncompSize, 'Invalid stored 3MF ZIP entry size');
  check(entry.localOffset + 30 <= cdOffset, 'Invalid 3MF ZIP local header offset');

  const { view: hdr } = await readSlice(file, entry.localOffset, 30);
  check(hdr.getUint32(0, true) === 0x04034b50, 'Invalid 3MF ZIP local file header');
  const localFlags = hdr.getUint16(6, true);
  const localMethod = hdr.getUint16(8, true);
  const localCrc = hdr.getUint32(14, true);
  const localComp = hdr.getUint32(18, true);
  const localUncomp = hdr.getUint32(22, true);
  const localNameLen = hdr.getUint16(26, true);
  const localExtraLen = hdr.getUint16(28, true);

  check(!(localFlags & 0x0061) && localMethod === entry.method, 'Mismatched 3MF ZIP local header');
  if (!(localFlags & 0x0008)) {
    check(localCrc === entry.crc && localComp === entry.compSize && localUncomp === entry.uncompSize,
      'Mismatched 3MF ZIP local header metadata');
  } else {
    check((!localCrc || localCrc === entry.crc) && (!localComp || localComp === entry.compSize) &&
      (!localUncomp || localUncomp === entry.uncompSize), 'Mismatched 3MF ZIP data descriptor metadata');
  }

  const nameOffset = entry.localOffset + 30;
  const dataOffset = nameOffset + localNameLen + localExtraLen;
  check(dataOffset + entry.compSize <= cdOffset, '3MF ZIP entry exceeds archive bounds');
  const { bytes: localName } = await readSlice(file, nameOffset, localNameLen);
  check(decodeUtf8(localName, 'Invalid UTF-8 local filename in 3MF ZIP') === entry.name, 'Mismatched 3MF ZIP local filename');

  const output = entry.method === 0
    ? (await readSlice(file, dataOffset, entry.compSize)).bytes
    : await inflateRawBounded(file.slice(dataOffset, dataOffset + entry.compSize), entry.uncompSize);
  check(output.byteLength === entry.uncompSize, '3MF ZIP uncompressed size mismatch');
  check(crc32(output) === entry.crc, '3MF ZIP CRC-32 checksum mismatch');
  return output;
}

const PREDEFINED_ENTITIES = Object.assign(Object.create(null), {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
});

function decodeXmlEntities(str) {
  if (!str.includes('&')) return str;
  let out = '', last = 0;
  for (let i = str.indexOf('&'); i !== -1; i = str.indexOf('&', last)) {
    out += str.slice(last, i);
    const end = str.indexOf(';', i + 1);
    check(end !== -1, 'Unterminated XML entity reference');
    const ref = str.slice(i + 1, end);
    if (ref in PREDEFINED_ENTITIES) {
      out += PREDEFINED_ENTITIES[ref];
    } else if (ref.startsWith('#')) {
      const hex = ref[1] === 'x';
      const digits = hex ? ref.slice(2) : ref.slice(1);
      check(digits && digits.length <= 8 && (hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits),
        'Invalid numeric XML character reference');
      const cp = parseInt(digits, hex ? 16 : 10);
      check(cp === 0x9 || cp === 0xa || cp === 0xd || (cp >= 0x20 && cp <= 0xd7ff) ||
        (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff), 'Disallowed XML character code point');
      out += String.fromCodePoint(cp);
    } else {
      throw Error(`Unsupported XML entity reference: &${ref};`);
    }
    last = end + 1;
  }
  return out + str.slice(last);
}

const isXmlSpace = c => c === 32 || c === 9 || c === 10 || c === 13;
const isNameStop = c => isXmlSpace(c) || c === 62 || c === 47 || c === 61 || c === 60 ||
  c === 34 || c === 39 || c === 38 || c === 63 || c === 33;

function splitQName(qname) {
  check(qname && qname.length <= MAX_XML_TOKEN, 'Invalid XML name');
  const colon = qname.indexOf(':');
  if (colon === -1) return ['', qname];
  check(colon > 0 && colon < qname.length - 1 && qname.indexOf(':', colon + 1) === -1, `Invalid XML name: ${qname}`);
  return [qname.slice(0, colon), qname.slice(colon + 1)];
}

function parseXml(bytes, onOpen, onClose) {
  const text = decodeUtf8(bytes, '3MF XML is not valid UTF-8');
  check(!text.includes('\u0000'), 'Invalid NUL byte in 3MF XML');
  const len = text.length, stack = [];
  const rootNs = Object.assign(Object.create(null), { '': '', xml: XML_NS });
  let i = 0, elements = 0, rootClosed = false;

  const skipSpace = () => { while (i < len && isXmlSpace(text.charCodeAt(i))) i++; };
  const readName = () => {
    const start = i;
    while (i < len && !isNameStop(text.charCodeAt(i))) {
      check(i - start < MAX_XML_TOKEN, '3MF XML name exceeds length limit');
      i++;
    }
    check(i > start, 'Expected XML name');
    return text.slice(start, i);
  };

  while (i < len) {
    const lt = text.indexOf('<', i);
    const chunkEnd = lt === -1 ? len : lt;
    if (chunkEnd > i) {
      const chunk = text.slice(i, chunkEnd);
      if (!stack.length) check(!chunk.trim(), 'Unexpected XML content outside root element');
      else {
        check(!chunk.includes(']]>'), 'Invalid ]]> sequence in XML text');
        decodeXmlEntities(chunk);
      }
      i = chunkEnd;
    }
    if (lt === -1) break;

    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      check(end !== -1, 'Unclosed XML comment');
      const bad = text.indexOf('--', i + 4);
      check(bad === -1 || bad >= end, 'Invalid -- inside XML comment');
      i = end + 3;
      continue;
    }
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      check(end !== -1, 'Unclosed XML processing instruction');
      const body = text.slice(i + 2, end);
      if (/^xml(?:\s|$)/i.test(body)) {
        check(i === 0 && body.startsWith('xml'), 'Invalid XML declaration');
        const enc = body.match(/\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/);
        const encoding = enc && (enc[1] ?? enc[2]);
        check(!encoding || encoding.toLowerCase() === 'utf-8', `Unsupported 3MF XML encoding: ${encoding}`);
      }
      i = end + 2;
      continue;
    }
    if (text.startsWith('<!', i)) {
      if (stack.length && text.startsWith('<![CDATA[', i)) {
        const end = text.indexOf(']]>', i + 9);
        check(end !== -1, 'Unclosed XML CDATA section');
        i = end + 3;
        continue;
      }
      throw Error('DTD and XML entity declarations are not supported');
    }
    if (text.startsWith('</', i)) {
      i += 2;
      const qname = readName();
      skipSpace();
      check(text[i++] === '>', 'Malformed XML closing tag');
      const top = stack.pop();
      check(top && top.qname === qname, `Mismatched XML closing tag: </${qname}>`);
      onClose?.(top);
      if (!stack.length) rootClosed = true;
      continue;
    }

    check(!rootClosed, 'Multiple XML root elements');
    check(++elements <= MAX_XML_ELEMENTS, '3MF XML element count limit exceeded');
    check(stack.length < MAX_XML_DEPTH, '3MF XML nesting depth limit exceeded');

    i++;
    const qname = readName();
    const rawAttrs = [], seenRaw = new Set();
    let selfClosing = false;
    while (true) {
      const before = i;
      skipSpace();
      check(i < len, 'Truncated XML start tag');
      if (text[i] === '>') { i++; break; }
      if (text[i] === '/' && text[i + 1] === '>') { selfClosing = true; i += 2; break; }
      check(i > before, 'Missing whitespace between XML attributes');
      check(rawAttrs.length < MAX_XML_ATTRS, '3MF XML attribute count limit exceeded');

      const attrName = readName();
      check(!seenRaw.has(attrName), `Duplicate XML attribute: ${attrName}`);
      seenRaw.add(attrName);
      skipSpace();
      check(text[i++] === '=', 'Expected = in XML attribute');
      skipSpace();
      const quote = text[i++];
      check(quote === '"' || quote === "'", 'Expected quoted XML attribute value');
      const valStart = i;
      while (i < len && text[i] !== quote) {
        check(text[i] !== '<', 'Unescaped < in XML attribute value');
        check(i - valStart < MAX_XML_TOKEN, '3MF XML attribute exceeds length limit');
        i++;
      }
      check(i < len, 'Unterminated XML attribute value');
      rawAttrs.push([attrName, decodeXmlEntities(text.slice(valStart, i++))]);
    }

    const parentNs = stack.length ? stack[stack.length - 1].nsMap : rootNs;
    let nsMap = parentNs;
    for (const [name, value] of rawAttrs) {
      if (name === 'xmlns' || name.startsWith('xmlns:')) {
        const prefix = name === 'xmlns' ? '' : name.slice(6);
        if (name !== 'xmlns') {
          check(prefix && prefix !== 'xml' && prefix !== 'xmlns' && !prefix.includes(':') && value,
            `Invalid XML namespace declaration: ${name}`);
        }
        if (nsMap === parentNs) nsMap = Object.assign(Object.create(null), parentNs);
        nsMap[prefix] = value;
      }
    }

    const [prefix, local] = splitQName(qname);
    check(!prefix || prefix in nsMap, `Unbound XML prefix: ${prefix}`);
    const ns = prefix ? nsMap[prefix] : nsMap[''];
    const attrs = [], seenExpanded = new Set();
    for (const [name, value] of rawAttrs) {
      if (name === 'xmlns' || name.startsWith('xmlns:')) continue;
      const [ap, al] = splitQName(name);
      check(!ap || ap in nsMap, `Unbound XML attribute prefix: ${ap}`);
      const ans = ap ? nsMap[ap] : '';
      const key = `${ans}\0${al}`;
      check(!seenExpanded.has(key), `Duplicate expanded XML attribute: ${al}`);
      seenExpanded.add(key);
      attrs.push({ ns: ans, local: al, value });
    }

    const frame = { qname, ns, local, nsMap };
    onOpen(frame, attrs);
    if (selfClosing) {
      onClose?.(frame);
      if (!stack.length) rootClosed = true;
    } else {
      stack.push(frame);
    }
  }
  check(elements && !stack.length && rootClosed, 'Empty or truncated 3MF XML');
}

const getAttr = (attrs, local) => attrs.find(a => a.ns === '' && a.local === local)?.value;

function parseNumber(value, label) {
  check(typeof value === 'string', `Missing 3MF ${label}`);
  const s = value.trim();
  check(NUMBER_RE.test(s), `Invalid 3MF ${label}`);
  const n = Number(s);
  check(Number.isFinite(n), `Nonfinite 3MF ${label}`);
  return n;
}

function parseIntAttr(value, regex, label) {
  check(typeof value === 'string', `Missing 3MF ${label}`);
  const s = value.trim();
  check(regex.test(s), `Invalid 3MF ${label}`);
  const n = Number(s);
  check(Number.isSafeInteger(n), `Out-of-range 3MF ${label}`);
  return n;
}

function parseTransform(value) {
  if (value === undefined) return IDENTITY;
  const parts = value.trim().split(/\s+/);
  check(parts.length === 12, 'Invalid 3MF transform matrix');
  return parts.map(part => parseNumber(part, 'transform entry'));
}

// 3MF uses row vectors [x, y, z, 1] * M, so applying A then B yields A * B.
function multiplyMatrix(a, b) {
  const out = new Array(12);
  for (let r = 0; r < 4; r++) {
    const o = r * 3;
    for (let c = 0; c < 3; c++) {
      out[o + c] = a[o] * b[c] + a[o + 1] * b[3 + c] + a[o + 2] * b[6 + c] + (r === 3 ? b[9 + c] : 0);
    }
  }
  return out;
}

const determinant3x3 = m =>
  m[0] * (m[4] * m[8] - m[5] * m[7]) -
  m[1] * (m[3] * m[8] - m[5] * m[6]) +
  m[2] * (m[3] * m[7] - m[4] * m[6]);

function resolveModelPath(relsBytes) {
  let target = null, depth = 0;
  parseXml(relsBytes, (el, attrs) => {
    if (++depth === 1) {
      check(el.ns === RELS_NS && el.local === 'Relationships', 'Invalid 3MF relationships document');
    } else if (depth === 2 && el.ns === RELS_NS && el.local === 'Relationship' && getAttr(attrs, 'Type') === MODEL_REL) {
      const mode = getAttr(attrs, 'TargetMode');
      check(mode === undefined || mode.toLowerCase() === 'internal', 'Unsupported 3MF external model relationship');
      check(target === null, 'Unsupported 3MF multiple primary models');
      const raw = getAttr(attrs, 'Target');
      check(raw && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !/[?#\\]/.test(raw), 'Invalid or external 3MF model target');
      target = validateZipPath(raw.startsWith('/') ? raw.slice(1) : raw, false);
    }
  }, () => { depth--; });
  check(target, 'Missing 3MF primary model relationship');
  return target;
}

function componentPath(attrs) {
  const paths = attrs.filter(a => a.local === 'path');
  if (!paths.length) return null;
  const [{ns, value}] = paths;
  // Production paths name absolute parts inside this ZIP. Never resolve URLs.
  check(paths.length === 1 && ns === PRODUCTION_NS && value.startsWith('/') &&
    /\.model$/i.test(value) && !/[:?#%]/.test(value), 'Unsupported 3MF component path');
  return validateZipPath(value.slice(1)).toLowerCase();
}

function parseModelXml(modelBytes, totals, primary) {
  let unitScale = 1, hasResources = false, hasBuild = false;
  let skipDepth = 0, currentObject = null;
  const objects = new Map(), buildItems = [], path = [];
  const skip = () => { skipDepth = 1; path.pop(); };

  parseXml(modelBytes, (el, attrs) => {
    check(++totals.elements <= MAX_XML_ELEMENTS, '3MF XML element count limit exceeded');
    if (skipDepth > 0) { skipDepth++; return; }
    const parent = path[path.length - 1];
    path.push(el.local);
    const core = el.ns === CORE_NS;

    if (path.length === 1) {
      check(core && el.local === 'model', 'Unsupported or invalid 3MF root model element');
      const req = getAttr(attrs, 'requiredextensions');
      const unsupported = req?.trim().split(/\s+/).filter(prefix => prefix && el.nsMap[prefix] !== PRODUCTION_NS);
      if (unsupported?.length) throw Error('Unsupported 3MF required extensions: ' + unsupported.join(' '));
      const unit = getAttr(attrs, 'unit');
      if (unit !== undefined) {
        check(unit in UNITS, `Unsupported 3MF unit: ${unit}`);
        unitScale = UNITS[unit];
      }
      return;
    }
    if (path.length === 2 && parent === 'model') {
      if (core && el.local === 'resources') { check(!hasResources, 'Duplicate 3MF resources element'); hasResources = true; }
      else if (core && el.local === 'build') { check(!hasBuild, 'Duplicate 3MF build element'); hasBuild = true; }
      else if (core && el.local === 'metadata') skip();
      else throw Error(`Unsupported 3MF model element: ${el.local}`);
      return;
    }
    if (path.length === 3 && parent === 'resources') {
      if (core && el.local === 'object') {
        check(++totals.objects <= MAX_OBJECTS, '3MF object count limit exceeded');
        check(!attrs.some(a => a.local === 'slicestackid' || a.local === 'path'), 'Unsupported 3MF object extension attribute');
        const id = parseIntAttr(getAttr(attrs, 'id'), POS_INT_RE, 'object id');
        check(!objects.has(id), `Duplicate 3MF object id: ${id}`);
        const type = getAttr(attrs, 'type') ?? 'model';
        check(OBJECT_TYPES.has(type), `Invalid 3MF object type: ${type}`);
        currentObject = { id, type, name: getAttr(attrs,'name')?.trim().slice(0,100), mesh: null, components: null };
        objects.set(id, currentObject);
      } else skip(); // Ignore non-geometric resources such as basematerials or color groups.
      return;
    }
    if (path.length === 4 && parent === 'object') {
      if (core && el.local === 'mesh') {
        check(!currentObject.mesh && !currentObject.components, 'Invalid 3MF object with multiple geometry definitions');
        currentObject.mesh = { vertices: [], triangles: [], hasVertices: false, hasTriangles: false };
      } else if (core && el.local === 'components') {
        check(!currentObject.mesh && !currentObject.components, 'Invalid 3MF object with multiple geometry definitions');
        currentObject.components = [];
      } else if (core && el.local === 'metadatagroup') skip();
      else throw Error(`Unsupported 3MF object geometry: ${el.local}`);
      return;
    }
    if (path.length === 5 && parent === 'mesh') {
      if (core && el.local === 'vertices') { check(!currentObject.mesh.hasVertices, 'Duplicate 3MF vertices'); currentObject.mesh.hasVertices = true; }
      else if (core && el.local === 'triangles') { check(!currentObject.mesh.hasTriangles, 'Duplicate 3MF triangles'); currentObject.mesh.hasTriangles = true; }
      else if (el.local === 'trianglesets') skip();
      else throw Error(`Unsupported 3MF mesh extension: ${el.local}`);
      return;
    }
    if (path.length === 6 && parent === 'vertices') {
      check(core && el.local === 'vertex', `Invalid element inside 3MF vertices: ${el.local}`);
      check(++totals.vertices <= MAX_VERTICES, '3MF vertex count limit exceeded');
      currentObject.mesh.vertices.push(
        parseNumber(getAttr(attrs, 'x'), 'vertex x'),
        parseNumber(getAttr(attrs, 'y'), 'vertex y'),
        parseNumber(getAttr(attrs, 'z'), 'vertex z'),
      );
      return;
    }
    if (path.length === 6 && parent === 'triangles') {
      check(core && el.local === 'triangle', `Invalid element inside 3MF triangles: ${el.local}`);
      check(++totals.triangles <= MAX_RESOURCE_TRIANGLES, '3MF resource triangle limit exceeded');
      const v1 = parseIntAttr(getAttr(attrs, 'v1'), INDEX_RE, 'vertex index');
      const v2 = parseIntAttr(getAttr(attrs, 'v2'), INDEX_RE, 'vertex index');
      const v3 = parseIntAttr(getAttr(attrs, 'v3'), INDEX_RE, 'vertex index');
      check(v1 !== v2 && v2 !== v3 && v1 !== v3, 'Degenerate 3MF triangle vertex indices');
      currentObject.mesh.triangles.push(v1, v2, v3);
      return;
    }
    if (path.length === 5 && parent === 'components') {
      check(core && el.local === 'component', `Invalid element inside 3MF components: ${el.local}`);
      currentObject.components.push({
        path: componentPath(attrs),
        objectId: parseIntAttr(getAttr(attrs, 'objectid'), POS_INT_RE, 'component objectid'),
        transform: parseTransform(getAttr(attrs, 'transform')),
      });
      return;
    }
    if (path.length === 3 && parent === 'build') {
      if (core && el.local === 'item') {
        check(++totals.items <= MAX_BUILD_ITEMS, '3MF build item count limit exceeded');
        check(!attrs.some(a => a.local === 'path'), 'Unsupported 3MF external build item path');
        buildItems.push({
          objectId: parseIntAttr(getAttr(attrs, 'objectid'), POS_INT_RE, 'build item objectid'),
          transform: parseTransform(getAttr(attrs, 'transform')),
        });
      } else if (core && el.local === 'metadatagroup') skip();
      else throw Error(`Unsupported element inside 3MF build: ${el.local}`);
      return;
    }
    if (path.length === 4 && parent === 'item' && core && el.local === 'metadatagroup') { skip(); return; }
    throw Error(`Unexpected 3MF element: ${el.local}`);
  }, () => {
    if (skipDepth > 0) { skipDepth--; return; }
    const closed = path.pop();
    if (closed === 'mesh' && currentObject?.mesh) {
      const count = currentObject.mesh.vertices.length / 3;
      for (const idx of currentObject.mesh.triangles) check(idx < count, '3MF triangle vertex index out of range');
    } else if (closed === 'object') {
      currentObject = null;
    }
  });

  check(hasResources && (!primary || hasBuild), '3MF model missing resources or build section');
  return { unitScale, objects, buildItems };
}

function buildGeometry(primary, models, measureOnly, fullDetail) {
  const {unitScale, buildItems} = primary;
  const mesh = meshBuilder(measureOnly, fullDetail);
  const pieces = [];
  let emitted = 0, instances = 0;
  const visiting = new Set();

  function transformVertex(verts, idx, m) {
    const o = idx * 3, x = verts[o], y = verts[o + 1], z = verts[o + 2];
    return [
      (x * m[0] + y * m[3] + z * m[6] + m[9]) * unitScale,
      (x * m[1] + y * m[4] + z * m[7] + m[10]) * unitScale,
      (x * m[2] + y * m[5] + z * m[8] + m[11]) * unitScale,
    ];
  }

  function emitObject(model, objectId, matrix, depth, parentName) {
    check(depth <= MAX_COMPONENT_DEPTH, '3MF component nesting limit exceeded');
    const obj = model.objects.get(objectId);
    check(obj, `Missing 3MF object id: ${objectId}`);
    check(obj.type === 'model' || obj.type === 'surface', `Unsupported 3MF object type: ${obj.type}`);
    check(!visiting.has(obj), 'Circular 3MF component reference');
    visiting.add(obj);
    try {
      // Every expanded branch must eventually emit a triangle. Otherwise
      // repeated empty components can evade the overall triangle budget.
      if (obj.components) {
        check(obj.components.length, 'Empty 3MF component list');
        for (const comp of obj.components) {
          const source = comp.path ? models.get(comp.path) : model;
          emitObject(source, comp.objectId, multiplyMatrix(comp.transform, matrix), depth + 1, obj.name || parentName);
        }
      } else if (obj.mesh) {
        check(obj.mesh.triangles.length, 'Empty 3MF mesh');
        const det = determinant3x3(matrix);
        check(Number.isFinite(det), 'Nonfinite 3MF transform matrix');
        const flip = det < 0, { vertices, triangles: indices } = obj.mesh;
        check(++instances <= MAX_BUILD_ITEMS, '3MF instance limit exceeded');
        emitted += indices.length / 3;
        check(emitted <= MAX_TRIANGLES, '3MF expanded triangle limit exceeded');
        pieces.push({count:indices.length/3,name:obj.name || parentName});
        for (let i = 0; i < indices.length; i += 3) {
          const p0 = transformVertex(vertices, indices[i], matrix);
          const p1 = transformVertex(vertices, indices[i + 1], matrix);
          const p2 = transformVertex(vertices, indices[i + 2], matrix);
          mesh.add(flip ? [p0, p2, p1] : [p0, p1, p2]);
        }
      } else {
        throw Error('3MF object contains neither mesh nor components');
      }
    } finally {
      visiting.delete(obj);
    }
  }

  for (const item of buildItems) emitObject(primary, item.objectId, item.transform, 0);
  check(emitted, '3MF contains no build geometry');
  const result = {...mesh.finish(), buildItems:buildItems.length};
  if (fullDetail && pieces.length>1) result.pieces=pieces;
  return result;
}

export async function parse3MF(file, measureOnly = false, fullDetail = false) {
  check(file instanceof Blob && typeof file.size === 'number' && typeof file.slice === 'function', 'Expected a 3MF File');
  checkModelSize(file.size, measureOnly);

  const { entries, cdOffset } = await readZipDirectory(file);
  const find = path => entries.get(path.toLowerCase());
  const rels = find('_rels/.rels');
  const modelPath = rels ? resolveModelPath(await extractEntry(file, rels, cdOffset, MAX_RELS_BYTES)) : '3D/3dmodel.model';
  // Each model has its own object IDs. Read referenced parts once, sharing
  // the same resource limits, and use only the primary model's build items.
  const models = new Map();
  const totals = {objects:0, items:0, vertices:0, triangles:0, elements:0};
  let remaining = MAX_MODEL_BYTES;
  const primaryPath = modelPath.toLowerCase();
  const pending = new Set([primaryPath]);
  for (const path of pending) {
    const entry = find(path);
    check(entry, `Missing 3MF model file: ${path}`);
    check(entry.uncompSize <= remaining, '3MF model XML size limit: 50 MiB after decompression');
    const bytes = await extractEntry(file, entry, cdOffset, remaining);
    remaining -= bytes.byteLength;
    const model = parseModelXml(bytes, totals, path === primaryPath);
    models.set(path, model);
    for (const obj of model.objects.values()) {
      for (const component of obj.components || []) {
        if (component.path) pending.add(component.path);
      }
    }
  }
  const primary = models.get(primaryPath);
  for (const model of models.values()) {
    check(model.unitScale === primary.unitScale, 'Unsupported mixed 3MF model units');
  }
  return buildGeometry(primary, models, measureOnly, fullDetail);
}
