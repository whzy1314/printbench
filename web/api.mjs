import icons from './icons.mjs';
const app=globalThis.document?.querySelector('#app');
function el(tag,text,className){const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(className)node.className=className;return node;}
function link(text,href,className){const node=el('a',text,className);node.href=href;return node;}
const enc=encodeURIComponent;
const projectURL=(id,rev)=>`/?project=${enc(id)}${rev?`&revision=${enc(rev)}`:''}`;
const fileURL=(p,name)=>`/api/projects/${enc(p.id)}/revisions/${enc(p.revision)}/files/${enc(name)}`;
async function api(path,options){const response=await fetch(path,options);if(!response.ok)throw Error((await response.json()).error||'Request failed');return response.json();}
function statuses(p){
  const group=el('div',undefined,'statuses');
  for(const key of ['mesh','slicer','physical']){
    const value=p.status[key]||'unknown', badge=el('span',`${key[0].toUpperCase()+key.slice(1)} · ${value}`,`status ${value}`);
    badge.prepend(icon(value==='passed'?'circle-check':value==='failed'?'circle-x':'circle-dashed',14));
    group.append(badge);
  }
  return group;
}
export {app, el, link, enc, projectURL, fileURL, api, statuses};

export const validID = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
export const management = id => '/manage/v1/projects/' + enc(id);
export const sameOrigin = {mode:'same-origin', redirect:'error', cache:'no-store'};

export async function projectState(id) {
  const state = await fetch(management(id) + '/state', sameOrigin);
  const etag = state.headers.get('ETag');
  if (!state.ok || !/^"[a-f0-9]{32}"$/.test(etag)) throw Error('Cannot read the current project state.');
  const {current, archived, recommended} = await state.json();
  if (archived || !validID(current) || (recommended !== undefined && !validID(recommended))) throw Error('This project is unavailable.');
  return {id, current, recommended, etag};
}

// A rejected draft can be submitted again by the user. Never rebase inherited files.
export async function refreshConflict(state, revision) {
  let latest;
  try { latest = await projectState(state.id); }
  catch { return 'The project changed. Could not check its current state. Your draft is still here.'; }
  if (!revision && state.current !== latest.current)
    return 'The project changed. Start a new draft from ' + latest.current + ' before publishing. Your draft is still here.';
  state.etag = latest.etag;
  return revision
    ? 'The project changed. Review your draft and save again to record it on ' + revision + '.'
    : 'The project changed, but ' + state.current + ' is still current. Review your draft and publish again.';
}

// File bytes follow the length-prefixed UTF-8 metadata in manifest order.
export function frameBody(spec, sizes, files) {
  const meta = new TextEncoder().encode(JSON.stringify({spec, sizes}));
  if (meta.length > 1024 ** 2) throw Error('Project metadata must fit within 1 MiB.');
  const prefix = new DataView(new ArrayBuffer(4));
  prefix.setUint32(0, meta.length);
  return new Blob([prefix, meta, ...files], {type:'application/octet-stream'});
}

export async function putRecord(project, kind, spec, state, files=[]) {
  const path = management(project.id) + '/revisions/' + enc(project.revision) + '/' + kind;
  const body = frameBody(spec, files.map(f => f.size), files);
  const unknown = 'Could not confirm the save. Check the revision before retrying.';
  let response;
  try {
    response = await fetch(path, {...sameOrigin, method:'PUT', headers:{'If-Match':state.etag}, body});
  } catch { throw Error(unknown); }
  if (response.status === 412) throw Error(await refreshConflict(state, project.revision));
  if (response.status === 409) throw Error('Save conflict. Check the revision before trying again.');
  if (response.status === 400) throw Error('Check the fields and filenames before saving.');
  if (response.status === 413) throw Error('The upload exceeds the server limit.');
  if (response.status !== 201) throw Error(unknown);
  const record = await response.json().catch(() => null);
  if (record?.project !== project.id || record.id !== spec.id || record.revision !== project.revision)
    throw Error(unknown);
  return record;
}

export function icon(name,size=18){
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  for(const [key,value] of Object.entries({
    width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',
    'stroke-width':1.8,'stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':true
  })) svg.setAttribute(key,value);
  for(const [tag,attrs] of icons[name]){
    const shape=document.createElementNS(svg.namespaceURI,tag);
    for(const [key,value] of Object.entries(attrs)) shape.setAttribute(key,value);
    svg.append(shape);
  }
  return svg;
}

export function preference(key,fallback){
  try { return localStorage.getItem('printbench.'+key) ?? fallback; }
  catch { return fallback; }
}

export function remember(key,value){
  try { localStorage.setItem('printbench.'+key,value); return true; }
  catch { toast('Preferences could not be saved on this device.'); }
}

export function getTheme(){
  return document.documentElement.dataset.theme || 'system';
}

export function setTheme(value){
  document.documentElement.dataset.theme=value;
  remember('theme',value);
}

let notificationTimer;
export function toast(message){
  const notice=document.querySelector('#notice');
  notice.textContent=message;
  notice.hidden=false;
  clearTimeout(notificationTimer);
  notificationTimer=setTimeout(()=>notice.hidden=true,3000);
}

export async function copyText(text){
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied to clipboard');
    return true;
  } catch {
    toast('Clipboard unavailable. Select the text to copy it.');
    return false;
  }
}
