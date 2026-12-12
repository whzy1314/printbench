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

function fixture(dir) {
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
  const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('PRINTBENCH_')));
  return spawn('python3',['-u',...args,'serve','--port','0'],{env,stdio:['ignore','pipe','inherit']});
}

test('browse, inspect parts, read print reports, compare and swap revisions', {timeout:60000}, async t=>{
  const dir=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),'printbench-browser-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const server=fixture(dir);
  t.after(()=>server.kill());
  const [line]=await once(createInterface({input:server.stdout}),'line');
  const {url}=JSON.parse(line);
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror', error=>errors.push(error.message));
  const visible=text=>page.getByText(text,{exact:true}).first().waitFor();
  const part=rev=>page.getByLabel('Part for '+rev);
  const button=name=>page.getByRole('button',{name,exact:true});
  const fits=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.goto(url);
  await page.getByText('Open project →').click();
  await visible('No STL supplied for this revision.');
  await visible('No print attempts recorded.');
  await page.getByLabel('Browse revisions').selectOption('r2');
  await page.getByText(/11 × 12 × 8 mm .* SHA-256 verified/).waitFor();
  await visible('Fits now');
  assert.deepEqual(await page.locator('.attempt .notes').allTextContents(),['Fits now','<b>Too tight</b>']);
  assert.match(await page.locator('.settings').first().textContent(),/0.2 mm layers · 0% infill/);
  const photo=page.locator('.attachment img');
  await photo.scrollIntoViewIfNeeded();
  await photo.evaluate(img=>img.decode());
  assert.equal(await photo.evaluate(img=>img.naturalWidth),1);
  const downloaded=page.waitForEvent('download');
  await page.getByText('report.txt ↓').click();
  assert.equal(fs.readFileSync(await (await downloaded).path(),'utf8'),'first report');
  await part('r2').selectOption('broken.stl');
  await page.getByText(/Preview unavailable/).waitFor();
  await visible('Files & provenance');
  await part('r2').selectOption('box.stl');
  await page.getByText(/25 × 12 × 8 mm .* SHA-256 verified/).waitFor();
  for(const name of ['Front','Top','Side','Isometric','Zoom in','Zoom out','Reset view']) await button(name).click();
  await button('Wireframe').click();
  assert.equal(await button('Wireframe').getAttribute('aria-pressed'),'true');
  if(await page.evaluate(()=>document.fullscreenEnabled)){
    await button('Fullscreen').click();
    await button('Exit fullscreen').click();
  }
  await page.getByText('Compare revisions').click();
  await page.locator('canvas:visible').nth(1).waitFor();
  assert.equal(await part('r1').inputValue(),'box.stl');
  assert.equal(await part('r2').inputValue(),'box.stl');
  for(const label of ['Modified','Added','Removed','Fits now','No print attempts recorded.']) await visible(label);
  assert.deepEqual(await page.locator('.diff .changed').first().locator('td').allTextContents(),['20 mm','25 mm']);
  const pixels=()=>page.evaluate(async()=>{
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    return Array.from(document.querySelectorAll('canvas'),c=>c.toDataURL());
  });
  const before=await pixels();
  await page.locator('canvas').first().press('ArrowRight');
  const after=await pixels();
  for(const i of [0,1]) assert.ok(before[i]!==after[i], 'both linked meshes must rotate');
  await part('r2').selectOption('lid.STL');
  await page.getByText(/11 × 12 × 8 mm .* SHA-256 verified/).waitFor();
  assert.equal(await part('r1').inputValue(),'box.stl');
  await fits();
  await page.setViewportSize({width:375,height:740});
  await fits();
  await page.getByText('⇄ Swap').click();
  await page.waitForURL('**/?project=box&revision=r1&compare=r2');
  await page.getByLabel('From',{exact:true}).selectOption(longestRevision);
  await visible('No STL supplied for this revision.');
  await page.locator('canvas:visible').waitFor();
  await page.getByText('⇄ Swap').click();
  await visible('← Back to '+longestRevision);
  await fits();
  await page.getByText('⇄ Swap').click();
  await page.getByText('← Back to r1').click();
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
  await visible('Print history unavailable — Bad report');
  await button('Retry loading reports').click();
  await visible('Report second is unreadable.');
  await visible('<b>Too tight</b>');
  await visible('Second');
  await visible('Files & provenance');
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
  await page.reload();
  await visible('Print 18');
  await visible('Report second is unreadable.');
  assert.equal(await page.locator('.attempt').count(),20);
  await button('Load older reports').click();
  await visible('<b>Too tight</b>');
  await visible('Print 18');
  assert.equal(await page.locator('.attempt').count(),21);
  assert.equal(await button('Load older reports').isVisible(),false);
  assert.deepEqual(errors,[]);
});

test('catalog, generated previews, favorites, assembly, printer fit and ZIP', {timeout:60000}, async t=>{
  const dir=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),'printbench-library-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const server=fixture(dir);
  t.after(()=>server.kill());
  const [line]=await once(createInterface({input:server.stdout}),'line');
  const {url}=JSON.parse(line);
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
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const visible=text=>page.getByText(text,{exact:true}).first().waitFor();
  const button=name=>page.getByRole('button',{name,exact:true});
  const titles=()=>page.locator('.project-card h3').allTextContents();
  const fits=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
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
  await button('★ Favorites').click();
  assert.deepEqual(await titles(),['Camera bracket']);
  await page.reload();
  await visible('1 project');
  assert.equal(await button('Favorite Camera bracket').getAttribute('aria-pressed'),'true');
  await button('Clear filters').click();
  await button('Needs testing').click();
  assert.deepEqual((await titles()).sort(),['Camera bracket','Test box']);
  await page.getByLabel('Published physical status').selectOption('passed');
  await visible('No projects match these filters.');
  await button('Clear filters').click();
  await page.getByLabel('Published slicer status').selectOption('passed');
  assert.deepEqual(await titles(),['Adapter']);
  await button('Clear filters').click();
  await page.getByLabel('Search projects').fill('HINGE adjustable');
  await visible('1 project');
  assert.deepEqual(await titles(),['Camera bracket']);
  await page.getByLabel('Filter by tag').selectOption('electronics');
  await page.setViewportSize({width:375,height:780});
  await fits();
  await page.getByText('Camera bracket',{exact:true}).click();
  await page.getByText(/Surface area ·/).waitFor();
  await button('Check mesh for v1').click();
  await page.getByText(/Estimated volume · 400 mm³/).waitFor();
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
  assert.deepEqual(errors,[]);
});

test('library preserves hidden previews, historical tags, Unicode queries and search recovery', {timeout:60000}, async t=>{
  const dir=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),'printbench-filters-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const server=fixture(dir);
  t.after(()=>server.kill());
  const [line]=await once(createInterface({input:server.stdout}),'line');
  const {url}=JSON.parse(line);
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
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1400,height:1000}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const button=name=>page.getByRole('button',{name,exact:true});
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
  await button('★ Favorites').click();
  assert.equal(await page.locator('.project-card').count(),0);
  resume();
  await page.waitForLoadState('networkidle');
  await clear.click();
  await page.locator('.cover canvas').nth(2).waitFor();
  assert.equal(started,3);
  await button('Needs testing').click();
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
  assert.deepEqual(errors,[]);
});
