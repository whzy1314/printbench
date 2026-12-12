const app=document.querySelector('#app');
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
    group.append(badge);
  }
  return group;
}
function heading(kicker,title,description){const node=el('section',undefined,'heading');node.append(el('p',kicker,'eyebrow'),el('h1',title),el('p',description,'muted'));app.append(node);}

export {app, el, link, enc, projectURL, fileURL, api, statuses, heading};
