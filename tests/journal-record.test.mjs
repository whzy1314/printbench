import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  newAttemptID, attemptDefaults, safeAttachmentName, appendAttachments,
  buildAttemptSpec, verifyAttemptRecord,
} from '../web/journal.mjs';

test('newAttemptID produces valid unique PrintBench identifiers', () => {
  const first = newAttemptID(new Date('2026-12-29T11:51:09Z'));
  const second = newAttemptID(new Date('2026-12-29T11:51:09Z'));
  assert.match(first, /^print-20261229-115109-[a-f0-9]{8}$/);
  assert.match(second, /^[a-z0-9][a-z0-9-]{0,63}$/);
  assert.notEqual(first, second);
});

test('attemptDefaults reuses selected printer, material and settings only', () => {
  const empty = attemptDefaults(undefined, 'Prusa MK4');
  assert.deepEqual(empty, {printer: 'Prusa MK4', material: '', layer_height_mm: '', infill_percent: ''});

  const report = {
    id: 'first',
    printer: 'Bambu A1',
    material: 'PETG',
    layer_height_mm: 0.16,
    infill_percent: 0,
    result: 'failed',
    feedback: 'Warped corner',
    attachments: [{name: 'photo.jpg', bytes: 10, sha256: '0'.repeat(64)}],
  };
  const reused = attemptDefaults(report, 'Prusa MK4');
  assert.deepEqual(reused, {
    printer: 'Bambu A1',
    material: 'PETG',
    layer_height_mm: 0.16,
    infill_percent: 0,
  });
  assert.equal('result' in reused, false);
  assert.equal('feedback' in reused, false);
  assert.equal('attachments' in reused, false);
});

test('safeAttachmentName and appendAttachments normalize unsafe names, deduplicate camera photos and preserve limits', () => {
  const used = new Set();
  const next = (raw, type = '') => {
    const name = safeAttachmentName(raw, used, type);
    used.add(name);
    return name;
  };
  assert.equal(next('fit.png', 'image/png'), 'fit.png');
  assert.equal(next('image.jpg', 'image/jpeg'), 'image.jpg');
  assert.equal(next('image.jpg', 'image/jpeg'), 'image-2.jpg');
  assert.equal(next('../dir/My Photo (1).JPG', 'image/jpeg'), 'My-Photo-1.JPG');
  assert.equal(next('照片.png', 'image/png'), 'photo.png');
  assert.equal(next('manifest.json', 'application/json'), 'manifest-2.json');
  assert.equal(next('camera', 'image/jpeg'), 'camera.jpg');
  const longA = next('a'.repeat(130) + '.jpeg', 'image/jpeg');
  const longB = next('a'.repeat(130) + '.jpeg', 'image/jpeg');
  assert.equal(longA.length, 120);
  assert.equal(longB.length, 120);
  assert.ok(longA.endsWith('.jpeg') && longB.endsWith('-2.jpeg'));

  const batch1 = appendAttachments([], [
    new File(['a'], 'image.jpg', {type: 'image/jpeg'}),
    new File(['b'], 'Photo (1).png', {type: 'image/png'}),
  ]);
  const batch2 = appendAttachments(batch1, [
    new File(['c'], 'image.jpg', {type: 'image/jpeg'}),
    new File(['d'], 'manifest.json', {type: 'application/json'}),
  ]);
  assert.deepEqual(batch2.map(f => f.name), ['image.jpg', 'Photo-1.png', 'image-2.jpg', 'manifest-2.json']);
  assert.throws(() => appendAttachments(batch2, Array.from({length: 97}, (_, i) => new File(['x'], `p${i}.jpg`))), /100/);
});

test('buildAttemptSpec validates fields, preserves zero infill, omits empty optionals and verifies record identity', () => {
  assert.throws(() => buildAttemptSpec({id: 'a1', result: null, printer: 'A1', material: 'PLA', feedback: 'ok'}), /passed or failed/);
  assert.throws(() => buildAttemptSpec({id: 'a1', result: 'passed', printer: ' ', material: 'PLA', feedback: 'ok'}), /printer/);
  assert.throws(() => buildAttemptSpec({id: 'a1', result: 'passed', printer: 'A1', material: 'PLA', feedback: 'ok', layerHeight: '0'}), /Layer height/);
  assert.throws(() => buildAttemptSpec({id: 'a1', result: 'passed', printer: 'A1', material: 'PLA', feedback: 'ok', infill: '101'}), /Infill/);

  const minimal = buildAttemptSpec({
    id: 'print-1',
    result: 'passed',
    printer: ' Prusa MK4 ',
    material: ' PLA ',
    feedback: ' Clean fit ',
    layerHeight: '',
    infill: '',
  });
  assert.deepEqual(minimal.spec, {
    id: 'print-1',
    printer: 'Prusa MK4',
    material: 'PLA',
    result: 'passed',
    feedback: 'Clean fit',
    attachments: [],
  });
  assert.equal('layer_height_mm' in minimal.spec, false);
  assert.equal('infill_percent' in minimal.spec, false);

  const file = new File(['x'], 'fit.png', {type: 'image/png'});
  const full = buildAttemptSpec({
    id: 'print-2',
    result: 'failed',
    printer: 'Bambu A1',
    material: 'PETG',
    feedback: 'Layer shift',
    layerHeight: '0.2',
    infill: '0',
    files: [file],
  });
  assert.deepEqual(full.spec, {
    id: 'print-2',
    printer: 'Bambu A1',
    material: 'PETG',
    result: 'failed',
    feedback: 'Layer shift',
    attachments: ['fit.png'],
    layer_height_mm: 0.2,
    infill_percent: 0,
  });

  const project = {id: 'box', revision: 'r1'};
  const ok = {project: 'box', revision: 'r1', id: 'print-2', result: 'failed', attachments: [{name: 'fit.png'}]};
  assert.equal(verifyAttemptRecord(ok, project, full.spec), true);
  assert.equal(verifyAttemptRecord({...ok, revision: 'r2'}, project, full.spec), false);
  assert.equal(verifyAttemptRecord({...ok, id: 'other'}, project, full.spec), false);
  assert.equal(verifyAttemptRecord({...ok, attachments: []}, project, full.spec), false);
});
