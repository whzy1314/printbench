import {
  app, api, el, link, enc, projectURL, icon, copyText, preference, toast, projectState, putRecord, validID,
} from './api.mjs';
import {journalFeed, reportPage, reportStats, newestFirst} from './journal-data.mjs';
import {fileBatch, displaySize} from './upload.mjs';
import {button, printerState, saved} from './tools.mjs';

const MiB = 1024 ** 2;
const MAX_FILENAME = 120;
const MAX_THUMB_BYTES = 12 * MiB;
const PHOTO_NAME = /\.(png|jpe?g)$/i;

const excerpt = (text, max = 160) => {
  const compact = String(text || '').trim().replace(/\s+/g, ' ');
  return compact.length > max ? compact.slice(0, max - 1).trimEnd() + '…' : compact;
};

export function newAttemptID(now = new Date()) {
  const stamp = now.toISOString().replace(/\D/g, '');
  return 'print-' + stamp.slice(0, 8) + '-' + stamp.slice(8, 14) + '-' + crypto.randomUUID().slice(0, 8);
}

export function attemptDefaults(report, savedPrinter = '') {
  return {
    printer: report?.printer ?? savedPrinter,
    material: report?.material ?? '',
    layer_height_mm: report?.layer_height_mm ?? '',
    infill_percent: report?.infill_percent ?? '',
  };
}

export function safeAttachmentName(rawName, used = new Set(), type = '') {
  const base = String(rawName || '').split(/[\\/]/).pop() || '';
  const isImage = /^image\//i.test(type) || PHOTO_NAME.test(base);
  const dot = base.lastIndexOf('.');
  let rawStem = dot > 0 ? base.slice(0, dot) : base;
  let ext = '';
  if (dot > 0 && dot < base.length - 1) {
    const cleaned = base.slice(dot + 1).replace(/[^A-Za-z0-9]/g, '');
    if (cleaned && cleaned.length <= 15) ext = '.' + cleaned;
    else rawStem = base;
  }
  if (!ext && /^image\/png$/i.test(type)) ext = '.png';
  else if (!ext && /^image\/jpe?g$/i.test(type)) ext = '.jpg';
  let stem = rawStem
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[-_.]+$/, '');
  if (!stem) stem = isImage ? 'photo' : 'file';
  const build = suffix => {
    const limit = Math.max(1, MAX_FILENAME - ext.length - suffix.length);
    let head = stem.slice(0, limit).replace(/[-_.]+$/, '');
    if (!head || !/^[A-Za-z0-9]/.test(head)) head = isImage ? 'photo' : 'file';
    return head.slice(0, limit) + suffix + ext;
  };
  let name = build('');
  let n = 1;
  while (name === 'manifest.json' || used.has(name)) {
    n++;
    name = build('-' + n);
  }
  return name;
}

export function appendAttachments(existing, incoming) {
  if (!incoming.length) return existing;
  const used = new Set(existing.map(file => file.name));
  const normalized = incoming.map(file => {
    const name = safeAttachmentName(file.name, used, file.type);
    used.add(name);
    return name === file.name ? file : new File([file], name, {type: file.type});
  });
  return fileBatch([...existing, ...normalized]);
}

export function buildAttemptSpec({id, result, printer, material, feedback, layerHeight, infill, files = []}) {
  if (!validID(id)) throw Error('Invalid attempt ID.');
  if (result !== 'passed' && result !== 'failed') throw Error('Choose whether the print passed or failed.');
  const cleanPrinter = String(printer || '').trim();
  if (!cleanPrinter || cleanPrinter.length > 256) throw Error('Enter a printer name (up to 256 characters).');
  const cleanMaterial = String(material || '').trim();
  if (!cleanMaterial || cleanMaterial.length > 256) throw Error('Enter a material (up to 256 characters).');
  const cleanFeedback = String(feedback || '').trim();
  if (!cleanFeedback || cleanFeedback.length > 10000) throw Error('Enter print feedback (up to 10,000 characters).');
  const validated = files.length ? fileBatch(files) : [];
  const spec = {
    id,
    printer: cleanPrinter,
    material: cleanMaterial,
    result,
    feedback: cleanFeedback,
    attachments: validated.map(file => file.name),
  };
  const heightText = String(layerHeight ?? '').trim();
  if (heightText) {
    const value = Number(heightText);
    if (!Number.isFinite(value) || value <= 0) throw Error('Layer height must be greater than zero.');
    spec.layer_height_mm = value;
  }
  const infillText = String(infill ?? '').trim();
  if (infillText) {
    const value = Number(infillText);
    if (!Number.isFinite(value) || value < 0 || value > 100) throw Error('Infill must be between 0 and 100%.');
    spec.infill_percent = value;
  }
  return {spec, files: validated};
}

export function verifyAttemptRecord(record, project, spec) {
  return Boolean(
    record &&
    record.project === project.id &&
    record.revision === project.revision &&
    record.id === spec.id &&
    record.result === spec.result &&
    Array.isArray(record.attachments) &&
    record.attachments.length === spec.attachments.length &&
    spec.attachments.every((name, i) => record.attachments[i]?.name === name)
  );
}

function statistics(entries) {
  const {passed, failed, unavailable, rate} = reportStats(entries);
  const row = el('div', undefined, 'journal-stats');
  row.append(el('strong', rate + ' success'), el('span', passed + ' passed'),
    el('span', failed + ' failed'));
  if (unavailable) row.append(el('span', unavailable + ' unreadable'));
  return row;
}

function files(project, report) {
  const base = '/api/projects/' + enc(project.id) + '/revisions/' + enc(project.revision)
    + '/attempts/' + enc(report.id) + '/files/';
  const photos = el('div', undefined, 'report-photos');
  const downloads = el('div', undefined, 'report-downloads');
  for (const file of report.attachments) {
    const a = link(file.name + ' ↓', base + enc(file.name), 'attachment');
    a.download = file.name;
    if (PHOTO_NAME.test(file.name)) {
      const img = el('img');
      img.loading = 'lazy';
      img.alt = '';
      img.addEventListener('error', () => img.replaceWith(el('span', 'Photo unavailable', 'report-placeholder')));
      img.src = a.href;
      a.prepend(img);
      photos.append(a);
    } else {
      a.prepend(icon('file', 15));
      downloads.append(a);
    }
  }
  if (photos.childElementCount > 1) {
    Array.from(photos.children).forEach((a, i) => {
      a.append(' · ' + (i + 1) + ' of ' + photos.childElementCount);
    });
  }
  return {photos, downloads};
}

function reportCard(entry, selection, showRevision) {
  const {project, report} = entry;
  const card = el('article', undefined, 'attempt');
  const body = el('div', undefined, 'report-body');
  if (showRevision) {
    const revision = projectURL(project.id, project.revision) + '&tab=history';
    body.append(link(project.name + ' · ' + project.revision, revision, 'report-revision'));
  }
  if (report.unavailable) {
    body.append(el('p', 'Report ' + report.id + ' is unreadable.', 'muted'));
    card.append(body);
    return card;
  }
  const {photos, downloads} = files(project, report);
  if (photos.childElementCount) card.append(photos);
  const title = el('h3', report.id);
  const outcome = el('span', report.result, 'status ' + report.result);
  outcome.prepend(icon(report.result === 'passed' ? 'circle-check' : 'circle-x', 14));
  title.append(outcome);
  const time = el('time', new Date(report.recorded_at).toLocaleString());
  time.dateTime = report.recorded_at;
  const settings = el('div', undefined, 'settings');
  const printer = el('span', report.printer), material = el('span', report.material);
  printer.prepend(icon('printer', 14));
  material.prepend(icon('layers', 14));
  settings.append(printer, material);
  const params = [];
  if (report.layer_height_mm != null) params.push(report.layer_height_mm + ' mm layers');
  if (report.infill_percent != null) params.push(report.infill_percent + '% infill');
  if (params.length) settings.append(el('small', params.join(' · ')));
  const feedback = el('p', report.feedback, 'notes');
  body.append(title, time, settings, feedback);
  if (selection && (report.feedback.length > 220 || report.feedback.split('\n').length > 5)) {
    const toggle = el('button', 'Show full feedback', 'feedback-toggle');
    toggle.setAttribute('aria-expanded', 'false');
    feedback.classList.add('condensed');
    toggle.addEventListener('click', () => {
      const short = feedback.classList.toggle('condensed');
      toggle.textContent = short ? 'Show full feedback' : 'Show less';
      toggle.setAttribute('aria-expanded', String(!short));
    });
    body.append(toggle);
  }
  if (downloads.childElementCount) body.append(downloads);
  card.append(body);
  if (selection) card.append(selection(entry));
  return card;
}

// A shared selection lets users compare reports across revisions as well as within one.
export function reportSelection() {
  let first;
  return entry => {
    const button = el('button', undefined, 'report-compare');
    function select(selected) {
      button.replaceChildren(icon(selected ? 'x' : 'git-compare', 15),
        selected ? 'Choose a second report · Cancel' : 'Compare');
      button.setAttribute('aria-label', (selected ? 'Deselect ' : 'Compare ') + entry.report.id);
      button.setAttribute('aria-pressed', String(selected));
    }
    select(false);
    button.addEventListener('click', () => {
      if (!first) {
        select(true);
        first = {entry, select};
        return;
      }
      const previous = first;
      first = undefined;
      previous.select(false);
      if (previous.entry === entry) return;
      const modal = el('dialog', undefined, 'report-dialog');
      modal.setAttribute('aria-label', 'Compare prints');
      const head = el('div', undefined, 'journal-title');
      const close = el('button', 'Close');
      close.prepend(icon('x', 15));
      close.addEventListener('click', () => {
        modal.close();
        modal.remove();
      });
      head.append(el('h2', 'Compare prints'), close);
      const cards = el('div', undefined, 'report-pair');
      cards.append(reportCard(previous.entry, null, true), reportCard(entry, null, true));
      modal.append(head, cards);
      modal.addEventListener('close', () => modal.remove(), {once: true});
      document.body.append(modal);
      modal.showModal();
    });
    return button;
  };
}

function recordHelp(p) {
  const help = el('details', undefined, 'record-help');
  const command = 'python3 -m printbench --data "$library" record-attempt ' + p.id +
    ' --revision ' + p.revision + ' --spec attempt.json --source "$source"';
  const copy = el('button', 'Copy command');
  copy.prepend(icon('copy', 14));
  copy.addEventListener('click', () => copyText(command));
  help.append(el('summary', 'How to record a print'),
    el('p', 'Run this command on the library host with your attempt spec, library and source paths. You can also use the hosted client with management access.'),
    el('code', command), copy);
  return help;
}

function recordDialog(p, reports, state, onSave) {
  if (document.querySelector('dialog[open]')) return;
  const id = newAttemptID();
  const profiles = printerState(saved('printers.v1'), saved('build-mm'), preference('printer'));
  const dialog = el('dialog', undefined, 'record-dialog');
  dialog.setAttribute('aria-label', 'Record print');
  const header = el('div', undefined, 'record-head'), title = el('div');
  const heading = el('h2', 'Record print');
  heading.prepend(icon('printer', 18));
  title.append(heading, el('p', p.name + ' · ' + p.revision, 'muted'));
  const close = button('', 'x', () => dialog.close(), 'record-close');
  close.setAttribute('aria-label', 'Close');
  header.append(title, close);

  const form = el('form', undefined, 'record-form'), fields = el('fieldset');
  const error = el('p', '', 'tools-error');
  error.setAttribute('role','alert');
  const outcomes = el('div', undefined, 'record-outcome');
  outcomes.setAttribute('role','group');
  outcomes.setAttribute('aria-label','Result');
  let result;
  for (const [key, label, glyph] of [['passed','Passed','circle-check'],['failed','Failed','circle-x']]) {
    const pick = button(label, glyph, () => {
      result = key;
      for (const b of outcomes.children) b.setAttribute('aria-pressed', String(b === pick));
      error.textContent = '';
    }, 'outcome-' + key);
    pick.setAttribute('aria-pressed','false');
    outcomes.append(pick);
  }
  fields.append(outcomes);

  function field(parent, label, options, tag = 'input') {
    const wrapper = el('label', label);
    const input = Object.assign(el(tag), options);
    wrapper.append(input);
    parent.append(wrapper);
    return input;
  }
  const feedback = field(fields, 'Feedback', {required:true, maxLength:10000, rows:2,
    placeholder:'What worked or needs to change?'}, 'textarea');
  const pickers = el('div', undefined, 'record-pickers');
  const attachments = el('div', undefined, 'record-attachments');
  let files = [];
  function addFiles(batch) {
    const next = appendAttachments(files, batch);
    for (const file of next.slice(files.length)) {
      const row = el('div', undefined, 'record-attachment');
      if (PHOTO_NAME.test(file.name) && file.size <= MAX_THUMB_BYTES) {
        const img = el('img', undefined, 'record-thumb');
        img.alt = '';
        const reader = new FileReader();
        reader.onload = () => img.src = reader.result;
        reader.readAsDataURL(file);
        row.append(img);
      } else row.append(icon('file', 18));
      const remove = button('', 'x', () => {
        files = files.filter(f => f !== file);
        row.remove();
        error.textContent = '';
      }, 'record-remove');
      remove.setAttribute('aria-label','Remove ' + file.name);
      row.append(el('span',file.name), el('small',displaySize(file.size),'muted'), remove);
      attachments.append(row);
    }
    files = next;
  }
  for (const [type,label,glyph] of [['camera','Take photo','plus'],['file','Choose files','folder-open']]) {
    const input = el('input', undefined, 'record-' + type + '-input');
    Object.assign(input, {type:'file', hidden:true, multiple:type === 'file'});
    if (type === 'camera') {
      input.accept = 'image/*';
      input.setAttribute('capture','environment');
    }
    input.onchange = () => {
      error.textContent = '';
      try { addFiles([...input.files]); }
      catch (e) { error.textContent = e.message; }
      input.value = '';
    };
    pickers.append(button(label, glyph, () => input.click()), input);
  }
  const upload = el('div', undefined, 'record-field');
  upload.append(pickers, attachments, el('small','Up to 64 MiB. All library readers can see saved photos and files.','muted'));
  fields.append(upload);

  const readable = reports.filter(r => !r.unavailable);
  const reuse = readable.length ? field(fields, 'Reuse settings', {}, 'select') : null;
  const printer = field(fields, 'Printer', {required:true, maxLength:256, placeholder:'Printer name'});
  const choices = el('div', undefined, 'record-printers');
  function markPrinter() {
    for (const chip of choices.children) chip.setAttribute('aria-pressed', String(chip.textContent === printer.value.trim()));
  }
  for (const {name} of profiles.list) choices.append(button(name, 'printer', () => {
    printer.value = name;
    markPrinter();
  }));
  printer.oninput = markPrinter;
  if (choices.childElementCount) fields.append(choices);
  const material = field(fields, 'Material', {required:true, maxLength:256, placeholder:'PLA, PETG, ASA…'});
  const pair = el('div', undefined, 'record-pair');
  const number = {type:'number', inputMode:'decimal', step:'any', min:0};
  const layer = field(pair, 'Layer height (mm)', number);
  const infill = field(pair, 'Infill (%)', {...number,max:100});
  fields.append(pair);
  function useSettings(report) {
    const settings = attemptDefaults(report, profiles.current?.name);
    printer.value = settings.printer;
    material.value = settings.material;
    layer.value = settings.layer_height_mm;
    infill.value = settings.infill_percent;
    markPrinter();
  }
  if (reuse) {
    for (const r of readable) reuse.add(new Option(r.id + ' · ' + r.printer + ' · ' + r.material, r.id));
    reuse.add(new Option('Start fresh',''));
    reuse.onchange = () => useSettings(readable[reuse.selectedIndex]);
  }
  useSettings(readable[0]);

  const actions = el('div', undefined, 'record-actions');
  const cancel = button('Cancel', null, () => dialog.close());
  const submit = el('button', 'Save print', 'primary');
  actions.append(cancel, submit);
  form.append(fields, error, actions);
  dialog.append(header, form);
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    error.textContent = '';
    try {
      const payload = buildAttemptSpec({id, result, printer:printer.value, material:material.value,
        feedback:feedback.value, layerHeight:layer.value, infill:infill.value, files});
      fields.disabled = close.disabled = cancel.disabled = submit.disabled = true;
      submit.textContent = 'Saving…';
      const record = await putRecord(p, 'attempts', payload.spec, state, payload.files);
      if (!verifyAttemptRecord(record, p, payload.spec))
        throw Error('Could not confirm the print record. Check print history before retrying.');
      dialog.close();
      toast('Print recorded');
      onSave();
    } catch (e) {
      error.textContent = e.message;
      fields.disabled = close.disabled = cancel.disabled = submit.disabled = false;
      submit.textContent = 'Save print';
    }
  };
  document.body.append(dialog);
  dialog.showModal();
}

function latestPrint(body, latest) {
  if (!latest || latest.unavailable) {
    body.replaceChildren(el('p', latest ? 'Latest report ' + latest.id + ' is unreadable.' :
      'No physical prints recorded yet.', 'muted'));
    return;
  }
  const row = el('div', undefined, 'print-overview-row');
  const badge = el('span', latest.result, 'status ' + latest.result);
  badge.prepend(icon(latest.result === 'passed' ? 'circle-check' : 'circle-x', 14));
  const time = el('time', new Date(latest.recorded_at).toLocaleString());
  time.dateTime = latest.recorded_at;
  row.append(badge, time);
  const parts = [latest.printer,latest.material];
  if (latest.layer_height_mm != null) parts.push(latest.layer_height_mm + ' mm');
  if (latest.infill_percent != null) parts.push(latest.infill_percent + '% infill');
  body.replaceChildren(row, el('p', parts.join(' · '), 'print-overview-meta'),
    el('p', '“' + excerpt(latest.feedback) + '”', 'print-overview-feedback'));
}


export function printPanels(p, publishing) {
  const overview = el('section', undefined, 'panel detail-box print-overview');
  const heading = el('h2', 'Latest physical result');
  heading.prepend(icon('printer', 17));
  const body = el('div', undefined, 'print-overview-body');
  const actions = el('div', undefined, 'print-overview-actions');
  const historyLink = link('View print history', projectURL(p.id, p.revision) + '&tab=history');
  historyLink.dataset.tab = 'history';
  historyLink.append(icon('arrow-right', 14));
  actions.append(historyLink);
  overview.append(heading, body, el('p', 'Separate from published checks.', 'muted'), actions);
  const history = printHistory(p, reportSelection(), {body, actions, publishing});
  return {overview, history};
}

function feedSection(p, selection, next, overview) {
  const section = el('section', undefined, 'print-history');
  const header = el('div', undefined, 'journal-title');
  const stats = el('div'), warnings = el('div', undefined, 'journal-warnings');
  header.append(el(p ? 'h2' : 'h1', p ? 'Physical prints · ' + p.revision : 'Print history'), stats);
  const summary = el('p', 'Success rates use loaded, readable reports. Published checks stay unchanged.', 'muted');
  const content = el('div', undefined, 'report-list');
  const status = el('p', undefined, 'muted');
  status.setAttribute('role', 'status');
  const more = el('button');
  section.append(header, summary, warnings, content, status, more);
  if (p) section.append(recordHelp(p));
  const entries = [];
  // Reuse cards on append so open feedback, selection and loaded photos survive.
  const cards = new Map();
  const recordButtons = [];
  if (overview?.publishing) {
    for (const container of [overview.actions, header]) {
      const error = el('p', '', 'tools-error');
      error.setAttribute('role', 'alert');
      const record = button('Record print', 'plus', async () => {
        record.disabled = true;
        error.textContent = '';
        try {
          const state = await projectState(p.id);
          recordDialog(p, entries.map(e => e.report), state, () => load(true));
        } catch (e) {
          error.textContent = e.message;
        } finally {
          record.disabled = false;
        }
      }, 'primary');
      recordButtons.push(record);
      if (container === header) header.append(record);
      else container.prepend(record);
      container.before(error);
    }
  }
  async function load(restart = false) {
    if (restart) {
      entries.length = 0;
      cards.clear();
      content.replaceChildren();
      stats.replaceChildren();
      selection = reportSelection();
    }
    for (const button of recordButtons) button.disabled = true;
    if (overview && !entries.length) overview.body.textContent = 'Loading physical prints…';
    more.disabled = true;
    more.hidden = true;
    status.textContent = 'Loading print attempts…';
    try {
      const page = await next(restart);
      for (const message of page.errors || []) warnings.append(el('p', message));
      entries.push(...page.entries);
      for (const entry of page.entries) cards.set(entry, reportCard(entry, selection, !p));
      if (!p) entries.sort(newestFirst);
      if (overview) latestPrint(overview.body, entries[0]?.report);
      content.replaceChildren(...entries.map(entry => cards.get(entry)));
      if (entries.length) stats.replaceChildren(statistics(entries));
      if (entries.length) status.textContent = page.more ? entries.length + ' reports loaded' : '';
      else if (page.more) status.textContent = 'No prints in the revisions scanned so far.';
      else status.textContent = warnings.childElementCount ? 'No reports available.' : 'No print attempts recorded.';
      more.textContent = p ? 'Load older reports' : 'Load more reports';
      more.hidden = !page.more;
    } catch (error) {
      status.textContent = 'Print history unavailable — ' + error.message;
      if (overview && !entries.length)
        overview.body.replaceChildren(el('p', 'Latest physical result unavailable', 'muted'), button('Retry', null, () => load()));
      more.textContent = 'Retry loading reports';
      more.hidden = false;
    } finally {
      for (const button of recordButtons) button.disabled = false;
      more.disabled = false;
    }
  }
  more.addEventListener('click', () => load());
  load();
  return section;
}

export function printHistory(p, selection, overview) {
  let before;
  return feedSection(p, selection, async restart => {
    if (restart) before = undefined;
    const page = await reportPage(api, p, before);
    before = page.before;
    return {entries: page.entries, more: Boolean(before)};
  }, overview);
}

export async function journal() {
  document.title = 'Print history · PrintBench';
  const {projects, warnings} = await api('/api/catalog');
  const section = feedSection(null, reportSelection(), journalFeed(api, projects));
  app.replaceChildren(section);
  section.querySelector('.journal-warnings').append(...warnings.map(message => el('p', message)));
}
