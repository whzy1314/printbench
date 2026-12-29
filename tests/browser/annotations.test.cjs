const test = require('node:test');
const assert = require('node:assert/strict');
const {spawn, execFileSync} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {createInterface} = require('node:readline');
const {chromium} = require('playwright');

test('surface pins persist on the correct revision and file, following camera and original geometry', async t=>{
  const dir=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),'printbench-annotations-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const args=['-m','printbench','--data',join(dir,'library')];
  const write=(name,data)=>fs.writeFileSync(join(dir,name),data);
  write('lid.stl','solid lid\nvertex 80 40 9\nvertex 120 40 9\nvertex 100 80 9\nendsolid lid');
  // Two overlapping instances. A top-view ray should hit the higher plate, in millimetres.
  execFileSync('python3',['-c',`
import zipfile
with zipfile.ZipFile('plates.3mf','w') as z:
    z.writestr('3D/3dmodel.model','''<model unit="centimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
    <resources><object id="1" type="model"><mesh><vertices>
    <vertex x="0" y="0" z="0"/><vertex x="4" y="0" z="0"/><vertex x="2" y="4" z="0"/>
    </vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources>
    <build><item objectid="1"/><item objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 2"/></build></model>''')`],{cwd:dir});
  for (const revision of ['r1','r2']) {
    write('spec.json',JSON.stringify({id:'lid',name:'Lid',revision,requirements:['Fit'],notes:'Test',
      dimensions_mm:[40,40,20],artifacts:['lid.stl','plates.3mf']}));
    execFileSync('python3',[...args,'publish','--spec',join(dir,'spec.json'),'--source',dir]);
  }
  async function serve(writable) {
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('PRINTBENCH_')));
    if (writable) env.PRINTBENCH_MANAGEMENT_ANONYMOUS='1';
    const child=spawn('python3',['-u',...args,'serve','--port','0'],{env,stdio:['ignore','pipe','inherit']});
    t.after(()=>child.kill());
    const [line]=await once(createInterface({input:child.stdout}),'line');
    return JSON.parse(line).url;
  }
  const url=await serve(true);
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({reducedMotion:'reduce',hasTouch:true});
  page.setDefaultTimeout(8000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const button=name=>page.getByRole('button',{name,exact:true});
  const click=name=>button(name).click();
  const canvas=page.locator('.model-window canvas');
  const frames=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  const notes=async revision=>(await page.request.get(url+'/api/projects/lid/revisions/'+revision+'/annotations')).json();
  const part=page.getByLabel('Part for r1');
  const comment=page.getByLabel('Annotation',{exact:true});
  const pin=button('Show annotation 1');
  const text='Loosen <b>this</b> edge by 0.2 mm';
  const open=async()=>{
    await click('Add pin');
    await comment.waitFor();
  };
  await page.goto(url+'/?project=lid&revision=r1');
  await canvas.waitFor();
  await click('Top');
  await open();
  await canvas.click({position:{x:30,y:60}});
  await page.getByText(/No surface here/).waitFor();
  assert.ok(await button('Save annotation').isDisabled());
  const {width,height}=await canvas.boundingBox();
  const offset=5*Math.min(width,height-56)*0.8/Math.hypot(40,40);
  await canvas.tap({position:{x:width/2+offset,y:(height-56)/2}});
  await comment.fill(text);
  await click('Save annotation');
  await pin.waitFor();
  const [record]=await notes('r1');
  assert.equal(record.file,'lid.stl');
  assert.equal(record.text,text);
  assert.ok(record.point.every((n,i)=>Math.abs(n-[105,60,9][i])<0.4));
  assert.deepEqual(await notes('r2'),[]);
  const displacement=async()=>{
    await frames();
    const p=await pin.boundingBox(), c=await canvas.boundingBox();
    return p.x+p.width/2-c.x-c.width/2;
  };
  assert.ok(Math.abs(await displacement()-offset)<2);
  await click('Zoom in');
  assert.ok(Math.abs(await displacement()-offset*1.2)<2);
  await click('Side');
  assert.ok(Math.abs(await displacement())<2);
  await page.reload();
  await pin.click();
  await page.getByText(text,{exact:true}).waitFor();
  assert.equal(await page.locator('.pin-list b').count(),0);
  assert.equal(await page.locator('.pin-list button').getAttribute('aria-pressed'),'true');

  await part.selectOption('plates.3mf');
  await page.getByLabel('Select piece').waitFor();
  assert.equal(await pin.count(),0);
  await click('Top');
  await open();
  await canvas.press('Enter');
  await comment.fill('Top plate');
  await click('Save annotation');
  await pin.waitFor();
  const plate=(await notes('r1')).find(n=>n.file==='plates.3mf');
  assert.ok(plate.point.every(n=>Math.abs(n-20)<1e-5));
  await page.getByLabel('Select piece').selectOption('1');
  await click('Isolate');
  await page.getByText(/Reset pieces to use pins/).waitFor();
  assert.ok(await pin.isHidden() && await button('Add pin').isDisabled());
  await click('Show all');
  await pin.waitFor();
  await click('Move');
  await canvas.press('ArrowLeft');
  await click('Move');
  await page.getByText(/Reset pieces to use pins/).waitFor();
  assert.ok(await pin.isHidden() && await button('Add pin').isDisabled());
  await click('Reset pieces');
  await pin.waitFor();
  await part.selectOption('assembly');
  await page.getByText(/3 triangles · SHA-256 verified/).waitFor();
  assert.equal(await button('Add pin').count(),0);

  await part.selectOption('lid.stl');
  await open();
  await canvas.press('ArrowRight');
  await canvas.press('Enter');
  await comment.fill('Unsaved');
  write('attempt.json',JSON.stringify({id:'fit',printer:'A',material:'PETG',result:'passed',feedback:'Fits'}));
  execFileSync('python3',[...args,'record-attempt','lid','--revision','r1','--spec',join(dir,'attempt.json')]);
  await click('Save annotation');
  await page.getByText(/project changed/).waitFor();
  assert.equal(await comment.inputValue(),'Unsaved');
  assert.ok(await button('Cancel').isEnabled());
  assert.equal((await notes('r1')).length,2);
  await click('Save annotation');
  await button('Show annotation 2').waitFor();
  assert.equal((await notes('r1'))[2].text,'Unsaved');
  write(join('library','lid','annotations','r1',plate.id,'manifest.json'),'damaged');
  await page.setViewportSize({width:375,height:740});
  const readonly=await serve(false);
  await page.goto(readonly+'/?project=lid&revision=r1');
  await pin.waitFor();
  await page.getByText(/Unreadable annotations/).filter({hasText:plate.id}).waitFor();
  await button('Show annotation 2').waitFor();
  assert.equal(await button('Add pin').count(),0);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.addInitScript(()=>{
    const get=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(type,...args) {
      return type==='webgl2' ? null : get.call(this,type,...args);
    };
  });
  await page.goto(url+'/?project=lid&revision=r1');
  await page.getByText(/Surface pins require/).waitFor();
  await page.getByText(text,{exact:true}).waitFor();
  assert.ok(await pin.isHidden() && await button('Add pin').isDisabled());
  assert.deepEqual(errors,[]);
});
