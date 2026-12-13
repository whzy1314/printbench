// Chromium browser test suite for web/three-mf.mjs.
// Run with: NODE_PATH=... node --test tests/browser/three-mf.test.cjs
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { deflateRawSync } = require('node:zlib');
const { chromium } = require('playwright');

const ROOT = join(__dirname, '..', '..');
const THREE_MF_PATH = join(ROOT, 'web', 'three-mf.mjs');
const VIEWER_PATH = join(ROOT, 'web', 'viewer.mjs');
const GEOMETRY_PATH = join(ROOT, 'web', 'geometry.mjs');
const ORIGIN = 'http://127.0.0.1:4173';
const CORE_NS = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const MODEL_REL = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel';

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let b = 0; b < 8; b++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0);
  return i;
});

function crc32(buf) {
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]) & 255];
  return (~crc) >>> 0;
}

function buildZip(entries, options = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const method = entry.method ?? 0;
    const compressed = entry.compressed !== undefined
      ? (Buffer.isBuffer(entry.compressed) ? entry.compressed : Buffer.from(entry.compressed))
      : method === 8 ? deflateRawSync(raw) : raw;
    const crc = entry.crc ?? crc32(raw);
    const uncompSize = entry.uncompSize ?? raw.length;
    const compSize = entry.compSize ?? compressed.length;
    const flags = entry.flags ?? (entry.dataDescriptor ? 0x0008 : 0);
    const localExtra = Buffer.from(entry.localExtra || '');
    const centralExtra = Buffer.from(entry.centralExtra || '');
    const comment = Buffer.from(entry.comment || '');

    const local = Buffer.alloc(30 + nameBytes.length + localExtra.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(entry.dataDescriptor ? 0 : crc, 14);
    local.writeUInt32LE(entry.dataDescriptor ? 0 : compSize, 18);
    local.writeUInt32LE(entry.dataDescriptor ? 0 : uncompSize, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    nameBytes.copy(local, 30);
    localExtra.copy(local, 30 + nameBytes.length);

    locals.push(local, compressed);
    let ddLen = 0;
    if (entry.dataDescriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(compSize, 8);
      dd.writeUInt32LE(uncompSize, 12);
      locals.push(dd);
      ddLen = 16;
    }

    const central = Buffer.alloc(46 + nameBytes.length + centralExtra.length + comment.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compSize, 20);
    central.writeUInt32LE(uncompSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt16LE(comment.length, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(entry.localOffset ?? offset, 42);
    nameBytes.copy(central, 46);
    centralExtra.copy(central, 46 + nameBytes.length);
    comment.copy(central, 46 + nameBytes.length + centralExtra.length);
    centrals.push(central);

    offset += local.length + compressed.length + ddLen;
  }

  const cd = Buffer.concat(centrals);
  const zipComment = Buffer.from(options.comment || '');
  const eocd = Buffer.alloc(22 + zipComment.length);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.disk ?? 0, 4);
  eocd.writeUInt16LE(options.cdDisk ?? 0, 6);
  eocd.writeUInt16LE(options.diskEntries ?? entries.length, 8);
  eocd.writeUInt16LE(options.totalEntries ?? entries.length, 10);
  eocd.writeUInt32LE(options.cdSize ?? cd.length, 12);
  eocd.writeUInt32LE(options.cdOffset ?? offset, 16);
  eocd.writeUInt16LE(zipComment.length, 20);
  zipComment.copy(eocd, 22);

  return Buffer.concat([...locals, cd, eocd]);
}

function relsXml(target = '/3D/3dmodel.model', extra = '') {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${RELS_NS}">
  <Relationship Target="${target}" Id="rel0" Type="${MODEL_REL}" ${extra}/>
</Relationships>`;
}

function tetraModelXml({ unit, transform, attrs = '', extraResources = '', extraBuild = '' } = {}) {
  const unitAttr = unit ? ` unit="${unit}"` : '';
  const transformAttr = transform ? ` transform="${transform}"` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<model${unitAttr} xmlns="${CORE_NS}"${attrs}>
  <resources>
    <object id="1" type="model">
      <mesh>
        <vertices>
          <vertex x="0" y="0" z="0" />
          <vertex x="20" y="0" z="0" />
          <vertex x="0" y="12" z="0" />
          <vertex x="0" y="0" z="8" />
        </vertices>
        <triangles>
          <triangle v1="0" v2="2" v3="1" />
          <triangle v1="0" v2="1" v3="3" />
          <triangle v1="0" v2="3" v3="2" />
          <triangle v1="1" v2="2" v3="3" />
        </triangles>
      </mesh>
    </object>${extraResources}
  </resources>
  <build>
    <item objectid="1"${transformAttr} />${extraBuild}
  </build>
</model>`;
}

function closeTo(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `index ${i}: ${actual[i]} vs ${expected[i]}`);
  }
}

let browser;
let page;
let pageErrors;
let badRequests;

async function parseInBrowser(bytes, name = 'model.3mf') {
  const data = Array.from(bytes);
  return page.evaluate(async ({ data, name }) => {
    const beforeHead = document.head.innerHTML;
    const beforeBody = document.body.innerHTML;
    const { parse3MF } = await import('/three-mf.mjs');
    const file = new File([new Uint8Array(data)], name, { type: 'model/3mf' });
    try {
      const mesh = await parse3MF(file);
      return {
        ok: true,
        mesh,
        domUnchanged: document.head.innerHTML === beforeHead && document.body.innerHTML === beforeBody,
      };
    } catch (err) {
      return {
        ok: false,
        message: err && err.message ? err.message : String(err),
        domUnchanged: document.head.innerHTML === beforeHead && document.body.innerHTML === beforeBody,
      };
    }
  }, { data, name });
}

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
  page.setDefaultTimeout(10000);
  pageErrors = [];
  badRequests = [];

  page.on('pageerror', e => pageErrors.push(e.message));
  page.on('request', req => {
    const u = new URL(req.url());
    const allowed = new Set(['/', '/three-mf.mjs', '/viewer.mjs', '/geometry.mjs']);
    if (u.origin !== ORIGIN || req.method() !== 'GET' || !allowed.has(u.pathname)) {
      badRequests.push(`${req.method()} ${req.url()}`);
    }
  });

  await page.route(`${ORIGIN}/**`, async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: {
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; connect-src 'none'",
        },
        body: '<!doctype html><html><head><meta charset="utf-8"></head><body><input id="picker" type="file"></body></html>',
      });
      return;
    }
    const map = {
      '/three-mf.mjs': THREE_MF_PATH,
      '/viewer.mjs': VIEWER_PATH,
      '/geometry.mjs': GEOMETRY_PATH,
    };
    const filePath = map[pathname];
    if (!filePath || !fs.existsSync(filePath)) {
      await route.fulfill({ status: 404, body: 'Not found' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'text/javascript; charset=utf-8',
      body: fs.readFileSync(filePath),
    });
  });

  await page.goto(`${ORIGIN}/`);
});

after(async () => {
  if (browser) await browser.close();
  assert.deepEqual(pageErrors, [], 'No page errors allowed');
  assert.deepEqual(badRequests, [], 'No unexpected or external requests allowed');
});

test('parses stored 3MF ZIP, matches STL mesh shape, works with viewer/geometry, and leaves DOM untouched', async () => {
  const zip = buildZip([
    { name: '_rels/.rels', data: relsXml(), method: 0 },
    { name: '3D/3dmodel.model', data: tetraModelXml(), method: 0 },
  ]);

  const res = await parseInBrowser(zip);
  assert.equal(res.ok, true, res.message);
  assert.equal(res.domUnchanged, true);
  assert.equal(res.mesh.triangles.length, 4);
  closeTo(res.mesh.dimensions, [20, 12, 8]);
  closeTo(res.mesh.center, [10, 6, 4]);

  const compat = await page.evaluate(async data => {
    const { parse3MF } = await import('/three-mf.mjs');
    const { projectTriangles, VIEWS } = await import('/viewer.mjs');
    const { checkMesh } = await import('/geometry.mjs');
    const mesh = await parse3MF(new File([new Uint8Array(data)], 'tetra.3mf'));
    const projected = projectTriangles(mesh, ...VIEWS.Isometric, 1, 400, 300);
    const topology = checkMesh(mesh);
    return { projectedCount: projected.length, topology };
  }, Array.from(zip));

  assert.ok(compat.projectedCount > 0 && compat.projectedCount <= 4);
  assert.ok(Math.abs(compat.topology.volume - (20 * 12 * 8) / 6) < 1e-6);
});

test('parses deflated 3MF with data descriptors, extra fields, ZIP comment, and file input picker', async t => {
  const zip = buildZip([
    { name: '_rels/', data: '', method: 0 },
    { name: '3D/', data: '', method: 0 },
    { name: '_rels/.rels', data: relsXml('/3D/custom.model'), method: 8, dataDescriptor: true },
    {
      name: '3d/Custom.Model',
      data: '\uFEFF' + tetraModelXml(),
      method: 8,
      dataDescriptor: true,
      localExtra: Buffer.from([0x55, 0x54, 0x00, 0x00]),
      centralExtra: Buffer.from([0x55, 0x54, 0x02, 0x00, 0x01, 0x02]),
    },
  ], { comment: 'Exported by PrintBench test' });

  const dir = fs.mkdtempSync(join(tmpdir(), 'printbench-3mf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'picked.3mf');
  fs.writeFileSync(filePath, zip);

  await page.locator('#picker').setInputFiles(filePath);
  const res = await page.evaluate(async () => {
    const { parse3MF } = await import('/three-mf.mjs');
    const file = document.getElementById('picker').files[0];
    return parse3MF(file);
  });

  assert.equal(res.triangles.length, 4);
  closeTo(res.dimensions, [20, 12, 8]);
  closeTo(res.center, [10, 6, 4]);
});

test('converts all 3MF core units to millimeters and falls back to 3D/3dmodel.model without _rels/.rels', async () => {
  const unitFactors = [
    ['micron', 0.001],
    ['millimeter', 1],
    ['centimeter', 10],
    ['meter', 1000],
    ['inch', 25.4],
    ['foot', 304.8],
  ];

  for (const [unit, factor] of unitFactors) {
    const zip = buildZip([
      { name: '3D/3dmodel.model', data: tetraModelXml({ unit }), method: 8 },
    ]);
    const res = await parseInBrowser(zip, `unit-${unit}.3mf`);
    assert.equal(res.ok, true, `${unit}: ${res.message}`);
    closeTo(res.mesh.dimensions, [20 * factor, 12 * factor, 8 * factor], 1e-4);
    closeTo(res.mesh.center, [10 * factor, 6 * factor, 4 * factor], 1e-4);
  }

  const badUnitZip = buildZip([
    { name: '3D/3dmodel.model', data: tetraModelXml({ unit: 'parsec' }), method: 0 },
  ]);
  const badRes = await parseInBrowser(badUnitZip);
  assert.equal(badRes.ok, false);
  assert.match(badRes.message, /unit/i);
});

test('applies build item transforms, nested component transforms, reflections, namespaces, and ignores unreferenced objects', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- comment with <ignored/> tags -->
<m:model unit="millimeter" xml:lang="en-US" xmlns:m="${CORE_NS}">
  <m:metadata name="Title">Assembly &amp; &#x41; Test</m:metadata>
  <m:resources>
    <m:basematerials id="99"><m:base name="PLA" displaycolor="#2FCAAE" /></m:basematerials>
    <m:object id="1" type="model">
      <m:metadatagroup><m:metadata name="Part">Base</m:metadata></m:metadatagroup>
      <m:mesh>
        <m:vertices>
          <m:vertex x="0" y="0" z="0" />
          <m:vertex x="10" y="0" z="0" />
          <m:vertex x="0" y="6" z="0" />
          <m:vertex x="0" y="0" z="4" />
        </m:vertices>
        <m:triangles>
          <m:triangle v1="0" v2="2" v3="1" />
          <m:triangle v1="0" v2="1" v3="3" />
          <m:triangle v1="0" v2="3" v3="2" />
          <m:triangle v1="1" v2="2" v3="3" />
        </m:triangles>
      </m:mesh>
    </m:object>
    <m:object id="2" type="model">
      <m:components>
        <!-- Translate +5 in X, then parent item scales X by 2 -> translated to +10..+30 -->
        <m:component objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0" />
      </m:components>
    </m:object>
    <!-- Unreferenced giant object must NOT affect bounds -->
    <m:object id="3" type="model">
      <m:mesh>
        <m:vertices>
          <m:vertex x="0" y="0" z="0" />
          <m:vertex x="9999" y="0" z="0" />
          <m:vertex x="0" y="9999" z="0" />
        </m:vertices>
        <m:triangles>
          <m:triangle v1="0" v2="1" v3="2" />
        </m:triangles>
      </m:mesh>
    </m:object>
  </m:resources>
  <m:build>
    <m:item objectid="2" transform="2 0 0 0 1 0 0 0 1 0 10 0">
      <m:metadatagroup><m:metadata name="Plate">1</m:metadata></m:metadatagroup>
    </m:item>
  </m:build>
</m:model>`;

  const res = await parseInBrowser(buildZip([{ name: '3D/3dmodel.model', data: xml, method: 8 }]));
  assert.equal(res.ok, true, res.message);
  assert.equal(res.mesh.triangles.length, 4);
  // x: [5..15]*2 = [10..30], y: [0..6]+10 = [10..16], z: [0..4]
  closeTo(res.mesh.dimensions, [20, 6, 4]);
  closeTo(res.mesh.center, [20, 13, 2]);

  // Reflection (negative determinant) must flip triangle winding to keep outward normals & watertight volume.
  const mirroredZip = buildZip([
    { name: '3D/3dmodel.model', data: tetraModelXml({ transform: '-1 0 0 0 1 0 0 0 1 20 0 0' }), method: 0 },
  ]);
  const mirroredCheck = await page.evaluate(async data => {
    const { parse3MF } = await import('/three-mf.mjs');
    const { checkMesh } = await import('/geometry.mjs');
    const mesh = await parse3MF(new File([new Uint8Array(data)], 'mirror.3mf'));
    return { mesh, topology: checkMesh(mesh) };
  }, Array.from(mirroredZip));

  closeTo(mirroredCheck.mesh.dimensions, [20, 12, 8]);
  closeTo(mirroredCheck.mesh.center, [10, 6, 4]);
  assert.ok(Math.abs(mirroredCheck.topology.volume - (20 * 12 * 8) / 6) < 1e-6);
});

test('rejects DTD, entities, external resources, and excessive XML complexity', async () => {
  const cases = [
    [
      'DOCTYPE in model',
      buildZip([{ name: '3D/3dmodel.model', data: `<!DOCTYPE model [<!ENTITY a "1">]>${tetraModelXml()}` }]),
    ],
    [
      'DOCTYPE in rels',
      buildZip([
        { name: '_rels/.rels', data: `<!DOCTYPE Relationships>${relsXml()}` },
        { name: '3D/3dmodel.model', data: tetraModelXml() },
      ]),
    ],
    [
      'unknown entity reference',
      buildZip([{ name: '3D/3dmodel.model', data: tetraModelXml().replace('x="20"', 'x="&ext;"') }]),
    ],
    [
      'external relationship TargetMode',
      buildZip([
        { name: '_rels/.rels', data: relsXml('https://example.com/model.model', 'TargetMode="External"') },
        { name: '3D/3dmodel.model', data: tetraModelXml() },
      ]),
    ],
    [
      'deep XML nesting',
      buildZip([{
        name: '3D/3dmodel.model',
        data: `<model xmlns="${CORE_NS}">${'<a>'.repeat(100)}${'</a>'.repeat(100)}</model>`,
      }]),
    ],
    [
      'excessive XML element count',
      buildZip([{
        name: '3D/3dmodel.model',
        data: `<model xmlns="${CORE_NS}">${'<metadata/>'.repeat(1000005)}</model>`,
        method: 8,
      }]),
    ],
    [
      'malformed mismatched tags',
      buildZip([{ name: '3D/3dmodel.model', data: `<model xmlns="${CORE_NS}"><resources></build></model>` }]),
    ],
    [
      'duplicate XML attribute',
      buildZip([{ name: '3D/3dmodel.model', data: tetraModelXml().replace('x="20"', 'x="20" x="30"') }]),
    ],
  ];

  for (const [label, zip] of cases) {
    const res = await parseInBrowser(zip);
    assert.equal(res.ok, false, `Expected rejection for ${label}`);
  }
});

test('rejects oversized inputs, ZIP bombs, corrupted ZIPs, unsupported ZIP features, and unsafe paths', async () => {
  // 50 MiB + 1 byte File (constructed in browser without transferring 50 MiB over IPC)
  const oversized = await page.evaluate(async () => {
    const { parse3MF } = await import('/three-mf.mjs');
    const blob = new Blob([new Uint8Array(1024 * 1024)]);
    const parts = Array.from({ length: 50 }, () => blob);
    parts.push(new Uint8Array([1]));
    const file = new File(parts, 'huge.3mf');
    try {
      await parse3MF(file);
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  });
  assert.equal(oversized.ok, false);
  assert.match(oversized.message, /50 MiB/i);

  // Decompression bomb: 51 MiB of zeros compresses to ~51 KiB, with a lying small uncompSize header too.
  const bombPayload = Buffer.alloc(51 * 1024 * 1024, 0x20);
  const bombCompressed = deflateRawSync(bombPayload);
  const bombHonest = buildZip([{ name: '3D/3dmodel.model', data: bombPayload, compressed: bombCompressed, method: 8 }]);
  const bombLying = buildZip([{
    name: '3D/3dmodel.model',
    data: Buffer.from('tiny'),
    compressed: bombCompressed,
    uncompSize: 4,
    method: 8,
  }]);

  const validZip = buildZip([{ name: '3D/3dmodel.model', data: tetraModelXml(), method: 8 }]);
  const cases = [
    ['bomb honest header', bombHonest],
    ['bomb lying header', bombLying],
    ['non-ZIP STL text', Buffer.from('solid x\nendsolid x\n')],
    ['truncated ZIP', validZip.subarray(0, validZip.length - 10)],
    ['CRC mismatch', buildZip([{ name: '3D/3dmodel.model', data: tetraModelXml(), crc: 0x12345678, method: 0 }])],
    ['corrupt deflate stream', buildZip([{ name: '3D/3dmodel.model', data: 'abc', compressed: Buffer.from([0xff, 0xff, 0xff]), method: 8 }])],
    ['unsupported compression method 14', buildZip([{ name: '3D/3dmodel.model', data: tetraModelXml(), method: 14 }])],
    ['encrypted entry', buildZip([{ name: '3D/3dmodel.model', data: tetraModelXml(), flags: 0x0001 }])],
    ['ZIP64 EOCD marker', buildZip([{ name: '3D/3dmodel.model', data: tetraModelXml() }], { totalEntries: 0xffff })],
    ['unsafe path traversal', buildZip([{ name: '../3D/3dmodel.model', data: tetraModelXml() }])],
  ];

  for (const [label, zip] of cases) {
    const res = await parseInBrowser(zip);
    assert.equal(res.ok, false, `Expected rejection for ${label}`);
  }
});

test('rejects unsupported 3MF extensions, circular components, triangle limit bombs, and invalid geometry', async () => {
  // Exponential component instancing bomb: 2^17 = 131,072 copies of a 4-triangle mesh
  let chainObjects = '';
  for (let i = 2; i <= 18; i++) {
    chainObjects += `<object id="${i}" type="model"><components><component objectid="${i - 1}"/><component objectid="${i - 1}"/></components></object>`;
  }
  const instancingBombXml = `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="${CORE_NS}">
  <resources>
    <object id="1" type="model"><mesh>
      <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
      <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
    </mesh></object>
    ${chainObjects}
  </resources>
  <build><item objectid="18"/></build>
</model>`;

  // Direct 650,001 triangles
  const overLimitTris = '<triangle v1="0" v2="1" v3="2"/>'.repeat(650001);
  const overLimitXml = `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="${CORE_NS}">
  <resources><object id="1" type="model"><mesh>
    <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
    <triangles>${overLimitTris}</triangles>
  </mesh></object></resources>
  <build><item objectid="1"/></build>
</model>`;

  const cases = [
    [
      'unknown required extension alongside Production',
      tetraModelXml({ attrs: ' requiredextensions="p custom" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" xmlns:custom="urn:unknown"' }),
    ],
    [
      'external component p:path',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="${CORE_NS}" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <resources>
    <object id="2" type="model"><components><component p:path="/3D/Objects/part.model" objectid="1"/></components></object>
  </resources>
  <build><item objectid="2"/></build>
</model>`,
    ],
    [
      'external build item p:path',
      tetraModelXml({
        attrs: ' xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"',
        extraBuild: '<item p:path="/3D/Objects/part.model" objectid="1"/>',
      }),
    ],
    [
      'object slicestackid extension',
      tetraModelXml({ attrs: ' xmlns:s="http://schemas.microsoft.com/3dmanufacturing/slice/2015/07"' })
        .replace('<object id="1" type="model">', '<object id="1" type="model" s:slicestackid="5">'),
    ],
    [
      'excessive component nesting depth',
      (() => {
        let objs = '';
        for (let i = 2; i <= 36; i++) {
          objs += `<object id="${i}" type="model"><components><component objectid="${i - 1}"/></components></object>`;
        }
        return `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="${CORE_NS}">
  <resources>
    <object id="1" type="model"><mesh>
      <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
      <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
    </mesh></object>
    ${objs}
  </resources>
  <build><item objectid="36"/></build>
</model>`;
      })(),
    ],
    [
      'beamlattice extension geometry',
      tetraModelXml().replace('</triangles>', '</triangles><b:beamlattice xmlns:b="http://schemas.microsoft.com/3dmanufacturing/beamlattice/2017/02" minlength="1" radius="1"><b:beams/></b:beamlattice>'),
    ],
    [
      'non-model object type="other" in build',
      tetraModelXml().replace('type="model"', 'type="other"'),
    ],
    [
      'non-model object type="support" in build',
      tetraModelXml().replace('type="model"', 'type="support"'),
    ],
    [
      'circular component reference',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="${CORE_NS}">
  <resources>
    <object id="1"><components><component objectid="2"/></components></object>
    <object id="2"><components><component objectid="1"/></components></object>
  </resources>
  <build><item objectid="1"/></build>
</model>`,
    ],
    ['exponential instancing > 10k mesh instances', instancingBombXml],
    ['direct 650,001 triangles', overLimitXml],
    ['non-finite coordinate NaN', tetraModelXml().replace('x="20"', 'x="NaN"')],
    ['overflow coordinate under meter unit', tetraModelXml({ unit: 'meter' }).replace('x="20"', 'x="1e307"')],
    ['invalid transform length', tetraModelXml({ transform: '1 0 0 0 1 0' })],
    ['out-of-range vertex index', tetraModelXml().replace('v3="3"', 'v3="9"')],
    ['degenerate duplicate triangle indices', tetraModelXml().replace('v3="1"', 'v3="2"')],
    ['empty build', tetraModelXml().replace(/<item[^>]*\/>/, '')],
    ['collapsed zero bounds', tetraModelXml({ transform: '0 0 0 0 0 0 0 0 0 5 5 5' })],
  ];

  for (const [label, xml] of cases) {
    const res = await parseInBrowser(buildZip([{ name: '3D/3dmodel.model', data: xml, method: 8 }]));
    assert.equal(res.ok, false, `Expected rejection for ${label}`);
  }

  // Non-File input rejects cleanly
  const nonFile = await page.evaluate(async () => {
    const { parse3MF } = await import('/three-mf.mjs');
    try {
      await parse3MF(new ArrayBuffer(10));
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  });
  assert.equal(nonFile.ok, false);
});

test('rejects empty build objects even when another item supplies valid triangles', async () => {
  for (const geometry of ['<components/>', '<mesh><vertices/><triangles/></mesh>']) {
    const data = tetraModelXml({
      extraResources: '<object id="2">' + geometry + '</object>',
      extraBuild: '<item objectid="2"/>',
    });
    const result = await parseInBrowser(buildZip([{name:'3D/3dmodel.model', data}]));
    assert.equal(result.ok, false, geometry);
  }
});

const PRODUCTION_NS = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
function assemblyXml(paths, prefix = 'p') {
  const components = paths.map((path, index) =>
    `<component ${prefix}:path="${path}" objectid="1" transform="1 0 0 0 1 0 0 0 1 ${index * 30} 0 0"/>`);
  return `<model xmlns="${CORE_NS}" xmlns:${prefix}="${PRODUCTION_NS}" requiredextensions="${prefix}">
    <resources><object id="1"><components>${components.join('')}</components></object></resources>
    <build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 4 5 6"/></build>
  </model>`;
}

const partXml = tetraModelXml({attrs:` xmlns:p="${PRODUCTION_NS}" requiredextensions="p"`})
  .replace(/<build>[\s\S]*<\/build>/, '<build/>');

test('Production assemblies resolve bundled meshes by document and ID, then apply both transforms', async () => {
  const paths = ['/3D/Objects/a.model','/3D/Objects/b.model','/3D/Objects/a.model'];
  for (const prefix of ['p', 'prod']) {
    const result = await parseInBrowser(buildZip([
      {name:'_rels/.rels', data:relsXml()},
      {name:'3D/3dmodel.model', data:assemblyXml(paths, prefix), method:8},
      {name:'3D/Objects/a.model', data:partXml, method:8},
      {name:'3D/Objects/b.model', data:partXml.replace('z="8"', 'z="22"')},
    ]));
    assert.ok(result.ok, result.message);
    assert.equal(result.mesh.triangles.length, 12);
    closeTo(result.mesh.dimensions, [80,12,22]);
    closeTo(result.mesh.center, [44,11,17]);
    closeTo(result.mesh.triangles[4][0], [34,5,6]);
  }
});

test('Production references reject unsafe targets, missing objects, cycles, mixed units and unknown namespaces', async () => {
  const target = '/3D/Objects/a.model';
  const root = assemblyXml([target]);
  const cases = [
    [assemblyXml(['https://example.com/model.model']), partXml],
    [assemblyXml(['//example.com/model.model']), partXml],
    [assemblyXml(['/3D/../3D/Objects/a.model']), partXml],
    [assemblyXml(['/3D/Objects/missing.model']), partXml],
    [root, partXml.replace('id="1"', 'id="2"')],
    [root, assemblyXml(['/3D/3dmodel.model'])],
    [root.replace(PRODUCTION_NS, 'urn:unknown'), partXml],
    [root.replace('p:path=', 'bad:path=').replace('<model ', '<model xmlns:bad="urn:unknown" '), partXml],
    [root, partXml.replace(PRODUCTION_NS, 'urn:unknown')],
    [root, partXml.replace('<model ', '<model unit="inch" ')],
  ];
  for (const [data,part] of cases) {
    const result = await parseInBrowser(buildZip([
      {name:'3D/3dmodel.model', data},
      {name:'3D/Objects/a.model', data:part},
    ]));
    assert.equal(result.ok, false, data);
  }
});

test('Production model XML shares one decompression limit across the archive', async () => {
  const padding = ' '.repeat(25 * 1024 * 1024);
  const result = await parseInBrowser(buildZip([
    {name:'3D/3dmodel.model', data:assemblyXml(['/3D/a.model','/3D/b.model'])},
    {name:'3D/a.model', data:partXml + padding, method:8},
    {name:'3D/b.model', data:partXml + padding, method:8},
  ]));
  assert.equal(result.ok, false);
  assert.match(result.message, /size limit/i);
});

test('Production components can omit build while the primary model still needs it', async () => {
  const resources = partXml.replace('<build/>', '');
  const result = await parseInBrowser(buildZip([
    {name:'3D/3dmodel.model', data:assemblyXml(['/3D/a.model'])},
    {name:'3D/a.model', data:resources},
  ]));
  assert.ok(result.ok, result.message);
  closeTo(result.mesh.dimensions, [20,12,8]);
  const missing = await parseInBrowser(buildZip([{name:'3D/3dmodel.model', data:resources}]));
  assert.equal(missing.ok, false);
  assert.match(missing.message, /build/);
});
