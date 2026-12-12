import {renderPreview} from './preview.mjs';
import {compareRevisions} from './comparison.mjs';

import {app, el, link, enc, projectURL, fileURL, api, statuses, heading} from './api.mjs';

function revisionSelect(history, selected, title, onChange, exclude) {
  const label=el('label',title), select=el('select');
  select.setAttribute('aria-label',title);
  for(const rev of history.revisions.toReversed()){
    const option=el('option',rev+(rev===history.current?' · current':''));
    option.value=rev;
    option.selected=rev===selected;
    option.disabled=rev===exclude;
    select.append(option);
  }
  select.addEventListener('change',()=>onChange(select.value));
  label.append(select);
  return label;
}

export async function detail(id,revision,compare){
  const base=`/api/projects/${enc(id)}`;
  const history=await api(`${base}/history`);
  const current=revision||history.current;
  const read=rev=>api(`${base}/revisions/${enc(rev)}`);
  if(compare && compare!==current){
    const projects=await Promise.all([read(compare),read(current)]);
    comparison(history,projects);
    return;
  }
  const p=await read(current);
  document.title=`${p.name} · PrintBench`;
  app.replaceChildren(link('← Project library','/','back'));
  heading('PROJECT / '+p.id,p.name,'Published checks and evidence for this revision.');
  const revisionBar=el('div',undefined,'revision-bar');
  revisionBar.append(el('strong',`Revision ${p.revision}`),
    el('span',p.revision===history.current?'Current revision':'Historical revision','muted'),
    revisionSelect(history,current,'Browse revisions',rev=>location.href=projectURL(id,rev)));
  if(history.revisions.length>1){
    const index=history.revisions.indexOf(current);
    const other=history.revisions[index-1]||history.revisions[1];
    revisionBar.append(link('Compare revisions',compareURL(id,other,current),'download'));
  }
  app.append(revisionBar);
  if(p.tags?.length){
    const tags=el('div',undefined,'tags');
    for(const tag of p.tags) tags.append(link('#'+tag,'/?tag='+enc(tag)));
    app.append(tags);
  }
  app.append(statuses(p));
  const layout=el('div',undefined,'detail-grid'),preview=el('section',undefined,'panel preview'),info=el('div',undefined,'info');
  layout.append(preview,info);
  app.append(layout);
  renderPreview(preview,[p]);
  const panel=(title)=>{const node=el('section',undefined,'panel');node.append(el('h2',title));info.append(node);return node;};
  const requirements=panel('Design requirements'),list=el('ul');p.requirements.forEach(r=>list.append(el('li',r)));requirements.append(list);
  const dimensions=panel('Dimensions');dimensions.append(el('p',`${p.dimensions_mm.join(' × ')} mm`,'dimension-value'),el('p','X × Y × Z · declared design dimensions','muted'));
  panel('Revision notes').append(el('p',p.notes,'notes'));
  const evidence=panel('Check evidence');for(const key of ['mesh','slicer','physical']){
    const row=el('p');row.append(el('strong',`${key[0].toUpperCase()+key.slice(1)}: ${p.status[key]}. `));
    row.append(p.status_evidence[key]?link(p.status_evidence[key],fileURL(p,p.status_evidence[key])):el('span','No evidence supplied.','muted'));evidence.append(row);
  }
  app.append(printHistory(p));
  const files=el('section',undefined,'panel downloads');files.append(el('div','REVISION ARTIFACTS','eyebrow'),el('h2','Files & provenance'),el('p','Downloads are served only after SHA-256 verification. Originals are never modified.','muted'));
  const archive=link('Download revision ZIP',base+'/revisions/'+enc(p.revision)+'/archive.zip','download zip');
  archive.download=p.id+'-'+p.revision+'.zip';
  files.append(archive);
  for(const a of p.artifacts){
    const row=el('article',undefined,'file-row'),body=el('div');body.append(link(a.name,fileURL(p,a.name),'filename'),el('p',`${a.bytes.toLocaleString()} bytes · SHA-256`,'muted'),el('code',a.sha256),el('p',`Source: ${a.provenance.source_directory}/${a.provenance.source_name}`,'provenance'));
    const download=link('Download ↓',fileURL(p,a.name),'download');download.download=a.name;row.append(body,download);files.append(row);
  }
  app.append(files);
}
function printReport(attempt,path) {
  if(attempt.unavailable) return el('p',`Report ${attempt.id} is unreadable.`,'attempt');
  const entry=el('article',undefined,'attempt');
  const title=el('h3',attempt.id);
  title.append(el('span',attempt.result,'status '+attempt.result));
  const time=el('time',new Date(attempt.recorded_at).toLocaleString());
  time.dateTime=attempt.recorded_at;
  const settings=[attempt.printer,attempt.material];
  if(attempt.layer_height_mm!=null) settings.push(attempt.layer_height_mm+' mm layers');
  if(attempt.infill_percent!=null) settings.push(attempt.infill_percent+'% infill');
  entry.append(title,time,el('p',settings.join(' · '),'settings'),el('p',attempt.feedback,'notes'));
  for(const file of attempt.attachments){
    const url=`${path}/${enc(attempt.id)}/files/${enc(file.name)}`;
    const a=link(file.name+' ↓',url,'attachment');
    a.download=file.name;
    if(/\.(png|jpe?g)$/i.test(file.name)){
      const img=el('img');
      img.loading='lazy';
      img.alt='';
      img.src=url;
      a.prepend(img);
    }
    entry.append(a);
  }
  return entry;
}

function printHistory(p) {
  const base=`/api/projects/${enc(p.id)}/revisions/${enc(p.revision)}`;
  const section=el('section',undefined,'panel print-history');
  const content=el('div',undefined,'muted');
  const status=el('p',undefined,'muted');
  const more=el('button','Load older reports');
  more.type='button';
  const help=el('details');
  help.append(el('summary','How to record a print'),
    el('p','Use the local CLI on the library host with an attempt spec, or the hosted client with management access.'),
    el('code',`python3 -m printbench --data "$library" record-attempt ${p.id} --revision ${p.revision} --spec attempt.json --source "$source"`));
  section.append(el('div',p.revision,'eyebrow'),el('h2','Physical print history'),content,status,more,help);
  let before=null;
  async function load() {
    more.disabled=true;
    more.hidden=true;
    status.textContent='Loading print attempts…';
    try {
      const page=await api(base+'/attempt-pages'+(before?'/'+enc(before):''));
      if(!before && page.reports.length) {
        content.append(el('p','Newest first. These reports are separate from the published physical check.'));
      }
      content.append(...page.reports.map(report=>printReport(report,base+'/attempts')));
      status.textContent=content.childElementCount?'':'No print attempts recorded.';
      before=page.before;
      more.textContent='Load older reports';
      more.hidden=!before;
    } catch(error) {
      status.textContent='Print history unavailable — '+error.message;
      more.textContent='Retry loading reports';
      more.hidden=false;
    } finally {
      more.disabled=false;
    }
  }
  more.addEventListener('click',load);
  load();
  return section;
}

const compareURL=(id,from,to)=>projectURL(id,to)+'&compare='+enc(from);

function comparisonTable(title, projects, rows) {
  const section=el('section',undefined,'panel diff');
  const table=el('table'), head=table.createTHead().insertRow();
  const count=rows.filter(row=>row.changed).length;
  section.append(el('h2',title),el('p',`${count} of ${rows.length} changed`,'muted'),table);
  head.append(el('th','Field'),...projects.map(p=>el('th',p.revision)));
  const body=table.createTBody();
  for(const {label,values,kind,changed} of rows){
    const row=body.insertRow(), heading=el('th',label);
    heading.scope='row';
    if(changed){
      row.classList.add('changed');
      if(title!=='Files') heading.append(el('small','Changed'));
    }
    row.append(heading);
    values.forEach((value,i)=>{
      const cell=row.insertCell();
      if(value==null) cell.textContent='—';
      else if(kind==='file'){
        const item=link(value.name,fileURL(projects[i],value.name),'filename');
        item.title='SHA-256 '+value.sha256;
        cell.append(item,el('small',value.bytes.toLocaleString()+' bytes · '+value.sha256.slice(0,12)));
      } else if(kind==='list'){
        const list=el('ul');
        for(const r of value) list.append(el('li',r));
        cell.append(list);
      } else if(kind==='status') cell.append(el('span',value,'status '+value));
      else cell.append(el('span',value,'notes'));
    });
  }
  return section;
}

function comparison(history,projects){
  const [a,b]=projects, id=b.id;
  document.title=`${a.revision} → ${b.revision} · ${b.name} · PrintBench`;
  app.replaceChildren(link('← Back to '+b.revision,projectURL(id,b.revision),'back'));
  heading('COMPARE REVISIONS / '+id,b.name,'Compare published checks, design details and file contents.');
  const bar=el('div',undefined,'compare-bar');
  bar.append(revisionSelect(history,a.revision,'From',rev=>location.href=compareURL(id,rev,b.revision),b.revision),
    link('⇄ Swap',compareURL(id,b.revision,a.revision),'download'),
    revisionSelect(history,b.revision,'To',rev=>location.href=compareURL(id,a.revision,rev),a.revision));
  const preview=el('section',undefined,'panel');
  const {rows,artifacts}=compareRevisions(a,b);
  const histories=el('div',undefined,'histories');
  histories.append(...projects.map(printHistory));
  app.append(bar,preview,comparisonTable('Design and checks',projects,rows),
    comparisonTable('Files',projects,artifacts),histories);
  renderPreview(preview,projects);
}
