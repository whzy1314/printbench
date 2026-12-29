// Browser integration tests for mobile-friendly print attempt recording.
const test = require('node:test');
const assert = require('node:assert/strict');
const {spawn, execFileSync} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {createInterface} = require('node:readline');
const {chromium} = require('playwright');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeFixture(dir) {
  const args = ['-m', 'printbench', '--data', join(dir, 'library')];
  const write = (name, data) => fs.writeFileSync(join(dir, name), data);
  write('box.stl', 'solid box\nvertex 0 0 0\nvertex 20 0 0\nvertex 0 12 0\nendsolid box\n');
  for (const revision of ['r1', 'r2']) {
    write('spec.json', JSON.stringify({
      id: 'box',
      name: 'Test box',
      revision,
      requirements: ['Fits cleanly'],
      notes: 'Revision ' + revision,
      dimensions_mm: [20, 12, 8],
      artifacts: ['box.stl'],
    }));
    execFileSync('python3', [...args, 'publish', '--spec', join(dir, 'spec.json'), '--source', dir]);
  }
  return args;
}

async function startServer(t, args, writable) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PRINTBENCH_')));
  if (writable) env.PRINTBENCH_MANAGEMENT_ANONYMOUS = '1';
  const child = spawn('python3', ['-u', ...args, 'serve', '--port', '0'], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  const [line] = await once(createInterface({input: child.stdout}), 'line');
  return JSON.parse(line).url;
}

test('record print from overview and history, reuse settings only, sanitize camera/file photos, stay mobile-safe and preserve read-only', {timeout: 60000}, async t => {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'printbench-record-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const args = makeFixture(dir);
  const url = await startServer(t, args, true);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({reducedMotion: 'reduce'});
  page.setDefaultTimeout(8000);

  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));

  // Seed saved printer profiles in localStorage before opening the project.
  await page.addInitScript(() => {
    localStorage.setItem('printbench.printers.v1', JSON.stringify([
      {name: 'Prusa MK4', dimensions: [250, 210, 220]},
      {name: 'Bambu A1', dimensions: [256, 256, 256]},
    ]));
    localStorage.setItem('printbench.build-mm', JSON.stringify([250, 210, 220]));
    localStorage.setItem('printbench.printer', 'Prusa MK4');
  });

  const button = name => page.getByRole('button', {name, exact: true});
  const tab = name => page.locator('.project-tabs [data-tab=' + name + ']').click();
  const fits = async () => assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    'viewport must not overflow horizontally',
  );

  // Open historical revision r1 directly to verify recording targets p.revision, not just current.
  await page.goto(url + '/?project=box&revision=r1');
  const overviewCard = page.locator('.print-overview');
  await overviewCard.getByText('Latest physical result', {exact: true}).waitFor();
  await overviewCard.getByText('No physical prints recorded yet.', {exact: true}).waitFor();
  await overviewCard.getByText('Separate from published checks.', {exact: true}).waitFor();

  // Record first attempt directly from the overview card.
  await overviewCard.getByRole('button', {name: 'Record print', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Record print'});
  await dialog.waitFor();

  // Saved selected printer is pre-filled; saved printer chips work and free text works.
  const printer = dialog.getByLabel('Printer', {exact: true});
  const material = dialog.getByLabel('Material', {exact: true});
  const feedback = dialog.getByLabel('Feedback', {exact: true});
  const layer = dialog.getByLabel('Layer height (mm)', {exact: true});
  const infill = dialog.getByLabel('Infill (%)', {exact: true});
  assert.equal(await printer.inputValue(), 'Prusa MK4');
  assert.equal(await dialog.getByRole('button', {name: 'Prusa MK4', exact: true}).getAttribute('aria-pressed'), 'true');
  assert.equal(await dialog.getByRole('button', {name: 'Passed', exact: true}).getAttribute('aria-pressed'), 'false');
  assert.equal(await dialog.getByRole('button', {name: 'Failed', exact: true}).getAttribute('aria-pressed'), 'false');

  // Switch to another saved printer via chip button.
  await dialog.getByRole('button', {name: 'Bambu A1', exact: true}).click();
  assert.equal(await printer.inputValue(), 'Bambu A1');
  assert.equal(await dialog.getByRole('button', {name: 'Bambu A1', exact: true}).getAttribute('aria-pressed'), 'true');

  // Validation requires explicit pass/fail selection.
  await material.fill('PETG');
  await feedback.fill('<b>Clean fit</b>');
  await dialog.getByRole('button', {name: 'Save print', exact: true}).click();
  await dialog.getByRole('alert').getByText(/passed or failed/).waitFor();

  // Verify phone camera input attributes and file picker attributes.
  const cameraInput = dialog.locator('input.record-camera-input');
  const fileInput = dialog.locator('input.record-file-input');
  assert.equal(await cameraInput.getAttribute('capture'), 'environment');
  assert.equal(await cameraInput.getAttribute('accept'), 'image/*');
  assert.notEqual(await fileInput.getAttribute('multiple'), null);

  // Add duplicate camera photos (like iOS image.jpg twice) plus unsafe/reserved picker filenames.
  await cameraInput.setInputFiles({name: 'image.jpg', mimeType: 'image/jpeg', buffer: PNG_1X1});
  await cameraInput.setInputFiles({name: 'image.jpg', mimeType: 'image/jpeg', buffer: PNG_1X1});
  await fileInput.setInputFiles([
    {name: 'My Photo (1).png', mimeType: 'image/png', buffer: PNG_1X1},
    {name: 'manifest.json', mimeType: 'application/json', buffer: Buffer.from('{"note":"log"}')},
  ]);
  await dialog.getByText('image.jpg', {exact: true}).waitFor();
  await dialog.getByText('image-2.jpg', {exact: true}).waitFor();
  await dialog.getByText('My-Photo-1.png', {exact: true}).waitFor();
  await dialog.getByText('manifest-2.json', {exact: true}).waitFor();
  // Verify CSP-safe data: thumbnail rendered for photo preview.
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('.record-thumb')];
    return imgs.length === 3 && imgs.every(img => img.src.startsWith('data:'));
  });
  // Remove one attachment before saving.
  await dialog.getByRole('button', {name: 'Remove image-2.jpg', exact: true}).click();
  assert.equal(await dialog.getByText('image-2.jpg', {exact: true}).count(), 0);

  await dialog.getByRole('button', {name: 'Passed', exact: true}).click();
  await layer.fill('0.16');
  await infill.fill('0');
  await dialog.getByRole('button', {name: 'Save print', exact: true}).click();
  await dialog.waitFor({state: 'detached'});

  // Overview card refreshes immediately; published checks remain unchanged.
  await overviewCard.getByText('passed', {exact: true}).waitFor();
  await overviewCard.getByText(/Bambu A1 · PETG · 0\.16 mm · 0% infill/).waitFor();
  await overviewCard.getByText('“<b>Clean fit</b>”', {exact: true}).waitFor();
  assert.equal(await overviewCard.locator('b').count(), 0);
  await page.getByText('Physical · unknown', {exact: true}).waitFor();

  // Verify persisted on r1 (not r2) via API.
  const r1Attempts = await (await page.request.get(url + '/api/projects/box/revisions/r1/attempts')).json();
  const r2Attempts = await (await page.request.get(url + '/api/projects/box/revisions/r2/attempts')).json();
  assert.equal(r1Attempts.length, 1);
  assert.equal(r2Attempts.length, 0);
  assert.equal(r1Attempts[0].printer, 'Bambu A1');
  assert.equal(r1Attempts[0].material, 'PETG');
  assert.equal(r1Attempts[0].layer_height_mm, 0.16);
  assert.equal(r1Attempts[0].infill_percent, 0);
  assert.deepEqual(r1Attempts[0].attachments.map(a => a.name), ['image.jpg', 'My-Photo-1.png', 'manifest-2.json']);

  // Switch to Print history tab: new attempt, decoded photos and CLI help are all visible.
  await tab('history');
  await page.getByText('100% success', {exact: true}).waitFor();
  await page.getByText('<b>Clean fit</b>', {exact: true}).waitFor();
  await page.getByText('How to record a print', {exact: true}).waitFor();
  const firstPhoto = page.locator('.attempt .attachment img').first();
  await firstPhoto.scrollIntoViewIfNeeded();
  await firstPhoto.evaluate(img => img.decode());
  assert.equal(await firstPhoto.evaluate(img => img.naturalWidth), 1);

  // Mobile viewport check + second attempt from Print history reusing settings only (never outcome/feedback/photo).
  await page.setViewportSize({width: 375, height: 740});
  await fits();
  await button('Record print').click();
  await dialog.waitFor();
  await fits();
  assert.equal(await printer.inputValue(), 'Bambu A1');
  assert.equal(await material.inputValue(), 'PETG');
  assert.equal(await layer.inputValue(), '0.16');
  assert.equal(await infill.inputValue(), '0');
  assert.equal(await feedback.inputValue(), '');
  assert.equal(await dialog.locator('.record-attachment').count(), 0);
  assert.equal(await dialog.getByRole('button', {name: 'Passed', exact: true}).getAttribute('aria-pressed'), 'false');
  assert.equal(await dialog.getByRole('button', {name: 'Failed', exact: true}).getAttribute('aria-pressed'), 'false');
  assert.ok(await feedback.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));

  // Free-text printer override + Failed outcome + no photos.
  await printer.fill('Voron 2.4 Custom');
  assert.equal(await dialog.getByRole('button', {name: 'Bambu A1', exact: true}).getAttribute('aria-pressed'), 'false');
  await dialog.getByRole('button', {name: 'Failed', exact: true}).click();
  await feedback.fill('First layer lifted');
  await layer.fill('');
  await dialog.getByRole('button', {name: 'Save print', exact: true}).click();
  await dialog.waitFor({state: 'detached'});

  // Both Print history and Overview refresh cleanly.
  await page.getByText('50% success', {exact: true}).waitFor();
  await page.getByText('First layer lifted', {exact: true}).waitFor();
  assert.equal(await page.locator('.attempt').count(), 2);
  await tab('overview');
  await overviewCard.getByText('failed', {exact: true}).waitFor();
  await overviewCard.getByText(/Voron 2\.4 Custom · PETG · 0% infill/).waitFor();
  await overviewCard.getByText('“First layer lifted”', {exact: true}).waitFor();
  await fits();
  await button('Record print').click();
  const reuse = dialog.getByLabel('Reuse settings');
  assert.equal(await printer.inputValue(), 'Voron 2.4 Custom');
  await reuse.selectOption(r1Attempts[0].id);
  assert.equal(await printer.inputValue(), 'Bambu A1');
  assert.equal(await layer.inputValue(), '0.16');
  assert.equal(await infill.inputValue(), '0');
  assert.equal(await feedback.inputValue(), '');
  await reuse.selectOption('');
  assert.equal(await material.inputValue(), '');
  await dialog.getByRole('button', {name:'Cancel'}).click();

  // Read-only server must hide Record print everywhere while preserving overview card and CLI help.
  const roUrl = await startServer(t, args, false);
  const roPage = await browser.newPage({reducedMotion: 'reduce'});
  roPage.setDefaultTimeout(8000);
  roPage.on('pageerror', e => errors.push(e.message));
  let manageCalls = 0;
  roPage.on('request', req => {
    if (new URL(req.url()).pathname.startsWith('/manage/')) manageCalls++;
  });
  await roPage.goto(roUrl + '/?project=box&revision=r1');
  await roPage.locator('.print-overview').getByText('failed', {exact: true}).waitFor();
  assert.equal(await roPage.getByRole('button', {name: 'Record print'}).count(), 0);
  await roPage.locator('.project-tabs [data-tab=history]').click();
  await roPage.getByText('50% success', {exact: true}).waitFor();
  await roPage.getByText('How to record a print', {exact: true}).waitFor();
  assert.equal(await roPage.getByRole('button', {name: 'Record print'}).count(), 0);
  assert.equal(manageCalls, 0);
});

test('stale etag (412), bad response identity and state errors fail safely without auto-replay', {timeout: 60000}, async t => {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'printbench-record-err-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const args = makeFixture(dir);
  const url = await startServer(t, args, true);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({reducedMotion: 'reduce'});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));

  let putCount = 0;
  page.on('request', req => {
    if (req.method() === 'PUT' && req.url().includes('/attempts')) putCount++;
  });

  await page.goto(url + '/?project=box&revision=r1');
  const overviewCard = page.locator('.print-overview');
  await overviewCard.getByText('No physical prints recorded yet.', {exact: true}).waitFor();

  // 1. State fetch failure at form open shows error and never opens dialog or sends PUT.
  await page.route('**/manage/v1/projects/box/state', route => route.fulfill({
    status: 500,
    json: {error: 'State offline'},
  }), {times: 1});
  await overviewCard.getByRole('button', {name: 'Record print', exact: true}).click();
  await overviewCard.getByRole('alert').getByText(/Cannot read the current project state/).waitFor();
  assert.equal(await page.getByRole('dialog', {name: 'Record print'}).count(), 0);
  assert.equal(putCount, 0);

  // 2. Open form (captures ETag), then mutate project out-of-band so submit gets 412 with NO auto-replay.
  await overviewCard.getByRole('button', {name: 'Record print', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Record print'});
  await dialog.waitFor();

  const specPath = join(dir, 'competing.json');
  fs.writeFileSync(specPath, JSON.stringify({
    id: 'external-1',
    printer: 'Other printer',
    material: 'ABS',
    result: 'passed',
    feedback: 'Recorded externally',
  }));
  execFileSync('python3', [...args, 'record-attempt', 'box', '--revision', 'r1', '--spec', specPath]);

  await dialog.getByRole('button', {name: 'Passed', exact: true}).click();
  await dialog.getByLabel('Printer', {exact: true}).fill('Prusa MK4');
  await dialog.getByLabel('Material', {exact: true}).fill('PLA');
  await dialog.getByLabel('Feedback', {exact: true}).fill('Keep my draft feedback');
  await dialog.getByRole('button', {name: 'Save print', exact: true}).click();
  await dialog.getByRole('alert').getByText(/project changed/i).waitFor();
  await page.waitForTimeout(200);
  assert.equal(putCount, 1, 'must not auto-replay after 412');
  assert.equal(await dialog.getByLabel('Feedback', {exact: true}).inputValue(), 'Keep my draft feedback');
  await dialog.getByRole('button', {name: 'Save print', exact: true}).click();
  await dialog.waitFor({state: 'detached'});
  assert.equal(putCount, 2);
  await overviewCard.getByText(/Keep my draft feedback/).waitFor();

  // 3. Mismatched response identity on HTTP 201 is rejected without auto-replay.
  await page.route('**/manage/v1/projects/box/revisions/r1/attempts', route => route.fulfill({
    status: 201,
    json: {project: 'box', revision: 'r1', id: 'wrong-id', result: 'passed', attachments: []},
  }), {times: 1});
  await overviewCard.getByRole('button', {name: 'Record print', exact: true}).click();
  await dialog.waitFor();
  await dialog.getByRole('button', {name: 'Passed', exact: true}).click();
  await dialog.getByLabel('Printer', {exact: true}).fill('Prusa MK4');
  await dialog.getByLabel('Material', {exact: true}).fill('PLA');
  await dialog.getByLabel('Feedback', {exact: true}).fill('Check identity');
  await dialog.getByRole('button', {name: 'Save print', exact: true}).click();
  await dialog.getByRole('alert').getByText(/Could not confirm/i).waitFor();
  await page.waitForTimeout(200);
  assert.equal(putCount, 3, 'must not auto-replay after identity mismatch');
  assert.equal(await dialog.isVisible(), true);
});
