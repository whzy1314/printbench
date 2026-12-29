import {app, el, icon, link, api, projectURL, preference, remember, getTheme, setTheme} from './api.mjs';

const params=new URLSearchParams(location.search);
const view=params.has('project')?'project':params.get('view')||'library';
const sidebar=document.querySelector('#sidebar');
const nav=sidebar.querySelector('nav');
const topbar=document.querySelector('.topbar');
const search=topbar.querySelector('input');
const drawer=document.querySelector('#navigation');
const palette=document.querySelector('#commands');
const mobile=matchMedia('(max-width: 850px)');
const pages=[
  ['dashboard','Dashboard','layout-dashboard'],
  ['library','All projects','boxes'],
  ['favorites','Favorites','star','/?favorites=1'],
  ['recent','Recently updated','clock-3'],
  ['needs','Needs testing','flask-conical','/?needs=1'],
  ['collections','Collections','folders'],
  ['history','Print history','history'],
  ['printers','Printers','printer'],
  ['import','Import project','folder-input'],
  ['settings','Settings','settings']
].map(([key,name,glyph,url])=>({key,name,glyph,url:url||(key==='library'?'/':'/?view='+key)}));

function tool(name,glyph,action){
  const button=el('button',undefined,'tool');
  button.title=name;
  button.setAttribute('aria-label',name);
  button.append(icon(glyph,19));
  button.onclick=action;
  return button;
}

const themePreference=preference('theme','system');
document.documentElement.dataset.theme=['dark','light'].includes(themePreference)?themePreference:'system';
const collapsed=()=>document.body.classList.contains('compact');
document.body.classList.toggle('compact',preference('sidebar','')==='compact');
const toggle=tool('Toggle navigation','panel-left',()=>{
  if(mobile.matches){
    toggle.setAttribute('aria-expanded','true');
    return drawer.showModal();
  }
  document.body.classList.toggle('compact');
  toggle.setAttribute('aria-expanded',String(!collapsed()));
  remember('sidebar',collapsed()?'compact':'expanded');
});
function layout(){
  drawer.close();
  if(mobile.matches) drawer.append(sidebar);
  else document.body.insertBefore(sidebar,document.querySelector('.workspace'));
  toggle.replaceChildren(icon(mobile.matches?'menu':'panel-left',19));
  toggle.setAttribute('aria-expanded',String(!mobile.matches&&!collapsed()));
}
layout();
mobile.addEventListener('change',layout);
toggle.setAttribute('aria-controls','sidebar');
drawer.onclose=()=>{ if(mobile.matches) toggle.setAttribute('aria-expanded','false'); };
drawer.addEventListener('click',e=>{ if(e.target===drawer) drawer.close(); });
sidebar.prepend(tool('Close navigation','x',()=>drawer.close()));
for(const {key,name,glyph,url} of pages){
  if(key==='dashboard'||key==='history') nav.append(el('p',key==='dashboard'?'Library':'Workshop','eyebrow'));
  const item=link('',url,'nav-link');
  item.dataset.page=key;
  item.title=name;
  item.setAttribute('aria-label',name);
  item.append(icon(glyph),el('span',name));
  if(key===view) item.setAttribute('aria-current','page');
  nav.append(item);
}
const local=el('div',undefined,'workspace-info');
const capabilities = api('/api/capabilities',{redirect:'error',signal:AbortSignal.timeout(5000)}).catch(() => null);
const publishing = capabilities.then(c => isSecureContext && c?.publish === true);
publishing.then(enabled => {
  local.append(icon('hard-drive'),el('span',enabled?'Publishing enabled':'Read-only library'));
  local.title=enabled?'Publish projects and revisions here.':'Browser publishing is disabled.';
});
sidebar.append(local);
topbar.prepend(toggle);
search.before(icon('search'));
const launcher=tool('Command palette','command',openPalette);
launcher.append(el('span','Commands'),el('kbd',/Mac/.test(navigator.platform)?'⌘ K':'Ctrl K'));
const theme=tool('Change theme','sun',()=>{
  const dark=matchMedia('(prefers-color-scheme: dark)').matches;
  setTheme(getTheme()==='dark'||(getTheme()==='system'&&dark)?'light':'dark');
});
theme.append(icon('moon',19));
topbar.append(launcher,theme);

const commandInput=palette.querySelector('input');
const results=palette.querySelector('#results');
let catalog,loadingCommands;
function renderCommands(){
  const query=commandInput.value.trim().toLowerCase();
  const entries=[...pages,...(catalog?.projects||[]).map(p=>({
    name:p.name,glyph:'box',url:projectURL(p.id),hint:p.id+' / '+p.revision
  }))];
  results.replaceChildren();
  for(const {name,glyph,url,hint} of entries){
    if(!(name+' '+(hint||'')).toLowerCase().includes(query)) continue;
    const row=link('',url);
    row.append(icon(glyph),el('span',name));
    if(hint) row.append(el('small',hint,'muted'));
    results.append(row);
    if(results.childElementCount>=50) break;
  }
  if(!results.childElementCount) results.append(el('p','No matches','muted'));
  if(catalog===null) results.append(el('p','Project search unavailable','muted'));
}
async function openPalette(){
  if(palette.open || document.querySelector('dialog[open]') || document.fullscreenElement) return;
  commandInput.value='';
  renderCommands();
  palette.showModal();
  commandInput.focus();
  if(catalog || loadingCommands) return;
  loadingCommands=true;
  try { catalog=await api('/api/catalog'); } catch { catalog=null; }
  loadingCommands=false;
  if(palette.open && document.activeElement===commandInput) renderCommands();
}
commandInput.oninput=renderCommands;
palette.addEventListener('keydown',event=>{
  if(event.key==='Enter'&&event.target===commandInput){
    event.preventDefault();
    results.querySelector('a')?.click();
  }
  if(!['ArrowUp','ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  const options=[commandInput,...results.querySelectorAll('a')];
  const i=options.indexOf(document.activeElement);
  options[(i+(event.key==='ArrowUp'?-1:1)+options.length)%options.length].focus();
});
palette.addEventListener('click',event=>{if(event.target===palette) palette.close();});
document.addEventListener('keydown',event=>{
  if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'){
    event.preventDefault();
    openPalette();
  }else if(event.key==='/'&&!event.target.matches('input, textarea, select, [contenteditable]')&&
           !document.querySelector('dialog[open]')&&!document.fullscreenElement){
    event.preventDefault();
    search.focus();
  }
});

try {
  const title=pages.find(page=>page.key===view)?.name;
  if(title) document.title=title+' · PrintBench';
  if(view==='project'){
    const {detail}=await import('./detail.mjs');
    await detail(params.get('project'),params.get('revision'),params.get('compare'),await publishing);
  }else if(view==='history'){
    const {journal}=await import('./journal.mjs');
    await journal();
  }else if(view==='import'){
    const {importProject}=await import('./upload.mjs');
    await importProject(params,await publishing);
  }else if(['printers','settings'].includes(view)){
    const {printers,settings}=await import('./tools.mjs');
    if(view==='settings'){
      const info=await capabilities;
      settings(info?.version,info?.commit);
    }else printers();
  }else{
    const {library}=await import('./library.mjs');
    await library(params,await publishing);
  }
} catch(error) {
  app.replaceChildren(el('h1','Unable to load workspace'),el('p',error.message),link('Return to library','/'));
}
