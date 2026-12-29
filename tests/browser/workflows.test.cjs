// Optional integration suite. Run from the checkout root with Playwright and Chromium.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const { chromium } = require('playwright');

function tetrahedron(size) {
  const vertices = [[0,0,0], [size,0,0], [0,12,0], [0,0,8]];
  const faces = [[0,2,1],[0,1,3],[0,3,2],[1,2,3]];
  return 'solid sample\n' + faces.map(face => 'facet normal 0 0 0\nouter loop\n' +
    face.map(i => 'vertex ' + vertices[i].join(' ')).join('\n') + '\nendloop\nendfacet\n'
  ).join('') + 'endsolid sample\n';
}

const longestRevision = 'x'.repeat(64);

function fixture(dir, writable, extraEnv={}) {
  const args = ['-m','printbench','--data',join(dir,'library')];
  const write = (name, content) => fs.writeFileSync(join(dir,name),content);
  function record(command, spec) {
    write('spec.json', JSON.stringify(spec));
    execFileSync('python3',[...args,...command,'--spec',join(dir,'spec.json'),'--source',dir]);
  }
  const base = {id:'box',name:'Test box',requirements:['Fits'],notes:'First',dimensions_mm:[20,12,8]};
  write('box.stl',tetrahedron(20));
  write('lid.STL',tetrahedron(11));
  write('report.txt','first report');
  write('fit.png',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'));
  record(['publish'],{...base,revision:'r1',artifacts:['box.stl','report.txt']});
  write('box.stl',tetrahedron(25));
  write('broken.stl','broken');
  record(['publish'],{...base,revision:'r2',notes:'Second',dimensions_mm:[25,12,8],
    artifacts:['lid.STL','box.stl','broken.stl']});
  record(['publish'],{...base,revision:longestRevision,artifacts:['report.txt']});
  const attempt = {printer:'Example printer',material:'PLA',infill_percent:0,layer_height_mm:0.2};
  const command = ['record-attempt','box','--revision','r2'];
  record(command,{...attempt,id:'first',result:'failed',feedback:'<b>Too tight</b>',attachments:['report.txt','fit.png']});
  record(command,{...attempt,id:'second',result:'passed',feedback:'Fits now'});
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('PRINTBENCH_'))),
    ...extraEnv,
  };
  if(writable) env.PRINTBENCH_MANAGEMENT_ANONYMOUS='1';
  return spawn('python3',['-u',...args,'serve','--port','0'],{env,stdio:['ignore','pipe','inherit']});
}

async function workspace(t, writable=false, extraEnv={}) {
  const dir=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),'printbench-workspace-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const server=fixture(dir,writable,extraEnv);
  t.after(()=>server.kill());
  const [line]=await once(createInterface({input:server.stdout}),'line');
  const {url}=JSON.parse(line);
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',req=>{
    const dest=new URL(req.url());
    const publish=writable && req.method()==='PUT' && /^\/manage\/v1\/projects\/[a-z0-9-]+$/.test(dest.pathname);
    const recommend=writable && req.method()==='POST' &&
      /^\/manage\/v1\/projects\/[a-z0-9-]+\/revisions\/[a-z0-9-]+\/(un)?recommend$/.test(dest.pathname);
    if((req.method()!=='GET'&&!publish&&!recommend)||dest.origin!==new URL(url).origin)
      errors.push(req.method()+' '+req.url());
  });
  t.after(()=>assert.deepEqual(errors,[]));
  const button=name=>page.getByRole('button',{name,exact:true});
  const click=name=>button(name).click();
  const visible=text=>page.getByText(text,{exact:true}).first().waitFor();
  const fits=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  return {url,page,dir,button,click,visible,fits};
}

test('browse, inspect parts, read print reports, compare and swap revisions', {timeout:60000}, async t=>{
  const {url,page,dir,button,visible,fits}=await workspace(t);
  const part=rev=>page.getByLabel('Part for '+rev);
  const tab=name=>page.locator('.project-tabs [data-tab='+name+']').click();
  await page.goto(url);
  await page.getByText('Test box',{exact:true}).click();
  await visible('No STL or 3MF supplied for this revision.');
  await tab('history');
  await visible('No print attempts recorded.');
  await tab('overview');
  await page.getByLabel('Browse revisions').selectOption('r2');
  await page.getByText(/11 × 12 × 8 mm .* SHA-256 verified/).waitFor();
  await tab('history');
  await visible('Fits now');
  await visible('50% success');
  await button('Compare first').click();
  await button('Compare second').click();
  const comparison=page.getByRole('dialog',{name:'Compare prints'});
  assert.equal(await comparison.locator('.attempt').count(),2);
  await button('Close').click();
  await page.locator('.report-dialog').waitFor({state:'detached'});
  assert.deepEqual(await page.locator('.attempt .notes').allTextContents(),['Fits now','<b>Too tight</b>']);
  assert.match(await page.locator('.settings').first().textContent(),/0.2 mm layers · 0% infill/);
  const photo=page.locator('.attachment img');
  await photo.scrollIntoViewIfNeeded();
  await photo.evaluate(img=>img.decode());
  assert.equal(await photo.evaluate(img=>img.naturalWidth),1);
  const downloaded=page.waitForEvent('download');
  await page.getByText('report.txt ↓').click();
  assert.equal(fs.readFileSync(await (await downloaded).path(),'utf8'),'first report');
  await tab('overview');
  await part('r2').selectOption('broken.stl');
  await page.getByText(/Preview unavailable/).waitFor();
  await tab('files');
  await visible('Files & provenance');
  await tab('overview');
  await part('r2').selectOption('box.stl');
  await page.getByText(/25 × 12 × 8 mm .* SHA-256 verified/).waitFor();
  for(const name of ['Front','Top','Side','Isometric','Zoom in','Zoom out','Reset view']) await button(name).click();
  await button('Appearance').click();
  await page.getByText('Model color',{exact:true}).click();
  assert.equal(await button('Appearance').getAttribute('aria-expanded'),'true');
  await button('Sky').click();
  await page.getByLabel('Material',{exact:true}).selectOption('Metal');
  await page.keyboard.press('Escape');
  await button('Grid').click();
  await button('Wireframe').click();
  assert.equal(await button('Wireframe').getAttribute('aria-pressed'),'true');
  if(await page.evaluate(()=>document.fullscreenEnabled)){
    await button('Fullscreen').click();
    await button('Exit fullscreen').click();
  }
  await tab('revisions');
  await page.locator('.revision-timeline').waitFor();
  await page.getByText('Compare revisions',{exact:true}).click();
  await page.locator('canvas:visible').nth(1).waitFor();
  assert.equal(await part('r1').inputValue(),'box.stl');
  assert.equal(await part('r2').inputValue(),'box.stl');
  for(const label of ['Modified','Added','Removed','Fits now','No print attempts recorded.']) await visible(label);
  assert.deepEqual(await page.locator('.diff .changed').first().locator('td').allTextContents(),['20 mm','25 mm']);
  const pixels=()=>page.evaluate(async()=>{
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    return Array.from(document.querySelectorAll('canvas'),c=>c.toDataURL());
  });
  assert.equal(await button('Grid').getAttribute('aria-pressed'),'false');
  assert.equal(await button('Wireframe').getAttribute('aria-pressed'),'true');
  await button('Appearance').click();
  assert.equal(await button('Sky').getAttribute('aria-pressed'),'true');
  assert.equal(await page.getByLabel('Material',{exact:true}).inputValue(),'Metal');
  await page.keyboard.press('Escape');
  await button('Wipe').click();
  const range=page.getByLabel('Comparison split');
  await range.press('ArrowLeft');
  assert.equal(await range.inputValue(),'49');
  await button('Overlay').click();
  assert.equal(await button('Overlay').getAttribute('aria-pressed'),'true');
  await button('Split').click();
  const before=await pixels();
  await page.locator('canvas').first().press('ArrowRight');
  const after=await pixels();
  for(const i of [0,1]) assert.ok(before[i]!==after[i], 'both linked meshes must rotate');
  await button('Overlay').click();
  assert.equal(await page.locator('.revision-dot:visible').count(),2);
  await part('r2').selectOption('broken.stl');
  await page.getByText(/Preview unavailable/).waitFor();
  assert.equal(await page.locator('.revision-dot:visible').count(),0);
  assert.equal(await button('Split').getAttribute('aria-pressed'),'true');
  await part('r2').selectOption('lid.STL');
  await page.getByText(/11 × 12 × 8 mm .* SHA-256 verified/).waitFor();
  assert.equal(await part('r1').inputValue(),'box.stl');
  await fits();
  await page.setViewportSize({width:375,height:740});
  await fits();
  await page.getByText('Swap').click();
  await page.waitForURL('**/?project=box&revision=r1&compare=r2');
  await page.getByLabel('From',{exact:true}).selectOption(longestRevision);
  await visible('No STL or 3MF supplied for this revision.');
  await page.locator('canvas:visible').waitFor();
  await page.getByText('Swap').click();
  await visible('Back to '+longestRevision);
  await fits();
  await page.getByText('Swap').click();
  await page.getByText('Back to r1').click();
  await visible('First');
  await fits();
  // A delayed mesh must neither block other panels nor replace a newer selection.
  let release;
  const delayed=new Promise(resolve=>{release=resolve;});
  await page.route('**/r2/files/lid.STL', async route=>{
    await delayed;
    await route.continue();
  });
  fs.writeFileSync(join(dir,'library/box/attempts/r2/second/manifest.json'),'damaged');
  await page.route('**/r2/attempt-pages', route=>route.fulfill({status:409,json:{error:'Bad report'}}),{times:1});
  await page.goto(url+'/?project=box&revision=r2');
  await visible('Loading lid.STL…');
  await tab('history');
  await visible('Print history unavailable — Bad report');
  await button('Retry loading reports').click();
  await visible('Report second is unreadable.');
  await visible('<b>Too tight</b>');
  await tab('overview');
  await visible('Second');
  await tab('files');
  await visible('Files & provenance');
  await tab('overview');
  await part('r2').selectOption('box.stl');
  await page.getByText(/25 × 12 × 8 mm .* SHA-256 verified/).waitFor();
  release();
  await page.waitForLoadState('networkidle');
  assert.equal(await part('r2').inputValue(),'box.stl');
  assert.match(await page.locator('.mesh-pane [role=status]').textContent(),/25 × 12 × 8/);
  // Fill the newest page and verify that loading older reports retains it.
  execFileSync('python3',['-c',`
import sys
from printbench.store import Store
store = Store(sys.argv[1])
for n in range(19):
    store.record_attempt('box', 'r2', dict(id=f'extra-{n}', printer='A1', material='PLA',
                                          result='passed', feedback=f'Print {n}'))
`,join(dir,'library')]);
  await tab('history');
  await page.reload();
  await visible('Print 18');
  await visible('Report second is unreadable.');
  assert.equal(await page.locator('.attempt').count(),20);
  await button('Load older reports').click();
  await visible('<b>Too tight</b>');
  await visible('Print 18');
  assert.equal(await page.locator('.attempt').count(),21);
  assert.equal(await button('Load older reports').isVisible(),false);
});

test('recommend a historical revision, follow it, and clear it without moving current', async t=>{
  const {url,page,button,click,visible,fits}=await workspace(t,true);
  await page.goto(url+'/?project=box&tab=revisions');
  await click('Recommend · r2');
  await button('Remove recommendation · r2').waitFor();
  assert.equal(await page.getByLabel('Browse revisions').inputValue(),longestRevision);
  await page.getByRole('link',{name:'Open recommended · r2'}).click();
  await visible('Recommended revision');
  assert.equal(await page.getByLabel('Browse revisions').inputValue(),'r2');
  await page.goto(url);
  await visible('Recommended · r2');
  await page.setViewportSize({width:375,height:750});
  await page.goto(url+'/?project=box&tab=revisions');
  await fits();
  const target=url+'/manage/v1/projects/box/revisions/r1/recommend';
  const response=await page.request.get(url+'/manage/v1/projects/box/state');
  assert.equal((await page.request.post(target,{headers:{'If-Match':response.headers().etag}})).status(),200);
  await click('Remove recommendation · r2');
  await visible('The project changed. Reload to review its revisions.');
  await page.reload();
  await click('Remove recommendation · r1');
  await button('Recommend · r1').waitFor();
  const history=await (await page.request.get(url+'/api/projects/box/history')).json();
  assert.equal(history.current,longestRevision);
  assert.ok(!history.recommended);
});

test('catalog, generated previews, favorites, assembly, printer fit and ZIP', {timeout:60000}, async t=>{
  const {url,page,dir,button,visible,fits}=await workspace(t);
  function publish(spec) {
    const path=join(dir,'project.json');
    fs.writeFileSync(path,JSON.stringify({revision:'v1',dimensions_mm:[25,12,8],
      notes:'Synthetic test',requirements:['Precise hinge'],artifacts:['box.stl'],...spec}));
    execFileSync('python3',['-m','printbench','--data',join(dir,'library'),'publish','--spec',path,'--source',dir]);
  }
  publish({id:'camera',name:'Camera bracket',tags:['electronics'],notes:'Adjustable arm',
    artifacts:['box.stl','lid.STL']});
  publish({id:'adapter',name:'Adapter',tags:['functional'],thumbnail:'fit.png',
    artifacts:['box.stl','fit.png','report.txt'],status:{mesh:'passed',slicer:'passed',physical:'passed'},
    status_evidence:{mesh:'report.txt',slicer:'report.txt',physical:'fit.png'}});
  publish({id:'broken',name:'Damaged'});
  fs.writeFileSync(join(dir,'library/broken/revisions/v1/manifest.json'),'bad');
  const titles=()=>page.locator('.project-card h3').allTextContents();
  await page.goto(url);
  await visible('3 projects');
  await page.getByText(/Project broken could not be read/).waitFor();
  const cover=page.getByRole('img',{name:'Isometric preview of box.stl'});
  await cover.waitFor();
  assert.ok(await cover.evaluate(c=>c.getContext('2d').getImageData(0,0,c.width,c.height).data.some(n=>n>0)));
  await page.getByRole('img',{name:'Adapter thumbnail'}).evaluate(img=>img.decode());
  await page.getByLabel('Sort projects').selectOption('name');
  assert.deepEqual(await titles(),['Adapter','Camera bracket','Test box']);
  await button('Favorite Camera bracket').click();
  await button('Filters').click();
  await button('Favorites').click();
  await button('Done').click();
  assert.deepEqual(await titles(),['Camera bracket']);
  await page.reload();
  await visible('1 project');
  assert.equal(await button('Favorite Camera bracket').getAttribute('aria-pressed'),'true');
  await button('Clear filters').click();
  await button('Filters').click();
  await button('Needs testing').click();
  await button('Done').click();
  assert.deepEqual((await titles()).sort(),['Camera bracket','Test box']);
  await button('Filters').click();
  await page.getByLabel('Published physical status').selectOption('passed');
  await button('Done').click();
  await visible('No projects match these filters.');
  await button('Clear filters').click();
  await button('Filters').click();
  await page.getByLabel('Published slicer status').selectOption('passed');
  await button('Done').click();
  assert.deepEqual(await titles(),['Adapter']);
  await button('Clear filters').click();
  await page.getByLabel('Search projects').fill('HINGE adjustable');
  await visible('1 project');
  assert.deepEqual(await titles(),['Camera bracket']);
  await button('Filters').click();
  await page.getByLabel('Filter by tag').selectOption('electronics');
  await button('Done').click();
  await page.setViewportSize({width:375,height:780});
  await fits();
  await page.getByText('Camera bracket',{exact:true}).click();
  await page.getByText('Geometry analysis').click();
  await page.getByText(/Surface area ·/).waitFor();
  await button('Check mesh for v1').click();
  await page.getByText(/Estimated volume · 400 mm³/).waitFor();
  await button('Parts').click();
  await button('box.stl').click();
  assert.ok(await page.getByText(/Estimated volume · 400 mm³/).isVisible());
  await page.getByText('Printer fit',{exact:true}).click();
  for(const [axis,value] of [['X','12'],['Y','25'],['Z','8']]){
    await page.getByLabel('Build '+axis+' (mm)').fill(value);
  }
  await page.getByText(/Fits after rotation/).waitFor();
  await page.getByLabel('Build X (mm)').fill('2');
  await page.getByText(/No axis-aligned fit/).waitFor();
  await page.getByLabel('Part for v1').selectOption('assembly');
  await page.getByText(/8 triangles · SHA-256 verified/).waitFor();
  await page.getByText('Matches the declared dimensions.',{exact:true}).waitFor();
  await fits();
  await page.reload();
  await page.getByText('Printer fit',{exact:true}).click();
  assert.equal(await page.getByLabel('Build X (mm)').inputValue(),'2');
  await button('Clear').click();
  assert.equal(await page.getByLabel('Build X (mm)').inputValue(),'');
  assert.equal(await page.evaluate(()=>localStorage.getItem('printbench.build-mm')),null);
  const download=page.waitForEvent('download');
  await page.getByText('Download revision ZIP').click();
  const zip=await download;
  assert.equal(zip.suggestedFilename(),'camera-v1.zip');
  execFileSync('python3',['-c',`import sys,zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
 assert z.namelist()==['manifest.json','box.stl','lid.STL'] and z.testzip() is None`,await zip.path()]);
  await page.getByText('#electronics').click();
  await visible('1 project');
  assert.deepEqual(await titles(),['Camera bracket']);
});

test('library preserves hidden previews, historical tags, Unicode queries and search recovery', {timeout:60000}, async t=>{
  const {url,page,dir,button}=await workspace(t);
  execFileSync('python3',['-c',`
import sys
from pathlib import Path
from printbench.store import Store
source = Path(sys.argv[1])
store = Store(source/'library')
(source/'bad.png').write_bytes(b'not an image')
checks = dict.fromkeys(('mesh','slicer','physical'),'passed')
spec = dict(name='Part', revision='r1', requirements=['Flat'], dimensions_mm=[25,12,8],
            notes='Test', artifacts=['box.stl','report.txt'], status=checks,
            status_evidence=dict.fromkeys(checks,'report.txt'))
store.publish(dict(spec,id='old',tags=['retired']),source)
store.publish(dict(spec,id='old',revision='r2'),source)
store.publish(dict(spec,id='extra',name='Extra'),source)
store.publish(dict(spec,id='photo',name='Photo',thumbnail='bad.png',
                   artifacts=[*spec['artifacts'],'bad.png']),source)
for project in ('extra','photo'):
    store.record_attempt(project,'r1',dict(id='fit',printer='A1',material='PLA',feedback='Check',result='failed'))
(store.root/'photo/attempts/r1/fit/manifest.json').write_text('bad')
`,dir]);
  await page.setViewportSize({width:1400,height:1000});
  const clear=button('Clear filters');
  let resume, started=0;
  const twoRequests=Promise.withResolvers();
  const blocked=new Promise(resolve=>{resume=resolve;});
  await page.route('**/files/box.stl',async route=>{
    if(++started===2) twoRequests.resolve();
    await blocked;
    await route.continue();
  });
  await page.goto(url);
  await page.locator('.cover').filter({hasText:'Loading preview'}).nth(2).waitFor();
  // Hide all three cards while the first two are loading and the third is queued.
  await twoRequests.promise;
  assert.equal(started,2);
  await button('Filters').click();
  await button('Favorites').click();
  await button('Done').click();
  assert.equal(await page.locator('.project-card').count(),0);
  resume();
  await page.waitForLoadState('networkidle');
  await clear.click();
  await page.locator('.cover canvas').nth(2).waitFor();
  assert.equal(started,3);
  await button('Filters').click();
  await button('Needs testing').click();
  await button('Done').click();
  assert.deepEqual((await page.locator('.project-card h3').allTextContents()).sort(),['Extra','Photo','Test box']);
  await page.goto(url+'/?project=old&revision=r1');
  await page.getByText('#retired',{exact:true}).click();
  await page.getByRole('heading',{name:'Project library'}).waitFor();
  assert.equal(await page.getByLabel('Filter by tag').inputValue(),'retired');
  assert.equal(new URL(page.url()).searchParams.get('tag'),'retired');
  await page.getByText('No projects match these filters.').waitFor();
  await clear.click();
  const query='a'.repeat(255)+'🖨';
  await page.goto(url+'/?q='+encodeURIComponent(query+'!'));
  await page.getByText('No projects match these filters.').waitFor();
  assert.equal(await page.getByLabel('Search projects').inputValue(),query);
  await clear.click();
  await page.route('**/api/catalog?q=oops',route=>route.fulfill({status:503,json:{error:'Busy'}}));
  await page.getByLabel('Search projects').fill('oops');
  await page.getByText(/Search failed/).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('q'),'oops');
  assert.equal(await page.locator('.project-card').count(),0);
  await page.reload();
  await page.getByText(/Search failed/).waitFor();
  await clear.click();
  assert.equal(await page.locator('.project-card').count(),4);
});

test('navigation, commands, saved filters, dashboard, collections and journal', {timeout:60000}, async t=>{
  const {url,page,dir,click,visible,fits}=await workspace(t);
  const project=join(dir,'other.json');
  fs.writeFileSync(project,JSON.stringify({id:'clamp',name:'Clamp',revision:'r1',tags:['jigs'],
    dimensions_mm:[25,12,8],requirements:['Fits'],notes:'Bench',artifacts:['box.stl']}));
  execFileSync('python3',['-m','printbench','--data',join(dir,'library'),'publish','--spec',project,'--source',dir]);
  const nav=name=>page.getByRole('navigation',{name:'Workspace'}).getByRole('link',{name,exact:true}).click();
  await page.goto(url);
  await visible('2 projects');
  await page.keyboard.press('/');
  const search=page.getByLabel('Search projects');
  assert.ok(await search.evaluate(e=>e===document.activeElement));
  await search.fill('jigs');
  await visible('1 project');
  await click('List view');
  await click('Filters');
  await click('Save filters');
  await click('Clear filters');
  await visible('2 projects');
  await click('Toggle navigation');
  await page.reload();
  await page.locator('.library.list-view').waitFor();
  assert.equal(await page.getByLabel('Toggle navigation').getAttribute('aria-expanded'),'false');
  await click('Filters');
  await click('Load saved');
  await visible('1 project');
  assert.equal(await search.inputValue(),'jigs');
  await click('Grid view');
  await click('Favorite Clamp');
  await nav('Dashboard');
  await page.locator('.dashboard-stats').waitFor();
  assert.deepEqual(await page.locator('.dashboard-stats strong').allTextContents(),['2','1','2','0']);
  await click('Favorite Clamp');
  assert.equal(await page.locator('.dashboard-stats strong').nth(1).innerText(),'0');
  await nav('Collections');
  await page.locator('.collection-list a').click();
  await visible('1 project');
  assert.equal(new URL(page.url()).searchParams.get('tag'),'jigs');
  await page.keyboard.press('Control+k');
  await page.getByLabel('Find a command or project').fill('Test box');
  await page.locator('#results a').waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.locator('.project-tabs').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('project'),'box');
  await page.setViewportSize({width:360,height:740});
  await click('Toggle navigation');
  assert.equal(await page.locator('.topbar button').first().getAttribute('aria-expanded'),'true');
  await nav('Print history');
  await visible('50% success');
  await visible('Fits now');
  await fits();
  await search.fill('clamp');
  await search.press('Enter');
  await visible('1 project');
  await fits();
  await click('Filters');
  await page.getByLabel('Published mesh status').selectOption('passed');
  await click('Done');
  await visible('No projects match these filters.');
  await click('Remove mesh · passed');
  await visible('1 project');
  await fits();
});

test('theme, printer profiles and local inspection of server ZIP downloads', {timeout:60000}, async t=>{
  const {url,page,dir,click,visible,fits}=await workspace(t);
  const go=view=>page.goto(url+'/?view='+view);
  const active=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('printbench.build-mm')));
  await go('printers');
  await click('Add printer');
  await page.getByLabel('Printer name').fill('Bench');
  for(const axis of ['X','Y','Z']) await page.getByLabel(axis+' (mm)').fill('200');
  await click('Save printer');
  await visible('Selected');
  assert.ok(await page.evaluate(()=>document.activeElement.tagName==='BUTTON'));
  await click('Edit');
  await page.getByLabel('X (mm)').fill('0');
  await click('Save printer');
  await visible('Enter three positive dimensions.');
  await page.getByLabel('X (mm)').fill('125.25');
  await click('Save printer');
  assert.deepEqual(await active(),[125.25,200,200]);
  await click('Clear selection');
  assert.equal(await active(),null);
  await click('Use for fit');
  await page.goto(url+'/?project=box&revision=r2&tab=validation');
  await page.getByText('Printer fit',{exact:true}).click();
  await page.getByText(/Fits as supplied/).waitFor();
  assert.equal(await page.getByLabel('Build X (mm)').inputValue(),'125.25');
  await page.getByRole('link',{name:'Manage printers'}).click();
  await click('Delete');
  await click('Cancel');
  await click('Delete');
  await click('Confirm delete');
  assert.equal(await active(),null);
  await go('settings');
  await click('Dark');
  await page.reload();
  assert.equal(await page.getByRole('button',{name:'Dark',exact:true}).getAttribute('aria-pressed'),'true');
  await click('Change theme');
  assert.equal(await page.getByRole('button',{name:'Light',exact:true}).getAttribute('aria-pressed'),'true');
  await click('List');
  await page.goto(url);
  await page.locator('.library.list-view').waitFor();
  await go('import');
  const zip=await page.request.get(url+'/api/projects/box/revisions/r2/archive.zip');
  assert.ok(zip.ok());
  const dataTransfer=await page.evaluateHandle(bytes=>{
    const items=new DataTransfer();
    items.items.add(new File([Uint8Array.from(bytes)],'box.zip',{type:'application/zip'}));
    return items;
  },Array.from(await zip.body()));
  await page.dispatchEvent('.archive-drop','drop',{dataTransfer});
  await page.getByText(/Artifact hashes verified/).waitFor();
  await page.locator('.archive-project canvas[role=img]').waitFor();
  await page.setViewportSize({width:360,height:700});
  await page.getByText('Publication spec',{exact:true}).click();
  await fits();
  const spec=JSON.parse(await page.locator('.publish-instructions details pre').innerText());
  assert.deepEqual(spec.artifacts,['lid.STL','box.stl','broken.stl']);
  const path=join(dir,'inspected.json');
  fs.writeFileSync(path,JSON.stringify(spec));
  const result=execFileSync('python3',['-m','printbench','--data',join(dir,'restored'),
    'publish','--spec',path,'--source',dir]);
  assert.equal(JSON.parse(result).revision,'r2');
  await page.locator('input[type=file]').setInputFiles({name:'bad.zip',mimeType:'application/zip',buffer:Buffer.from('broken')});
  await page.locator('.archive-status[role=alert]').waitFor();
  assert.equal(await page.locator('.archive-project').count(),0);
});

test('empty library and inaccessible browser preferences', {timeout:30000}, async t=>{
  const {url,page,click,visible}=await workspace(t);
  await page.addInitScript(()=>{
    localStorage.setItem('printbench.theme','invalid');
    localStorage.setItem('printbench.favorites.v1','invalid JSON');
    Storage.prototype.setItem=()=>{throw Error('Storage full');};
  });
  await page.route('**/api/catalog',route=>route.fulfill({json:{projects:[],warnings:[]}}));
  await page.goto(url+'/?favorites=1');
  await visible('No projects yet');
  assert.equal(await page.title(),'Favorites · PrintBench');
  assert.equal(await page.locator('html').getAttribute('data-theme'),'system');
  await click('Filters');
  await click('Save filters');
  await visible('Preferences could not be saved on this device.');
  await page.getByRole('link',{name:'Inspect a project ZIP'}).click();
  await visible('Drop a PrintBench ZIP here');
});

test('upload, publish and append a revision reusing unchanged files under the original state', {timeout:40000}, async t=>{
  const {url,page,dir,click,visible,fits}=await workspace(t,true);
  const writes=[];
  page.on('request',r=>{if(r.method()==='PUT') writes.push(r.headers());});
  await page.setViewportSize({width:360,height:740});
  await page.goto(url);
  const sort = page.getByRole('combobox',{name:'Sort projects'});
  assert.ok((await sort.boundingBox()).width > 120, 'Sort label must have room next to New project');
  await fits();
  await page.getByRole('link',{name:'New project',exact:true}).click();
  await page.setViewportSize({width:1280,height:850});
  const dataTransfer=await page.evaluateHandle(stl=>{
    const dt=new DataTransfer();
    dt.items.add(new File([stl],'Shelf bracket.STL'));
    dt.items.add(new File([Uint8Array.of(0,255,85)],'source.step'));
    dt.items.add(new File(['data'],'remove.txt'));
    return dt;
  },tetrahedron(31));
  await page.dispatchEvent('.archive-drop','drop',{dataTransfer});
  await page.locator('canvas[role=img]').waitFor();
  await click('Remove remove.txt');
  const field=name=>page.getByLabel(name,{exact:true});
  assert.equal(await field('Project ID').inputValue(),'shelf-bracket');
  assert.equal(await field('X (mm)').inputValue(),'31');
  await field('Project name').fill('Shelf bracket');
  await field('Description').fill('A custom bracket · α');
  await field('Tags').fill('shelf, furniture');
  await field('Requirements').fill('Flat base\nNo supports');
  await page.setViewportSize({width:360,height:740});
  await fits();
  assert.equal(writes.length,0);
  await click('Publish project');
  await page.waitForURL('**/?project=shelf-bracket&revision=r1');
  const base=url+'/api/projects/shelf-bracket';
  const get=async path=>(await page.request.get(base+path)).json();
  const manifest=await get('');
  assert.equal(writes[0]['if-none-match'],'*');
  assert.equal(manifest.notes,'A custom bracket · α');
  assert.deepEqual(manifest.tags,['shelf','furniture']);
  assert.deepEqual(manifest.requirements,['Flat base','No supports']);
  assert.deepEqual(manifest.artifacts.map(a=>a.name),['Shelf-bracket.STL','source.step']);
  assert.deepEqual(await (await page.request.get(base+'/revisions/r1/files/source.step')).body(),Buffer.from([0,255,85]));
  assert.deepEqual(manifest.dimensions_mm,[31,12,8]);
  await page.getByRole('link',{name:'Add revision'}).click();
  await page.getByRole('img',{name:/Shelf-bracket.STL/}).waitFor();
  const review=page.locator('.upload-changes');
  const change=name=>review.locator('li').filter({hasText:name}).locator('b');
  assert.equal(await change('Shelf-bracket.STL').innerText(),'Unchanged');
  assert.equal(await field('Dimension source').inputValue(),'current');
  assert.equal(await field('Project ID').inputValue(),'shelf-bracket');
  assert.equal(await field('Revision ID').inputValue(),'r2');
  await click('Remove source.step');
  assert.equal(await change('source.step').innerText(),'Removed');
  await click('Restore source.step');
  const next={name:'Shelf bracket.STL',mimeType:'model/stl',buffer:Buffer.from(tetrahedron(25))};
  await page.locator('input[type=file]').setInputFiles([next,{name:'notes.txt',mimeType:'text/plain',buffer:Buffer.from('New')}]);
  await page.locator('.archive-project').getByText(/25 × 12 × 8 mm/).waitFor();
  assert.equal(await change('Shelf-bracket.STL').innerText(),'Modified');
  assert.equal(await change('source.step').innerText(),'Unchanged');
  assert.equal(await change('notes.txt').innerText(),'Added');
  assert.equal(await field('X (mm)').inputValue(),'25');
  await field('Description').fill('Second revision');
  await review.getByText('X',{exact:true}).click();
  await visible('Before · 31 mm');
  await visible('After · 25 mm');
  await fits();
  await click('Publish revision');
  await page.waitForURL('**/?project=shelf-bracket&revision=r2');
  assert.match(writes[1]['if-match'],/^"[a-f0-9]{32}"$/);
  assert.equal(writes.length,2);
  assert.deepEqual(await get('/history'),{current:'r2',revisions:['r1','r2']});
  const second=await get('');
  assert.deepEqual(second.artifacts.map(a=>a.name),['Shelf-bracket.STL','source.step','notes.txt']);
  assert.equal(second.artifacts[1].sha256,manifest.artifacts[1].sha256);
  assert.deepEqual(second.dimensions_mm,[25,12,8]);
  assert.deepEqual(await get('/revisions/r1'),manifest);
});

test('append can publish metadata only and keeps the declared size, requirements and thumbnail',async t=>{
  const {url,page,dir,click,visible,fits}=await workspace(t,true);
  const spec={id:'box',name:'Test box',revision:'custom',notes:'Manual dimensions',
    dimensions_mm:[32.75123456,11,3],artifacts:['box.stl','report.txt','fit.png','source.step'],thumbnail:'fit.png',
    requirements:['Line one\nLine two'],status:{mesh:'passed'},status_evidence:{mesh:'report.txt'}};
  const path=join(dir,'custom.json');
  fs.writeFileSync(join(dir,'source.step'),Buffer.alloc(64*1024));
  fs.writeFileSync(path,JSON.stringify(spec));
  execFileSync('python3',['-m','printbench','--data',join(dir,'library'),'publish','--spec',path,'--source',dir]);
  await page.goto(url+'/?view=import&append=box');
  await page.getByRole('img',{name:/box.stl/}).waitFor();
  const review=page.locator('.upload-changes');
  const x=page.getByLabel('X (mm)');
  assert.equal(await x.inputValue(),'32.75123456');
  const open=page.waitForEvent('filechooser');
  await click('Replace box.stl');
  await (await open).setFiles(join(dir,'lid.STL'));
  await page.getByRole('img',{name:/lid.STL/}).waitFor();
  assert.equal(await x.inputValue(),'11');
  await click('Remove lid.STL');
  await click('Restore box.stl');
  await page.getByRole('img',{name:/box.stl/}).waitFor();
  assert.equal(await x.inputValue(),'32.75123456');
  await click('Remove report.txt');
  await page.locator('input[type=file]').setInputFiles([join(dir,'box.stl'),join(dir,'fit.png')]);
  await page.getByLabel('Description',{exact:true}).fill('Retain the original dimensions');
  await page.getByLabel('Tags',{exact:true}).fill('standard');
  await review.getByText('Tags',{exact:true}).click();
  await visible('After · standard');
  assert.deepEqual(await review.locator('li b').allTextContents(),['Unchanged','Removed','Unchanged','Unchanged']);
  await page.setViewportSize({width:340,height:740});
  await fits();
  const sent=page.waitForRequest(r=>r.method()==='PUT');
  await click('Publish revision');
  await page.waitForURL('**/?project=box&revision=r5');
  const length=Number(await (await sent).headerValue('content-length'));
  assert.ok(length>4 && length<1024, 'Only metadata should be uploaded');
  const manifest=await (await page.request.get(url+'/api/projects/box')).json();
  assert.deepEqual(manifest.artifacts.map(a=>a.name),['box.stl','fit.png','source.step']);
  assert.deepEqual(manifest.dimensions_mm,spec.dimensions_mm);
  assert.deepEqual(manifest.requirements,spec.requirements);
  assert.equal(manifest.thumbnail,spec.thumbnail);
  assert.equal(manifest.status.mesh,'unknown');
  assert.deepEqual(manifest.status_evidence,{});
});

test('local file drafts support manual dimensions and never write to a read-only library',async t=>{
  const {url,page,dir,click,visible}=await workspace(t);
  await page.goto(url+'/?view=import');
  await page.getByRole('button',{name:'Choose files'}).waitFor();
  await page.locator('input[type=file]').setInputFiles(join(dir,'report.txt'));
  await page.getByText(/Browser publishing is disabled/).waitFor();
  assert.equal(await page.getByRole('button',{name:'Publish project'}).count(),0);
  await page.getByLabel('Description',{exact:true}).fill('Draft');
  for(const axis of 'XYZ') await page.getByLabel(axis+' (mm)').fill('12.5');
  await click('Prepare spec');
  await visible('Publication spec');
  await page.getByText('Publication spec',{exact:true}).click();
  const spec=JSON.parse(await page.locator('.publish-instructions details pre').innerText());
  assert.deepEqual(spec.dimensions_mm,[12.5,12.5,12.5]);
  assert.deepEqual(spec.artifacts,['report.txt']);
});

test('a stale revision upload cannot overwrite a concurrent update',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  await page.goto(url+'/?view=import&append=box');
  await page.locator('input[type=file]').setInputFiles(join(dir,'box.stl'));
  await page.locator('canvas[role=img]').waitFor();
  await page.getByLabel('Description',{exact:true}).fill('Local edit');
  const file=join(dir,'other.json');
  fs.writeFileSync(file, JSON.stringify({id:'box',name:'Concurrent',revision:'remote',notes:'Other editor',
    requirements:['Fits'],dimensions_mm:[1,2,3],artifacts:['report.txt']}));
  execFileSync('python3',['-m','printbench','--data',join(dir,'library'),'publish','--spec',file,'--source',dir]);
  const result=page.waitForResponse(r=>r.request().method()==='PUT');
  await click('Publish revision');
  assert.equal((await result).status(),412);
  await page.getByRole('alert').filter({hasText:/changed/i}).waitFor();
  await page.getByText(/Start a new draft from remote/).waitFor();
  assert.equal(await page.getByLabel('Description',{exact:true}).inputValue(),'Local edit');
  assert.equal((await (await page.request.get(url+'/api/projects/box')).json()).revision,'remote');
});

test('a recommendation change preserves the draft for explicit resubmission',async t=>{
  const {url,page,click}=await workspace(t,true);
  await page.goto(url+'/?view=import&append=box');
  await page.getByLabel('Description',{exact:true}).fill('Local edit');
  const management=url+'/manage/v1/projects/box';
  const response=await page.request.get(management+'/state');
  await page.request.post(management+'/revisions/r1/recommend',{headers:{'If-Match':response.headers().etag}});
  await click('Publish revision');
  await page.getByText(/is still current/).waitFor();
  assert.equal((await (await page.request.get(url+'/api/projects/box')).json()).revision,longestRevision);
  await click('Publish revision');
  await page.waitForURL('**/?project=box&revision=r4');
  await page.getByText('Local edit',{exact:true}).waitFor();
  await page.locator('[data-tab=files]').click();
  await page.getByText('Reused from '+longestRevision,{exact:true}).waitFor();
});

test('a failed file choice or damaged inherited artifact never drops it from the draft',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  await page.goto(url+'/?view=import&append=box');
  const picker=page.locator('input[type=file]');
  const file={name:'report.txt',mimeType:'text/plain',buffer:Buffer.from('Replacement')};
  await picker.setInputFiles([file,file]);
  await page.getByRole('alert').filter({hasText:/Duplicate/}).waitFor();
  const change=page.locator('.upload-changes li b');
  assert.equal(await change.textContent(),'Unchanged');
  await page.getByLabel('Description',{exact:true}).fill('Keep this draft');
  fs.writeFileSync(join(dir,'library','box','revisions',longestRevision,'report.txt'),'damaged');
  await click('Publish revision');
  await page.getByRole('alert').filter({hasText:/reused files/}).waitFor();
  assert.equal(await change.textContent(),'Unchanged');
  await picker.setInputFiles(file);
  await change.filter({hasText:'Modified'}).waitFor();
  await click('Publish revision');
  await page.waitForURL('**/?project=box&revision=r4');
  const manifest=await (await page.request.get(url+'/api/projects/box')).json();
  assert.equal(manifest.notes,'Keep this draft');
  assert.deepEqual(manifest.artifacts.map(a=>a.name),['report.txt']);
});

test('verified revision ZIP can restore a new project without overwriting its source',async t=>{
  const {url,page,click,dir}=await workspace(t,true);
  await page.goto(url+'/?view=import&zip=1');
  const zip=await page.request.get(url+'/api/projects/box/revisions/r2/archive.zip');
  const path=join(dir,'box.zip');
  fs.writeFileSync(path,await zip.body());
  await page.locator('input[type=file]').setInputFiles(path);
  await page.getByText(/Artifact hashes verified/).waitFor();
  fs.unlinkSync(path);
  await click('Restore project');
  await page.getByRole('alert').filter({hasText:/already exists/i}).waitFor();
  await page.getByLabel('Project ID',{exact:true}).fill('restored-box');
  await click('Restore project');
  await page.waitForURL('**/?project=restored-box&revision=r2');
  const read=async path=>(await page.request.get(url+'/api/projects/'+path)).json();
  const original=await read('box/revisions/r2');
  assert.deepEqual((await read('restored-box')).artifacts.map(a=>a.sha256),original.artifacts.map(a=>a.sha256));
  assert.equal((await read('box')).revision,longestRevision);
});

test('3MF dimensions and preview survive publishing and reopening the library',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  const path=join(dir,'fixture.3MF');
  execFileSync('python3',['-c',`
from zipfile import ZipFile, ZIP_DEFLATED
import sys
with ZipFile(sys.argv[1], 'w', ZIP_DEFLATED) as z:
    z.writestr('_rels/.rels', """<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Target="/3D/3dmodel.model" Id="r1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
    </Relationships>""")
    z.writestr('3D/3dmodel.model', """<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <resources><object id="1" type="model"><mesh><vertices>
        <vertex x="0" y="0" z="0"/><vertex x="9" y="0" z="0"/><vertex x="0" y="6" z="0"/><vertex x="0" y="0" z="3"/>
      </vertices><triangles>
        <triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/>
        <triangle v1="0" v2="3" v3="2"/><triangle v1="1" v2="2" v3="3"/>
      </triangles></mesh></object></resources><build><item objectid="1"/></build>
    </model>""")
`,path]);
  await page.goto(url+'/?view=import');
  await page.locator('input[type=file]').setInputFiles(path);
  await page.locator('canvas[role=img]').waitFor();
  assert.equal(await page.getByLabel('X (mm)').inputValue(),'9');
  await page.locator('input[type=file]').setInputFiles(offsetPart('side.stl',-12));
  await page.getByRole('img',{name:/Assembly/}).waitFor();
  assert.equal(await page.getByLabel('X (mm)').inputValue(),'21');
  await click('Remove side.stl');
  assert.equal(await page.getByLabel('X (mm)').inputValue(),'9');
  await page.getByLabel('Description',{exact:true}).fill('Small fixture');
  await click('Publish project');
  await page.waitForURL('**/?project=fixture&revision=r1');
  await page.locator('canvas[role=img]').waitFor();
  await page.getByText('Geometry analysis').click();
  await page.getByText('Matches the declared dimensions.').waitFor();
  await page.goto(url);
  await page.getByRole('img',{name:'Isometric preview of fixture.3MF'}).waitFor();
  const zip=await page.request.get(url+'/api/projects/fixture/revisions/r1/archive.zip');
  await page.goto(url+'/?view=import&zip=1');
  await page.locator('input[type=file]').setInputFiles({name:'fixture.zip',mimeType:'application/zip',buffer:await zip.body()});
  await page.getByRole('img',{name:/fixture.3MF/}).waitFor();
});

test('duplicate picks, changing the previewed part and clearing the draft',async t=>{
  const {url,page,dir,click,button}=await workspace(t,true);
  await page.goto(url+'/?view=import');
  const picker=page.locator('input[type=file]');
  await picker.setInputFiles([join(dir,'box.stl'),join(dir,'lid.STL')]);
  await page.locator('canvas[role=img]').waitFor();
  await picker.setInputFiles(join(dir,'box.stl'));
  await page.getByRole('alert').filter({hasText:/Duplicate/}).waitFor();
  await click('lid.STL');
  await page.getByRole('img',{name:/lid.STL/}).waitFor();
  await click('Use these dimensions');
  const x=page.getByLabel('X (mm)');
  assert.equal(await x.inputValue(),'11');
  await click('Remove lid.STL');
  await page.getByRole('img',{name:/box.stl/}).waitFor();
  assert.equal(await x.inputValue(),'25');
  await click('Remove box.stl');
  assert.equal(await x.inputValue(),'');
  assert.ok(await button('Publish project').isDisabled());
});

test('removing the original size source updates the dimensions even after switching previews',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  await page.goto(url+'/?view=import');
  const picker=page.locator('input[type=file]');
  await picker.setInputFiles([join(dir,'box.stl'),join(dir,'lid.STL')]);
  await page.locator('canvas[role=img]').waitFor();
  await click('lid.STL');
  await page.getByRole('img',{name:/lid.STL/}).waitFor();
  const x=page.getByLabel('X (mm)');
  assert.equal(await x.inputValue(),'25');
  await click('Remove box.stl');
  assert.equal(await x.inputValue(),'11');
  await x.fill('55');
  await click('Remove lid.STL');
  assert.equal(await x.inputValue(),'55');
});

test('a redirected upload does not forward files or claim success',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  await page.goto(url+'/?view=import');
  await page.locator('input[type=file]').setInputFiles(join(dir,'lid.STL'));
  await page.locator('canvas[role=img]').waitFor();
  await page.getByLabel('Description',{exact:true}).fill('My lid');
  await page.route('**/manage/v1/projects/lid',route=>route.fulfill({status:307,headers:{location:'/unexpected'}}));
  await click('Publish project');
  await page.getByRole('alert').filter({hasText:/confirm publication/}).waitFor();
  assert.equal((await page.request.get(url+'/api/projects/lid')).status(),404);
  assert.equal(await page.getByLabel('Description',{exact:true}).inputValue(),'My lid');
});

test('publish a STEP-only project into an empty library after correcting metadata',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  fs.rmSync(join(dir,'library'),{recursive:true});
  await page.goto(url);
  await page.getByRole('link',{name:'New project',exact:true}).click();
  const source={name:'stand.step',mimeType:'application/octet-stream',buffer:Buffer.from('STEP fixture')};
  await page.locator('input[type=file]').setInputFiles(source);
  await page.getByLabel('Description',{exact:true}).fill('Stand prototype');
  for (const axis of 'XYZ') await page.getByLabel(axis+' (mm)').fill('32');
  await page.getByLabel('Tags',{exact:true}).fill('desk, desk');
  await click('Publish project');
  await page.getByRole('alert').filter({hasText:/tags/}).waitFor();
  assert.equal(fs.existsSync(join(dir,'library')),false);
  await page.getByLabel('Tags',{exact:true}).fill('desk');
  await click('Publish project');
  await page.waitForURL('**/?project=stand&revision=r1');
  const manifest=await (await page.request.get(url+'/api/projects/stand')).json();
  assert.deepEqual(manifest.tags,['desk']);
  assert.deepEqual(manifest.status,{mesh:'unknown',slicer:'unknown',physical:'unknown'});
  assert.deepEqual(manifest.dimensions_mm,[32,32,32]);
  assert.equal(manifest.artifacts[0].name,'stand.step');
});

test('returning to a loading part cannot replace a newer size choice',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  await page.goto(url+'/?view=import');
  await page.evaluate(()=>{
    const read=File.prototype.arrayBuffer;
    let first=true;
    File.prototype.arrayBuffer=async function(){
      if(first && this.name==='box.stl'){
        first=false;
        await new Promise(resolve=>window.finishFirstRead=resolve);
      }
      return read.call(this);
    };
  });
  await page.locator('input[type=file]').setInputFiles([join(dir,'box.stl'),join(dir,'lid.STL')]);
  await page.waitForFunction(()=>window.finishFirstRead);
  await click('lid.STL');
  await click('Use these dimensions');
  await click('box.stl');
  // Re-selecting a pending file now reuses the original read.
  await page.evaluate(()=>window.finishFirstRead());
  const preview=await page.getByRole('img',{name:/box.stl/}).elementHandle();
  await page.waitForLoadState('networkidle');
  assert.equal(await page.getByLabel('X (mm)').inputValue(),'11');
  assert.ok(await preview.evaluate(node=>node.isConnected));
});

test('a committed publication stays locked until the new page opens',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  await page.goto(url+'/?view=import');
  await page.locator('input[type=file]').setInputFiles(join(dir,'lid.STL'));
  await page.locator('canvas[role=img]').waitFor();
  await page.getByLabel('Description',{exact:true}).fill('Lid');
  await page.getByLabel('X (mm)').fill('123');
  await page.evaluate(()=>{
    const submit=document.querySelector('.upload-form .primary');
    document.querySelector('.upload-form').addEventListener('submit',()=>{
      document.querySelector('.upload-files .archive-project button').click();
      sessionStorage.setItem('source',document.querySelector('[aria-label="Dimension source"]').value);
    });
    window.addEventListener('pagehide',()=>sessionStorage.setItem('locked',String(submit.disabled)));
  });
  await click('Publish project');
  await page.waitForURL('**/?project=lid&revision=r1');
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('locked')),'true');
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('source')),'manual');
});

function offsetPart(name, dx) {
  const stl=tetrahedron(10).replace(/vertex (\d+) /g,(_,x)=>'vertex '+(Number(x)+dx)+' ');
  return {name, mimeType:'model/stl', buffer:Buffer.from(stl)};
}

test('upload measures each part and publishes the assembly in original coordinates',async t=>{
  const {url,page,click,fits}=await workspace(t,true);
  await page.goto(url+'/?view=import');
  const picker=page.locator('input[type=file]');
  const source=page.getByLabel('Dimension source',{exact:true});
  const x=page.getByLabel('X (mm)');
  await picker.setInputFiles(offsetPart('left.stl',-20));
  await page.locator('.upload-list').getByText('10 × 12 × 8 mm').waitFor();
  assert.equal(await x.inputValue(),'10');
  await picker.setInputFiles(offsetPart('right.STL',30));
  await page.getByRole('img',{name:/Assembly/}).waitFor();
  assert.equal(await page.locator('.upload-list').getByText('10 × 12 × 8 mm').count(),2);
  assert.equal(await source.inputValue(),'assembly');
  assert.equal(await x.inputValue(),'60');
  await click('left.stl');
  await page.getByRole('img',{name:/left.stl/}).waitFor();
  assert.equal(await x.inputValue(),'60');
  await source.selectOption({label:'right.STL'});
  assert.equal(await x.inputValue(),'10');
  await page.getByRole('img',{name:/right.STL/}).waitFor();
  await picker.setInputFiles(offsetPart('extra.stl',80));
  await page.locator('.upload-files').getByText('110 × 12 × 8 mm',{exact:true}).waitFor();
  assert.equal(await x.inputValue(),'10');
  await click('Assembly (all parts)');
  await click('Use these dimensions');
  assert.equal(await x.inputValue(),'110');
  await click('Remove extra.stl');
  await page.getByRole('img',{name:/Assembly/}).waitFor();
  assert.equal(await x.inputValue(),'60');
  await page.setViewportSize({width:360,height:760});
  await fits();
  await page.getByLabel('Description',{exact:true}).fill('Two parts');
  await click('Publish project');
  await page.waitForURL('**/?project=left&revision=r1');
  const manifest=await (await page.request.get(url+'/api/projects/left')).json();
  assert.deepEqual(manifest.dimensions_mm,[60,12,8]);
});

test('manual dimensions survive adding and removing parts, and drafts follow the chosen source',async t=>{
  const {url,page,dir,click}=await workspace(t);
  await page.goto(url+'/?view=import');
  const picker=page.locator('input[type=file]');
  const source=page.getByLabel('Dimension source',{exact:true});
  await picker.setInputFiles(join(dir,'box.stl'));
  await page.locator('canvas[role=img]').waitFor();
  await source.selectOption({label:'Manual'});
  const x=page.getByLabel('X (mm)');
  await x.fill('88');
  await picker.setInputFiles(offsetPart('right.STL',50));
  await page.locator('.upload-files').getByText('60 × 12 × 8 mm',{exact:true}).waitFor();
  assert.equal(await x.inputValue(),'88');
  await page.getByLabel('Description',{exact:true}).fill('Assembly draft');
  await click('Prepare spec');
  const spec=page.locator('.publish-instructions details pre');
  assert.deepEqual(JSON.parse(await spec.textContent()).dimensions_mm,[88,12,8]);
  await source.selectOption('assembly');
  assert.equal(await spec.count(),0);
  assert.equal(await x.inputValue(),'60');
  await x.fill('73');
  assert.equal(await source.inputValue(),'manual');
  await click('Remove box.stl');
  await page.getByRole('img',{name:/right.STL/}).waitFor();
  assert.equal(await x.inputValue(),'73');
  await source.selectOption({label:'right.STL'});
  assert.equal(await x.inputValue(),'10');
});

test('an unreadable part cannot silently produce a partial assembly',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  await page.goto(url+'/?view=import');
  const picker=page.locator('input[type=file]');
  await picker.setInputFiles([join(dir,'box.stl'),join(dir,'broken.stl'),join(dir,'report.txt')]);
  await page.locator('.upload-list').getByText('Unavailable',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('X (mm)').inputValue(),'');
  assert.equal(await page.locator('canvas[role=img]').count(),0);
  await page.getByLabel('Dimension source',{exact:true}).selectOption({label:'box.stl'});
  await page.getByRole('img',{name:/box.stl/}).waitFor();
  assert.equal(await page.getByLabel('X (mm)').inputValue(),'25');
  await click('Remove broken.stl');
  assert.equal(await page.getByRole('button',{name:'Assembly (all parts)'}).count(),0);
});

test('an assembly above the drawing limit still has measured dimensions',async t=>{
  const {url,page,dir}=await workspace(t);
  const count=50000;
  const mesh=Buffer.alloc(84+50*count);
  mesh.writeUInt32LE(count,80);
  for(let i=0;i<count;i++){
    mesh.writeFloatLE(-10,96+i*50);
    mesh.writeFloatLE(4,112+i*50);
    mesh.writeFloatLE(5,128+i*50);
  }
  fs.writeFileSync(join(dir,'dense.stl'),mesh);
  await page.goto(url+'/?view=import');
  await page.locator('input[type=file]').setInputFiles([join(dir,'dense.stl'),join(dir,'box.stl')]);
  await page.getByText(/Assembly limit: 50,000 triangles/).waitFor();
  assert.equal(await page.getByLabel('X (mm)').inputValue(),'35');
  assert.equal(await page.locator('.upload-list').getByText('10 × 4 × 5 mm').count(),1);
});

test('a dense part with no drawable fallback never silently disappears from an upload assembly',async t=>{
  const {url,page,click,dir}=await workspace(t);
  const count=50001, data=Buffer.alloc(84+50*count);
  data.writeUInt32LE(count,80);
  for(let i=0;i<count;i++){
    const x=i===0 ? 1024 : 0;
    [x,0,0, x+0.1,0,0, x,0.1,0.1].forEach((v,j)=>data.writeFloatLE(v,96+50*i+4*j));
  }
  const path=join(dir,'fine.stl');
  fs.writeFileSync(path,data);
  await page.goto(url+'/?view=import');
  const picker=page.locator('input[type=file]');
  await picker.setInputFiles(path);
  const fine=page.getByRole('img',{name:/fine.stl/});
  await fine.waitFor();
  await picker.setInputFiles(join(dir,'box.stl'));
  await page.getByText(/Cannot preview Assembly.*Too much detail to draw/).waitFor();
  assert.equal(await page.locator('.archive-project canvas').count(),0);
  await click('fine.stl');
  await fine.waitFor();
  await page.reload();
  await picker.setInputFiles([path,join(dir,'box.stl')]);
  await page.getByText(/Cannot preview Assembly.*Too much detail to draw/).waitFor();
  await click('fine.stl');
  await fine.waitFor();
});

test('Settings identifies the running PrintBench software version',async t=>{
  const {url,page}=await workspace(t);
  await page.goto(url+'/?view=settings');
  await page.getByText(/^PrintBench v\d+\.\d+\.\d+$/).waitFor();
});

test('Settings shows the short commit SHA when valid and falls back when malformed',async t=>{
  const sha='4017b16'+'a'.repeat(33);
  const valid=await workspace(t,false,{PRINTBENCH_COMMIT:sha});
  const caps=await (await valid.page.request.get(valid.url+'/api/capabilities')).json();
  assert.equal(caps.commit,sha);
  assert.equal(caps.publish,false);
  await valid.page.goto(valid.url+'/?view=settings');
  await valid.page.getByText(/^PrintBench v\d+\.\d+\.\d+ \(4017b16\)$/).waitFor();
  const invalid=await workspace(t,false,{PRINTBENCH_COMMIT:'4017B16'});
  const fallbackCaps=await (await invalid.page.request.get(invalid.url+'/api/capabilities')).json();
  assert.equal('commit' in fallbackCaps,false);
  await invalid.page.goto(invalid.url+'/?view=settings');
  await invalid.page.getByText(/^PrintBench v\d+\.\d+\.\d+$/).waitFor();
  await invalid.page.route('**/api/capabilities',route=>route.fulfill({
    json:{version:fallbackCaps.version,publish:false,commit:'4017B16'+'a'.repeat(33)},
  }));
  await invalid.page.reload();
  await invalid.page.getByText(/^PrintBench v\d+\.\d+\.\d+$/).waitFor();
});

test('attachment changes preserve the active preview and manual assembly choice',async t=>{
  const {url,page,dir,click}=await workspace(t);
  await page.goto(url+'/?view=import');
  const picker=page.locator('input[type=file]');
  await picker.setInputFiles([join(dir,'box.stl'),join(dir,'lid.STL')]);
  await page.getByRole('img',{name:/Assembly/}).waitFor();
  await click('lid.STL');
  const part=await page.getByRole('img',{name:/lid.STL/}).elementHandle();
  await picker.setInputFiles(join(dir,'report.txt'));
  assert.ok(await part.evaluate(node=>node.isConnected));
  await click('Assembly (all parts)');
  const assembly=await page.getByRole('img',{name:/Assembly/}).elementHandle();
  await page.getByLabel('X (mm)').fill('65');
  await click('Remove report.txt');
  assert.ok(await assembly.evaluate(node=>node.isConnected));
  await picker.setInputFiles(offsetPart('extra.stl',75));
  await page.getByRole('img',{name:/Assembly/}).waitFor();
  await page.getByText('85 × 12 × 8 mm',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('X (mm)').inputValue(),'65');
  await page.setViewportSize({width:360,height:740});
  assert.ok(await page.getByLabel('Dimension source',{exact:true}).evaluate(n=>parseFloat(getComputedStyle(n).fontSize)>=16));
});

test('flat assemblies can be previewed but need a manual thickness',async t=>{
  const {url,page,button}=await workspace(t);
  await page.goto(url+'/?view=import');
  const buffer=Buffer.from('solid plane\nvertex 0 0 0\nvertex 10 0 0\nvertex 0 12 0\nendsolid plane');
  await page.locator('input[type=file]').setInputFiles(['a.stl','b.stl'].map(name=>({name,buffer,mimeType:'model/stl'})));
  await page.locator('.upload-list').getByText('10 × 12 × 0 mm').first().waitFor();
  await page.getByText(/No usable size|no usable overall size/).waitFor();
  assert.equal(await page.getByRole('img',{name:/Assembly/}).count(),1);
  assert.equal(await button('Use these dimensions').count(),0);
  assert.equal(await page.getByLabel('Z (mm)').inputValue(),'');
});

function writeDensePlates3MF(path, withAttachment=false) {
  execFileSync('python3',['-c',`
from zipfile import ZipFile, ZIP_DEFLATED
import sys
with ZipFile(sys.argv[1], 'w') as z:
    if sys.argv[2] == '1':
        z.writestr('Auxiliaries/guide.pdf',bytes(21*1024*1024))
    z.writestr('3D/3dmodel.model', """<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <resources><object id="1"><mesh><vertices>
        <vertex x="0" y="0" z="0"/><vertex x="5" y="0" z="0"/><vertex x="0" y="6" z="0"/><vertex x="0" y="0" z="3"/>
      </vertices><triangles>""" + '<triangle v1="0" v2="2" v3="1"/>'*254034 + """
        <triangle v1="0" v2="1" v3="3"/>
      </triangles></mesh></object></resources><build>
        <item objectid="1"/><item objectid="1" transform="1 0 0 0 1 0 0 0 1 85 0 0"/>
      </build></model>""",compress_type=ZIP_DEFLATED)
`,path,withAttachment?'1':'0']);
}

function denseBoxStl(nx=100, ny=50) {
  const lx=40, ly=20, lz=12;
  const count=12*nx*ny;
  const buf=Buffer.alloc(84+50*count);
  buf.writeUInt32LE(count,80);
  let off=84;
  function tri(n, a, b, c) {
    for(const v of [n,a,b,c]) for(let i=0;i<3;i++) { buf.writeFloatLE(v[i],off); off+=4; }
    off+=2;
  }
  const faces=[
    [[0,0,1], (u,v)=>[u*lx,v*ly,lz]],
    [[0,0,-1], (u,v)=>[v*lx,u*ly,0]],
    [[0,1,0], (u,v)=>[v*lx,ly,u*lz]],
    [[0,-1,0], (u,v)=>[u*lx,0,v*lz]],
    [[1,0,0], (u,v)=>[lx,u*ly,v*lz]],
    [[-1,0,0], (u,v)=>[0,v*ly,u*lz]],
  ];
  for(const [n,at] of faces){
    for(let ix=0;ix<nx;ix++) for(let iy=0;iy<ny;iy++){
      const u0=ix/nx, u1=(ix+1)/nx, v0=iy/ny, v1=(iy+1)/ny;
      const p00=at(u0,v0), p10=at(u1,v0), p11=at(u1,v1), p01=at(u0,v1);
      tri(n,p00,p10,p11);
      tri(n,p00,p11,p01);
    }
  }
  return buf;
}

test('a dense 3MF with large attachments measures the whole layout and publishes the original',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  page.setDefaultTimeout(15000);
  const path=join(dir,'plates.3mf');
  writeDensePlates3MF(path,true);
  await page.goto(url+'/?view=import');
  await page.locator('input[type=file]').setInputFiles(path);
  await page.getByRole('img',{name:/plates.3mf/}).waitFor();
  assert.equal(await page.getByText(/Simplified preview/).count(),0);
  await page.getByText(/spacing between/).waitFor();
  await page.getByLabel('Select piece').selectOption('1');
  await click('Move');
  await page.locator('.archive-project canvas').press('ArrowLeft');
  assert.deepEqual(await page.locator('.upload-bounds input').evaluateAll(xs=>xs.map(x=>x.valueAsNumber)),[90,6,3]);
  await page.getByLabel('Description',{exact:true}).fill('Two plates');
  await click('Publish project');
  await page.waitForURL('**/?project=plates&revision=r1');
  await page.getByText(/90 × 6 × 3 mm · 508[,\s.]?070 triangles · SHA-256 verified/).waitFor();
  assert.equal(await page.getByText(/Simplified preview/).count(),0);
  assert.equal(await page.getByRole('button',{name:/Check mesh/}).count(),0);
  const manifest=await (await page.request.get(url+'/api/projects/plates')).json();
  assert.deepEqual(manifest.dimensions_mm,[90,6,3]);
  assert.equal(manifest.artifacts[0].sha256,require('node:crypto').createHash('sha256').update(fs.readFileSync(path)).digest('hex'));
});

test('a dense 3MF falls back to a simplified preview when WebGL2 is unavailable',async t=>{
  const {url,page,dir,click}=await workspace(t,true);
  page.setDefaultTimeout(15000);
  await page.addInitScript(()=>{
    const get=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(type,...args){
      return type==='webgl2' ? null : get.call(this,type,...args);
    };
  });
  const path=join(dir,'plates.3mf');
  writeDensePlates3MF(path,false);
  await page.goto(url+'/?view=import');
  await page.locator('input[type=file]').setInputFiles(path);
  await page.getByRole('img',{name:/plates.3mf/}).waitFor();
  await page.getByText(/Simplified preview/).waitFor();
  assert.deepEqual(await page.locator('.upload-bounds input').evaluateAll(xs=>xs.map(x=>x.valueAsNumber)),[90,6,3]);
  await page.getByLabel('Description',{exact:true}).fill('Fallback plates');
  await click('Publish project');
  await page.waitForURL('**/?project=plates&revision=r1');
  await page.getByText(/Simplified preview · 508[,\s.]?070 source triangles · SHA-256 verified/).waitFor();
  assert.equal(await page.getByRole('button',{name:/Check mesh/}).count(),0);
});

test('full-detail viewer draws over 50,000 triangles with WebGL2 depth, antialias and interactive rotation',async t=>{
  const {url,page,dir,button}=await workspace(t);
  page.setDefaultTimeout(15000);
  fs.writeFileSync(join(dir,'dense-box.stl'),denseBoxStl(100,50));
  const spec=join(dir,'dense.json');
  fs.writeFileSync(spec,JSON.stringify({id:'dense',name:'Dense box',revision:'r1',
    dimensions_mm:[40,20,12],notes:'Full detail WebGL2 test',requirements:['Smooth'],artifacts:['dense-box.stl']}));
  execFileSync('python3',['-m','printbench','--data',join(dir,'library'),'publish','--spec',spec,'--source',dir]);
  await page.addInitScript(()=>{
    const proto=WebGL2RenderingContext.prototype, draw=proto.drawArrays;
    window.draws=[];
    proto.drawArrays=function(mode,first,count){
      if(mode===this.TRIANGLES){
        window.draws.push({triangles:count/3,depth:this.isEnabled(this.DEPTH_TEST) && this.getParameter(this.DEPTH_BITS)>0,
          antialias:this.getContextAttributes().antialias});
        window.gl=this;
      }
      return draw.call(this,mode,first,count);
    };
  });
  await page.goto(url+'/?project=dense&revision=r1');
  await page.getByText(/40 × 20 × 12 mm · 60[,\s.]?000 triangles · SHA-256 verified/).waitFor();
  await button('Grid').click();
  const canvas=page.locator('canvas[role=img]');
  const pixels=()=>canvas.evaluate(async c=>{
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    const ctx=c.getContext('2d');
    const [r,g]=ctx.getImageData(c.width/2,c.height/2,1,1).data;
    return {jade:g>r+20,image:c.toDataURL(),draw:window.draws.at(-1),frames:window.draws.length};
  });
  const before=await pixels();
  assert.deepEqual(before.draw,{triangles:60000,depth:true,antialias:true});
  assert.ok(before.jade);
  await canvas.press('ArrowRight');
  const after=await pixels();
  assert.ok(after.jade && after.frames>before.frames && after.image!==before.image);
  await page.evaluate(()=>{window.loss=window.gl.getExtension('WEBGL_lose_context');window.loss.loseContext();});
  await page.waitForFunction(()=>window.gl.isContextLost());
  const fallback=await pixels();
  assert.ok(fallback.jade);
  await page.evaluate(()=>window.loss.restoreContext());
  await page.waitForFunction(n=>window.draws.length>n,fallback.frames);
  assert.deepEqual((await pixels()).draw,before.draw);
});

test('select, drag, inspect and reset individual shells without changing the source',async t=>{
  const {url,page,click,dir,fits}=await workspace(t);
  const file='shells.stl';
  const shell=x=>offsetPart(file,x).buffer.toString().split('\n').slice(1,-2).join('\n');
  fs.writeFileSync(join(dir,file),'solid pieces\n'+shell(-20)+'\n'+shell(10)+'\nendsolid pieces');
  const spec={id:'shells',name:'Shells',revision:'r1',dimensions_mm:[40,12,8],notes:'Test',requirements:['Fit'],artifacts:[file]};
  fs.writeFileSync(join(dir,'shells.json'),JSON.stringify(spec));
  execFileSync('python3',['-m','printbench','--data',join(dir,'library'),'publish','--spec',join(dir,'shells.json'),'--source',dir]);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.addInitScript(()=>{
    const lost=WebGL2RenderingContext.prototype.isContextLost;
    WebGL2RenderingContext.prototype.isContextLost=function(){
      return window.forceLoss || lost.call(this);
    };
  });
  await page.goto(url+'/?project=shells');
  const piece=page.getByLabel('Select piece');
  await piece.waitFor();
  const canvas=page.locator('.model-window canvas');
  const pixels=()=>canvas.evaluate(async c=>{
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    return c.toDataURL();
  });
  await click('Top');
  const before=await pixels();
  const {x,y,width,height}=await canvas.boundingBox();
  const scale=Math.min(width,height-56)*0.8/Math.hypot(40,12,8);
  const px=x+width/2-17*scale, py=y+(height-56)/2+3*scale;
  await page.mouse.click(px,py);
  assert.equal(await piece.inputValue(),'0');
  const selected=await pixels();
  assert.ok(before!==selected);
  await click('Move');
  for(let i=0;i<8;i++) await canvas.press('ArrowUp');
  await click('Move');
  await page.mouse.click(px,py-80);
  assert.equal(await piece.inputValue(),'0','Up moves the piece toward the top of the screen');
  await click('Move');
  for(let i=0;i<8;i++) await canvas.press('ArrowDown');
  assert.ok(await pixels()===selected);
  await page.mouse.move(px,py);
  await page.mouse.down();
  await page.mouse.move(px,py-95,{steps:4});
  await page.mouse.up();
  assert.ok(await pixels()!==selected);
  await click('Move');
  await page.mouse.click(px,py);
  assert.equal(await piece.inputValue(),'');
  await page.mouse.click(px,py-95);
  assert.equal(await piece.inputValue(),'0');
  await click('Isolate');
  assert.ok(await page.getByRole('button',{name:'Move',exact:true}).isDisabled());
  await piece.selectOption('1');
  await page.locator('.piece-controls').getByText(/10 × 12 × 8 mm/).waitFor();
  await click('Show all');
  await click('Reset pieces');
  assert.equal(await piece.inputValue(),'');
  assert.ok(await pixels()===before);
  const loseContext=async value=>{
    await page.evaluate(v=>window.forceLoss=v,value);
    await click('Top');
    await piece.waitFor({state:value ? 'hidden' : 'visible'});
    return pixels();
  };
  await piece.selectOption('0');
  await click('Move');
  const fallback=await loseContext(true);
  assert.equal(await canvas.evaluate(c=>c.classList.contains('moving')),false);
  await loseContext(false);
  assert.equal(await canvas.evaluate(c=>c.classList.contains('moving')),true);
  await click('Isolate');
  const isolated=await pixels();
  assert.ok(await loseContext(true)===fallback,'fallback uses the complete model grid and shadow');
  assert.ok(await loseContext(false)===isolated,'restored WebGL retains the isolated view');
  await page.getByText(/40 × 12 × 8 mm .*SHA-256 verified/).waitFor();
  await page.setViewportSize({width:375,height:740});
  await fits();
});

test('a model above 50 MiB can supply dimensions without drawing or manual input',async t=>{
  const {url,page,dir}=await workspace(t);
  const path=join(dir,'large.stl');
  const data=Buffer.from(tetrahedron(41));
  fs.writeFileSync(path,Buffer.concat([data,Buffer.alloc(50*1024*1024,32)]));
  await page.goto(url+'/?view=import');
  await page.locator('input[type=file]').setInputFiles(path);
  await page.getByText(/Preview limit: 50 MiB/).waitFor();
  assert.equal(await page.getByLabel('X (mm)').inputValue(),'41');
  assert.equal(await page.locator('canvas').count(),0);
});

test('removing a model cancels its worker and leaves a same-name replacement measurable',async t=>{
  const {url,page}=await workspace(t);
  await page.goto(url+'/?view=import');
  await page.evaluate(()=>{
    const OriginalWorker=window.Worker;
    window.Worker=class extends OriginalWorker {
      postMessage(){ window.startedScan=true; }
      terminate(){ window.stoppedScan=true; super.terminate(); }
    };
  });
  const picker=page.locator('input[type=file]');
  await picker.setInputFiles({name:'large.stl',mimeType:'model/stl',buffer:Buffer.alloc(3*1024*1024)});
  await page.waitForFunction(()=>window.startedScan);
  const x=page.getByLabel('X (mm)');
  assert.match(await x.evaluate(n=>n.validationMessage),/Measuring/);
  await page.getByRole('button',{name:'Remove large.stl'}).click();
  await page.waitForFunction(()=>window.stoppedScan);
  await picker.setInputFiles(offsetPart('large.stl',0));
  await page.getByRole('img',{name:/large.stl/}).waitFor();
  assert.equal(await x.inputValue(),'10');
  assert.equal(await x.evaluate(n=>n.validationMessage),'');
});

test('an unreadable worker reply releases the worker and allows manual dimensions',async t=>{
  const {url,page}=await workspace(t);
  await page.goto(url+'/?view=import');
  await page.evaluate(()=>{
    window.Worker=class {
      postMessage(){ this.onmessageerror?.(new MessageEvent('messageerror')); }
      terminate(){ window.workerReleased=true; }
    };
  });
  await page.locator('input[type=file]').setInputFiles({name:'bad.3mf',mimeType:'model/3mf',buffer:Buffer.from('invalid')});
  await page.getByText(/Could not read the model/).waitFor();
  assert.ok(await page.evaluate(()=>window.workerReleased));
  const x=page.getByLabel('X (mm)');
  await x.fill('12');
  assert.equal(await x.evaluate(n=>n.validationMessage),'');
});
