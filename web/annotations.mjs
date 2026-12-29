import {api, el, enc, icon, projectState, putRecord} from './api.mjs';

const locationText=point=>point.map((n,i)=>'XYZ'[i]+' '+Number(n.toFixed(3))).join(' · ')+' mm';

export function annotations(panel,viewer,file,signal) {
  const {project,canvas,pins,notes,publishing,pieceHost,header}=panel;
  const suffix='/revisions/'+enc(project.revision)+'/annotations';
  const title=el('h3','Annotations'), add=el('button','Add pin');
  title.prepend(icon('notebook-pen',16));
  add.prepend(icon('plus',15));
  add.hidden=!publishing;
  add.disabled=true;
  const head=el('div'), hint=el('p','Pins require a verified model preview.','muted');
  const warning=el('p',undefined,'mesh-warning'), status=el('p',undefined,'mesh-warning');
  status.setAttribute('role','alert');
  head.append(title,add);
  const list=el('div',undefined,'pin-list');
  const form=el('form'), text=el('textarea'), save=el('button','Save annotation','primary');
  const cancel=el('button','Cancel'), coords=el('p');
  cancel.type='button';
  coords.setAttribute('role','status');
  text.setAttribute('aria-label','Annotation');
  Object.assign(text,{maxLength:2000,required:true,rows:2,placeholder:'What should change here?'});
  form.append(coords,text,save,cancel);
  form.hidden=notes.hidden=pins.hidden=true;
  notes.append(head,hint,warning,status,form,list);
  const draft=el('span','+','model-pin draft-pin'), cursor=el('span',undefined,'pin-cursor');
  draft.hidden=cursor.hidden=true;
  pins.append(draft,cursor);

  let view,cx,cy,state,id,point,target,ready=false;
  const entries=[];
  function select(entry) {
    for (const item of entries) {
      item.pin.setAttribute('aria-pressed',String(item===entry));
      item.row.setAttribute('aria-pressed',String(item===entry));
    }
  }
  function append(note) {
    const number=String(entries.length+1);
    const pin=el('button',number,'model-pin'), row=el('button');
    pin.title=note.text;
    pin.setAttribute('aria-label','Show annotation '+number);
    row.append(el('span',number),el('strong',note.text),el('small',locationText(note.point)));
    const entry={pin,row,point:note.point};
    entries.push(entry);
    pin.onclick=()=>{
      select(entry);
      row.focus({preventScroll:true});
      row.scrollIntoView({block:'nearest'});
    };
    row.onclick=()=>{
      select(entry);
      if (view) {
        if (viewer.zoom>1) viewer.zoomBy(1/viewer.zoom);
        canvas.scrollIntoView({block:'nearest'});
      }
    };
    pins.append(pin);
    list.append(row);
  }
  api('/api/projects/'+enc(project.id)+suffix,{signal}).then(records=>{
    if (signal.aborted) return;
    const unavailable=records.filter(r=>r.unavailable);
    if (unavailable.length) warning.textContent='Unreadable annotations on this revision include '+unavailable.map(r=>r.id).join(', ')+'.';
    for (const record of records) if (record.file===file) append(record);
    ready=true;
    notes.hidden=!publishing && !entries.length && !unavailable.length;
    viewer.schedule();
  }).catch(error=>{
    if (signal.aborted) return;
    notes.hidden=false;
    status.textContent='Could not load annotations. '+error.message;
  });

  function edit(open) {
    header.inert=pieceHost.inert=list.inert=pins.inert=open;
    canvas.classList.toggle('placing',open);
    form.hidden=!open;
    add.hidden=open;
    point=target=null;
    draft.hidden=cursor.hidden=save.disabled=true;
    cancel.disabled=text.disabled=false;
    text.value=status.textContent='';
    coords.textContent='Tap the model to place a pin, or use arrow keys and Enter. Drag to rotate.';
    canvas.setAttribute('aria-label',project.revision+' · '+file+'. '+
      (open ? coords.textContent : 'Use arrow keys to rotate or Home to reset.'));
    if (open) canvas.focus();
    else add.focus();
    viewer.schedule();
  }
  add.onclick=async()=>{
    add.disabled=true;
    ready=false;
    status.textContent='';
    try {
      state=await projectState(project.id);
      if (signal.aborted || !view) return;
      id=crypto.randomUUID();
      edit(true);
    } catch (error) {
      if (!signal.aborted) status.textContent=error.message;
    } finally {
      ready=true;
      if (!signal.aborted) viewer.schedule();
    }
  };
  cancel.onclick=()=>edit(false);
  form.onsubmit=async event=>{
    event.preventDefault();
    if (save.disabled || !point) return;
    if (!text.value.trim()) {
      status.textContent='Enter an annotation.';
      return;
    }
    save.disabled=text.disabled=cancel.disabled=true;
    status.textContent='';
    const spec={id,file,point,text:text.value.trim()};
    try {
      const result=await putRecord(project,'annotations',spec,state);
      if (signal.aborted) return;
      if (result.file!==file || result.text!==spec.text ||
          !point.every((n,i)=>n===result.point?.[i])) throw Error('Could not confirm annotation. Reload before retrying.');
      append(result);
      select(entries.at(-1));
      edit(false);
    } catch (error) {
      if (signal.aborted) return;
      status.textContent=error.message;
      save.disabled=cancel.disabled=text.disabled=false;
    }
  };

  function place(x,y) {
    if (!view || text.disabled) return;
    point=view.surface(x-cx,y-cy);
    draft.hidden=save.disabled=!point;
    cursor.hidden=true;
    target=null;
    coords.textContent=point ? locationText(point) : 'No surface here. Choose a point on the model.';
    if (point) text.focus();
    viewer.schedule();
  }
  function position(marker,x,y) {
    marker.style.transform='translate('+x+'px,'+y+'px) translate(-50%,-50%)';
  }
  signal.addEventListener('abort',()=>{
    viewer.annotations=null;
    notes.replaceChildren();
    pins.replaceChildren();
    notes.hidden=pins.hidden=true;
    header.inert=pieceHost.inert=pins.inert=false;
    canvas.classList.remove('placing');
  },{once:true});
  return {
    get editing() { return !form.hidden; },
    place,
    key(key) {
      if (key==='Escape' && !cancel.disabled) cancel.click();
      else if (key==='Enter') place(...(target ?? [cx,cy]));
      else if (/^Arrow(Left|Right|Up|Down)$/.test(key)) {
        target ??= [cx,cy];
        const axis=Number(key==='ArrowUp' || key==='ArrowDown');
        target[axis]=Math.max(0,Math.min(axis ? cy*2 : cx*2,target[axis]+(/Left|Up/.test(key) ? -5 : 5)));
        cursor.hidden=false;
        position(cursor,...target);
      } else return false;
      return true;
    },
    draw(next,width,viewport) {
      view=viewer.activePieces?.moving ? null : next;
      cx=width/2;
      cy=viewport/2;
      pins.hidden=!view;
      add.disabled=!ready || !view;
      const message=view===null ? 'Reset pieces to use pins in their original positions.' :
        !view ? 'Surface pins require a full WebGL preview.' : entries.length ? 'Pins show through the model.' : '';
      if (hint.textContent!==message) hint.textContent=message;
      if (!view) return;
      for (const entry of entries) {
        const [x,y]=view.project(entry.point);
        position(entry.pin,cx+x,cy+y);
      }
      if (point) {
        const [x,y]=view.project(point);
        position(draft,cx+x,cy+y);
      }
    },
  };
}
