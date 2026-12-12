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
