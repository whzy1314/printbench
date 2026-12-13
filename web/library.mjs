import {app, el, link, enc, projectURL, fileURL, api, icon, toast, remember, preference} from './api.mjs';
import {loadMesh} from './preview.mjs';
import {projectTriangles, paintTriangles, VIEWS, COLORS} from './viewer.mjs';

const favoritesKey='printbench.favorites.v1';

function checkState(p) {
  const physical=p.latest_attempt ? p.latest_attempt.result : p.status.physical;
  const checks=[physical,p.status.mesh,p.status.slicer];
  if(checks.includes('failed')) return 'failed';
  return checks.every(value=>value==='passed')?'passed':'pending';
}

const needsTesting=p=>checkState(p)!=='passed';

// Only download model bytes for visible cards. Keep at most two previews in flight.
function thumbnailQueue() {
  const jobs=new Map(), pending=new Set();
  let active=0;
  const observer=new IntersectionObserver(entries=>{
    for(const {target,isIntersecting} of entries){
      if(isIntersecting && jobs.has(target)) pending.add(target);
      else pending.delete(target);
    }
    pump();
  },{rootMargin:'120px'});
  function pump(){
    while(active<2 && pending.size){
      const [node]=pending;
      pending.delete(node);
      if(!node.isConnected) continue;
      observer.unobserve(node);
      const p=jobs.get(node);
      jobs.delete(node);
      active++;
      draw(node,p).catch(()=>{ node.textContent='Preview unavailable'; }).finally(()=>{active--; pump();});
    }
  }
  async function draw(node,p) {
    const part=p.stl || p.three_mf;
    const mesh=await loadMesh(p,part,AbortSignal.timeout(30000));
    const canvas=el('canvas');
    canvas.width=720;
    canvas.height=420;
    canvas.setAttribute('role','img');
    canvas.setAttribute('aria-label','Isometric preview of '+part.name);
    const colors=[COLORS.Jade,COLORS.Sky,COLORS.Iris,COLORS.Amber,COLORS.Rose];
    const color=colors[Array.from(p.id).reduce((sum,c)=>sum+c.charCodeAt(0),0)%colors.length];
    const args=[mesh,...VIEWS.Isometric,1.22,canvas.width,canvas.height];
    const triangles=projectTriangles(...args);
    const ctx=canvas.getContext('2d');
    if(triangles.length) paintTriangles(ctx,triangles,false,color);
    else paintTriangles(ctx,projectTriangles(...args,undefined,true),true,color);
    node.replaceChildren(canvas,el('span',part.name,'part-caption'));
  }
  return (node,p)=>{
    if(!p.stl && !p.three_mf) {
      node.replaceChildren(icon('file-box',38),el('span',p.part_count?'Preview exceeds size limit':'No preview model'));
      return;
    }
    node.textContent='Loading preview…';
    jobs.set(node,p);
    observer.observe(node);
  };
}

function projectCard(p,favorites,toggle,enqueue){
  const card=el('article',undefined,'project-card');
  const open=link('',projectURL(p.id),'card-open');
  const cover=el('div',undefined,'cover');
  if(p.thumbnail){
    const img=el('img');
    img.alt=p.name+' thumbnail';
    img.loading='lazy';
    img.addEventListener('error',()=>enqueue(cover,p),{once:true});
    img.src=fileURL(p,p.thumbnail);
    cover.append(img);
  } else enqueue(cover,p);
  const star=el('button',undefined,'star');
  star.title='Favorite '+p.name;
  star.setAttribute('aria-label',star.title);
  star.append(icon('star',17));
  function update(){ star.setAttribute('aria-pressed',String(favorites.has(p.id))); }
  update();
  star.onclick=()=>{ toggle(p.id); update(); };
  const download=link('','/api/projects/'+enc(p.id)+'/revisions/'+enc(p.revision)+'/archive.zip','quick-download');
  download.title='Download '+p.name+' ZIP';
  download.setAttribute('aria-label',download.title);
  download.download=p.id+'-'+p.revision+'.zip';
  download.append(icon('download',16));
  const body=el('div',undefined,'card-body');
  const title=el('div',undefined,'card-title');
  title.append(el('h3',p.name),el('span',p.revision,'revision-label'));
  title.title=p.id+' / '+p.revision;
  const dimensions=el('p',p.dimensions_mm.join(' × ')+' mm · '+p.part_count+' part'+(p.part_count===1?'':'s'),'muted');
  const bottom=el('div',undefined,'card-bottom');
  const state=checkState(p);
  const [label,glyph]={
    failed:['Failed check','circle-x'],
    pending:['Needs testing','circle-dashed'],
    passed:['Checks passed','circle-check']
  }[state];
  const tag=el('span',label,'check-summary '+state);
  tag.prepend(icon(glyph,15));
  tag.title=['mesh','slicer','physical'].map(key=>key+' · '+p.status[key]).join(', ');
  if(p.latest_attempt){
    const latest='Latest print · '+(p.latest_attempt.result||'unavailable');
    tag.title+=' · '+latest;
    dimensions.append(el('span',latest,'latest-print'));
  }
  tag.setAttribute('aria-label',label+'. '+tag.title);
  const date=el('time',new Date(p.updated_at).toLocaleDateString(undefined,{month:'short',day:'numeric',year:'numeric'}));
  date.dateTime=p.updated_at;
  bottom.append(tag,date);
  body.append(title,dimensions);
  if(p.tags.length){
    const tags=el('div',undefined,'tags');
    tags.title=p.tags.map(t=>'#'+t).join(' ');
    for(const name of p.tags.slice(0,2)) tags.append(el('span','#'+name));
    if(p.tags.length>2) tags.append(el('span','+'+(p.tags.length-2)));
    body.append(tags);
  }
  body.append(bottom);
  open.append(cover,body);
  card.append(open,download,star);
  return card;
}

function showCollections(projects){
  const counts=new Map();
  for(const p of projects) for(const tag of p.tags) counts.set(tag,(counts.get(tag)||0)+1);
  const list=el('div',undefined,'collection-list');
  for(const [tag,n] of [...counts].sort(([a],[b])=>a.localeCompare(b))){
    const item=link('','/?tag='+enc(tag),'panel');
    item.append(icon('folder-closed',27),el('h2','#'+tag),el('span',total(n),'muted'));
    list.append(item);
  }
  if(!counts.size) list.append(empty('No collections yet','Add tags when publishing a revision to group related projects.'));
  app.append(list);
}

function dashboard(projects,favorites){
  const stats=el('div',undefined,'dashboard-stats');
  for(const [name,glyph,href,count] of [
    ['All projects','boxes','/',projects.length],
    ['Favorites','star','/?favorites=1',projects.filter(p=>favorites.has(p.id)).length],
    ['Needs testing','flask-conical','/?needs=1',projects.filter(needsTesting).length],
    ['Checks passed','circle-check','/?ready=1',projects.filter(p=>!needsTesting(p)).length]
  ]){
    const item=link('',href,'panel');
    item.append(icon(glyph,20),el('span',name),el('strong',count));
    stats.append(item);
  }
  return stats;
}

function total(n){ return n+' project'+(n===1?'':'s'); }

function empty(title,description){
  const node=el('div',undefined,'empty-library panel');
  node.append(icon('package-open',36),el('h2',title),el('p',description,'muted'));
  return node;
}

function favoritesSet(){
  try{
    const stored=JSON.parse(localStorage.getItem(favoritesKey)||'[]');
    if(Array.isArray(stored)) return new Set(stored);
  }catch { /* A malformed preference must not block the library. */ }
  return new Set();
}

export async function library(params,publishing){
  const search=document.querySelector('input[name=q]');
  const limitQuery=value=>Array.from(value).slice(0,256).join('');
  if(!search.value) search.value=limitQuery(params.get('q')||'');
  const catalog=await api('/api/catalog');
  const view=params.get('view');
  const favorites=favoritesSet();
  const enqueue=thumbnailQueue();
  const title=el('h1','Project library');
  const warning=el('div',undefined,'catalog-warnings');
  function showWarnings(issues){
    warning.replaceChildren(...issues.map(issue=>el('p',issue)));
  }
  showWarnings(catalog.warnings);
  const grid=el('div',undefined,'library');
  const cards=new Map();
  let summary;
  function toggle(id){
    if(favorites.has(id)) favorites.delete(id);
    else favorites.add(id);
    try { localStorage.setItem(favoritesKey,JSON.stringify([...favorites])); }
    catch { toast('Favorites will last until this page closes.'); }
    if(view==='dashboard'){
      const next=dashboard(catalog.projects,favorites);
      summary.replaceWith(next);
      summary=next;
    }else if(view!=='recent'&&enabled('favorites')) render();
  }
  function draw(projects){
    const nodes=projects.map(p=>{
      const key=JSON.stringify(p);
      if(!cards.has(key)) cards.set(key,projectCard(p,favorites,toggle,enqueue));
      return cards.get(key);
    });
    if(!nodes.length){
      if(catalog.projects.length){
        nodes.push(empty('No projects match these filters.','Try another search or clear the active filters.'));
      }else if(catalog.warnings.length){
        nodes.push(empty('No readable projects','Check the library warnings before publishing new revisions.'));
      }else{
        const welcome=empty('No projects yet','Start with your model files or restore an exported project.');
        const inspect=link('Inspect a project ZIP','/?view=import&zip=1','button');
        inspect.prepend(icon('file-archive',16));
        welcome.append(inspect);
        nodes.push(welcome);
      }
    }
    grid.replaceChildren(...nodes);
  }
  app.replaceChildren(title,warning);
  if(view==='collections'){
    title.textContent='Collections';
    showCollections(catalog.projects);
    return;
  }
  const recent=(a,b)=>b.updated_at.localeCompare(a.updated_at);
  if(view==='dashboard'||view==='recent'){
    title.textContent=view==='dashboard'?'Dashboard':'Recently updated';
    if(view==='dashboard'){
      summary=dashboard(catalog.projects,favorites);
      app.append(summary);
    }
    const bar=el('div',undefined,'recent-heading');
    bar.append(view==='dashboard'?el('h2','Recently updated'):el('p','Last 12 projects by revision or print activity','muted'),
      link('View all projects','/'));
    app.append(bar,grid);
    draw(catalog.projects.sort(recent).slice(0,view==='dashboard'?6:12));
    return;
  }

  const controls=el('div',undefined,'library-actions');
  const count=el('span',undefined,'library-count');
  count.setAttribute('role','status');
  const heading=el('div',undefined,'library-heading');
  heading.append(title,count,controls);
  app.prepend(heading);
  const filters=el('dialog',undefined,'filters');
  filters.setAttribute('aria-label','Project filters');
  const close=el('button','Done','primary');
  close.onclick=()=>filters.close();
  const open=el('button','Filters');
  open.prepend(icon('sliders-horizontal',16));
  open.onclick=()=>filters.showModal();
  filters.append(el('h2','Filter projects'));
  const choices={};
  function menu(key,label,options,container=filters){
    const select=el('select');
    select.setAttribute('aria-label',label);
    for(const [value,text] of options) select.add(new Option(text,value));
    select.value=params.get(key)||'';
    if(select.selectedIndex<0) select.selectedIndex=0;
    select.onchange=render;
    if(container===filters){
      const field=el('label',label);
      field.append(select);
      container.append(field);
    }else container.append(select);
    choices[key]=select;
  }
  menu('sort','Sort projects',[['','Recently updated'],['name','Name A–Z'],['oldest','Oldest first']],controls);
  const tags=new Set(catalog.projects.flatMap(p=>p.tags));
  // A bookmarked historical tag may have no matches on current revisions.
  const selectedTag=params.get('tag')||'';
  if(/^[a-z0-9][a-z0-9-]{0,63}$/.test(selectedTag)) tags.add(selectedTag);
  menu('tag','Filter by tag',[['','All tags'],...[...tags].sort().map(tag=>[tag,'#'+tag])]);
  const checks=['mesh','slicer','physical'];
  for(const key of checks){
    menu(key,'Published '+key+' status',[['','Any status'],
      ...['passed','failed','not-tested','unknown'].map(value=>[value,value])]);
  }
  const flags={};
  const enabled=key=>flags[key].getAttribute('aria-pressed')==='true';
  const buttons=el('div',undefined,'flag-buttons');
  for(const [key,text] of [['favorites','Favorites'],['needs','Needs testing'],['ready','Checks passed']]){
    const button=el('button',text);
    button.setAttribute('aria-pressed',String(params.get(key)==='1'));
    button.onclick=()=>{
      button.setAttribute('aria-pressed',String(!enabled(key)));
      if(key!=='favorites') flags[key==='needs'?'ready':'needs'].setAttribute('aria-pressed','false');
      render();
    };
    flags[key]=button;
    buttons.append(button);
  }

  const save=el('button','Save filters');
  const restore=el('button','Load saved');
  const saved=()=>preference('filters','');
  restore.disabled=!saved();
  save.onclick=()=>{
    const stored=remember('filters',location.search||'?');
    restore.disabled=!saved();
    filters.close();
    if(stored) toast('Filters saved on this device');
  };
  restore.onclick=()=>{ location.href='/?'+new URLSearchParams(saved()); };
  const footer=el('div',undefined,'filter-footer');
  footer.append(save,restore,close);
  filters.append(buttons,footer);
  const switcher=el('div',undefined,'view-switch');
  function changeView(name){
    grid.classList.toggle('list-view',name==='list');
    for(const button of switcher.children) button.setAttribute('aria-pressed',String(button.value===name));
  }
  for(const [value,glyph] of [['grid','layout-grid'],['list','list']]){
    const button=el('button');
    button.value=value;
    button.title=value==='grid'?'Grid view':'List view';
    button.setAttribute('aria-label',button.title);
    button.append(icon(glyph,17));
    button.onclick=()=>{ changeView(value); remember('view',value); };
    switcher.append(button);
  }
  changeView(preference('view','grid')==='list'?'list':'grid');
  controls.append(open,switcher);
  const create=link(publishing?'New project':'Prepare project','/?view=import','button primary');
  create.prepend(icon('plus',16));
  controls.append(create);
  const active=el('div',undefined,'active-filters');
  const clear=el('button','Clear filters','clear');
  clear.onclick=()=>{
    search.value='';
    for(const select of Object.values(choices)) select.selectedIndex=0;
    for(const button of Object.values(flags)) button.setAttribute('aria-pressed','false');
    find();
  };
  const message=el('span',undefined,'search-status');
  message.setAttribute('role','status');
  app.append(filters,active,message,grid);
  let projects=catalog.projects;
  function render(){
    const state=new URLSearchParams();
    if(search.value.trim()) state.set('q',search.value.trim());
    for(const [key,select] of Object.entries(choices)) if(select.value) state.set(key,select.value);
    for(const key of Object.keys(flags)) if(enabled(key)) state.set(key,'1');
    history.replaceState(null,'',state.size?'/?'+state:'/');
    const current=enabled('favorites')?'favorites':enabled('needs')?'needs':'library';
    for(const a of document.querySelectorAll('[data-page]')){
      if(a.dataset.page===current) a.setAttribute('aria-current','page');
      else a.removeAttribute('aria-current');
    }
    title.textContent=enabled('favorites')?'Favorites':enabled('needs')?'Needs testing':'Project library';
    document.title=title.textContent+' · PrintBench';
    active.replaceChildren();
    for(const [key,value] of state){
      const label=key==='q'?value:flags[key]?.textContent||
        (checks.includes(key)?key+' · ':'')+choices[key].selectedOptions[0].text;
      const chip=el('button',undefined,'filter-chip');
      chip.append(el('span',label),icon('x',14));
      chip.setAttribute('aria-label','Remove '+label);
      chip.onclick=()=>{
        if(key==='q'){ search.value=''; find(); return; }
        if(flags[key]) flags[key].setAttribute('aria-pressed','false');
        else choices[key].selectedIndex=0;
        render();
      };
      active.append(chip);
    }
    if(state.size) active.append(clear);
    if(projects===null){
      count.textContent='Search unavailable';
      grid.replaceChildren();
      return;
    }
    const visible=projects.filter(p=>
      (!enabled('favorites')||favorites.has(p.id))&&(!enabled('needs')||needsTesting(p))&&
      (!enabled('ready')||!needsTesting(p))&&(!choices.tag.value||p.tags.includes(choices.tag.value))&&
      checks.every(key=>!choices[key].value||p.status[key]===choices[key].value));
    const sort=choices.sort.value;
    visible.sort((a,b)=>sort==='name'?a.name.localeCompare(b.name):sort==='oldest'?recent(b,a):recent(a,b));
    count.textContent=total(visible.length);
    draw(visible);
  }
  let timer,request;
  async function find(){
    clearTimeout(timer);
    request?.abort();
    const query=search.value.trim();
    if(!query){
      projects=catalog.projects;
      showWarnings(catalog.warnings);
      message.textContent='';
      render();
      return;
    }
    request=new AbortController();
    const {signal}=request;
    message.textContent='Searching…';
    try{
      const results=await api('/api/catalog?q='+enc(query),{signal});
      if(signal.aborted) return;
      projects=results.projects;
      showWarnings(results.warnings);
      message.textContent='';
    }catch(error){
      if(signal.aborted) return;
      projects=null;
      message.textContent='Search failed. '+error.message;
    }
    render();
  }
  search.form.onsubmit=e=>{ e.preventDefault(); find(); };
  search.oninput=()=>{
    if(search.value.length>256) search.value=limitQuery(search.value);
    request?.abort();
    clearTimeout(timer);
    timer=setTimeout(find,150);
  };
  await find();
}
