import {app, el, link, enc, projectURL, fileURL, api, statuses, heading} from './api.mjs';
import {loadMesh} from './preview.mjs';
import {projectTriangles, paintTriangles, VIEWS} from './viewer.mjs';

const favoritesKey='printbench.favorites.v1';

function needsTesting(p) {
  const physical=p.latest_attempt ? p.latest_attempt.result : p.status.physical;
  return [physical,p.status.mesh,p.status.slicer].some(value=>value!=='passed');
}

// Only download STL bytes for visible cards. Keep at most two previews in flight.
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
    const mesh=await loadMesh(p,p.stl,AbortSignal.timeout(30000));
    const canvas=el('canvas');
    canvas.width=720;
    canvas.height=420;
    canvas.setAttribute('role','img');
    canvas.setAttribute('aria-label','Isometric preview of '+p.stl.name);
    const args=[mesh,...VIEWS.Isometric,1.12,canvas.width,canvas.height];
    const triangles=projectTriangles(...args);
    const ctx=canvas.getContext('2d');
    if(triangles.length) paintTriangles(ctx,triangles);
    else paintTriangles(ctx,projectTriangles(...args,undefined,true),true);
    node.replaceChildren(canvas,el('span',p.stl.name,'part-caption'));
  }
  return (node,p)=>{
    if(!p.stl) {
      node.textContent=p.part_count?'Preview exceeds size limit':'No STL supplied';
      return;
    }
    node.textContent='Loading preview…';
    jobs.set(node,p);
    observer.observe(node);
  };
}

function projectCard(p, favorites, toggle, enqueue) {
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
  star.type='button';
  star.setAttribute('aria-label','Favorite '+p.name);
  function update(){
    const selected=favorites.has(p.id);
    star.setAttribute('aria-pressed',String(selected));
    star.textContent=selected?'★':'☆';
  }
  update();
  star.addEventListener('click',()=>{ toggle(p.id); update(); });
  const body=el('div',undefined,'card-body');
  body.append(el('p',p.id+' / '+p.revision,'eyebrow'),el('h3',p.name),
    el('p',p.dimensions_mm.join(' × ')+' mm','muted'));
  if(p.tags.length){
    const tags=el('div',undefined,'tags');
    for(const tag of p.tags) tags.append(el('span','#'+tag));
    body.append(tags);
  }
  body.append(statuses(p));
  if(p.latest_attempt) body.append(el('p','Latest print · '+(p.latest_attempt.result||'unavailable'),'muted'));
  const bottom=el('div',undefined,'card-bottom');
  const date=el('time',new Date(p.updated_at).toLocaleDateString(undefined,{month:'short',day:'numeric',year:'numeric'}),'muted');
  date.dateTime=p.updated_at;
  bottom.append(el('span','Open project →','card-action'), date);
  body.append(bottom);
  open.append(cover,body);
  card.append(open,star);
  return card;
}

export async function library(params) {
  const catalog=await api('/api/catalog');
  app.replaceChildren();
  heading('YOUR MAKER WORKSPACE','Project library','Browse revisions, inspect parts and track physical prints.');
  const controls=el('section',undefined,'filters');
  const toolbar=el('div',undefined,'search-bar'), filters=el('div',undefined,'filter-row');
  const search=el('input');
  search.type='search';
  const limitQuery=value=>Array.from(value).slice(0,256).join('');
  search.setAttribute('aria-label','Search projects');
  search.placeholder='Search projects, tags, requirements and notes';
  search.value=limitQuery(params.get('q')||'');
  const choices={};
  function menu(key,title,options,container=filters){
    const select=el('select');
    select.setAttribute('aria-label',title);
    for(const [value,text] of options){
      const option=el('option',text);
      option.value=value;
      select.append(option);
    }
    select.value=params.get(key)||'';
    if(select.selectedIndex<0) select.selectedIndex=0;
    select.addEventListener('change',render);
    container.append(select);
    choices[key]=select;
  }
  toolbar.append(search);
  menu('sort','Sort projects',[['','Recently updated'],['name','Name A–Z'],['oldest','Oldest first']],toolbar);
  const tagSet=new Set(catalog.projects.flatMap(p=>p.tags));
  // Historical revisions and saved links may name a tag no current project has.
  const selectedTag=params.get('tag')||'';
  if(/^[a-z0-9][a-z0-9-]{0,63}$/.test(selectedTag)) tagSet.add(selectedTag);
  const tags=[...tagSet].sort();
  menu('tag','Filter by tag',[['','All tags'],...tags.map(tag=>[tag,'#'+tag])]);
  const checks=['mesh','slicer','physical'];
  for(const key of checks){
    const title=key[0].toUpperCase()+key.slice(1);
    menu(key,'Published '+key+' status',[['',title+' · all'],
      ...['passed','failed','not-tested','unknown'].map(value=>[value,title+' · '+value])]);
  }
  const flags={};
  for(const [key,text] of [['needs','Needs testing'],['favorites','★ Favorites']]){
    const button=el('button',text);
    button.type='button';
    button.setAttribute('aria-pressed',String(params.get(key)==='1'));
    button.addEventListener('click',()=>{
      button.setAttribute('aria-pressed',String(!enabled(key)));
      render();
    });
    flags[key]=button;
    filters.append(button);
  }
  function enabled(key){ return flags[key].getAttribute('aria-pressed')==='true'; }
  const clear=el('button','Clear filters','clear');
  clear.type='button';
  clear.addEventListener('click',()=>{
    search.value='';
    for(const select of Object.values(choices)) select.selectedIndex=0;
    for(const button of Object.values(flags)) button.setAttribute('aria-pressed','false');
    find();
  });
  filters.append(clear);
  controls.append(toolbar,filters);
  const summary=el('div',undefined,'section-bar');
  const count=el('h2'), message=el('span',undefined,'muted');
  summary.append(count,message);
  const warning=el('div',undefined,'catalog-warnings');
  const grid=el('div',undefined,'library');
  app.append(controls,warning,summary,grid);
  function showWarnings(issues){
    warning.replaceChildren(...issues.map(issue=>el('p',issue)));
  }
  const favorites=new Set();
  try{
    const stored=JSON.parse(localStorage.getItem(favoritesKey)||'[]');
    if(Array.isArray(stored)) for(const id of stored) favorites.add(id);
  } catch { /* Private browsing may disable storage. */ }
  function toggle(id){
    if(favorites.has(id)) favorites.delete(id);
    else favorites.add(id);
    try { localStorage.setItem(favoritesKey,JSON.stringify([...favorites])); }
    catch { message.textContent='Favorites will last until this page closes.'; }
    if(enabled('favorites')) render();
  }
  const enqueue=thumbnailQueue();
  const cards=new Map();
  let projects=catalog.projects;
  function render(){
    const state=new URLSearchParams();
    if(search.value.trim()) state.set('q',search.value.trim());
    for(const [key,select] of Object.entries(choices)) if(select.value) state.set(key,select.value);
    for(const key of Object.keys(flags)) if(enabled(key)) state.set(key,'1');
    history.replaceState(null,'',state.size?'/?'+state:'/');
    clear.hidden=!state.size;
    if(projects===null){
      count.textContent='Search unavailable';
      grid.replaceChildren();
      return;
    }
    const visible=projects.filter(p=>
      (!enabled('favorites')||favorites.has(p.id)) && (!enabled('needs')||needsTesting(p)) &&
      (!choices.tag.value||p.tags.includes(choices.tag.value)) &&
      checks.every(key=>!choices[key].value||p.status[key]===choices[key].value));
    const sort=choices.sort.value;
    visible.sort((a,b)=>sort==='name'?a.name.localeCompare(b.name):
      (sort==='oldest'?1:-1)*a.updated_at.localeCompare(b.updated_at));
    count.textContent=visible.length+' project'+(visible.length===1?'':'s');
    grid.replaceChildren();
    for(const p of visible){
      const key=JSON.stringify(p);
      if(!cards.has(key)) cards.set(key,projectCard(p,favorites,toggle,enqueue));
      grid.append(cards.get(key));
    }
    if(!visible.length) grid.append(el('p',catalog.projects.length?'No projects match these filters.':'No projects yet. Publish a revision with the CLI.','muted'));
  }
  let timer, request;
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
      render();
    }catch(error){
      if(signal.aborted) return;
      projects=null;
      message.textContent='Search failed. '+error.message;
      render();
    }
  }
  search.addEventListener('input',()=>{
    if(search.value.length>256) search.value=limitQuery(search.value);
    request?.abort();
    clearTimeout(timer);
    timer=setTimeout(find,150);
  });
  await find();
}
