import {app, api, el, link, enc, projectURL, icon, copyText} from './api.mjs';
import {journalFeed, reportPage, reportStats, newestFirst} from './journal-data.mjs';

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
    if (/\.(png|jpe?g)$/i.test(file.name)) {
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

function feedSection(p, selection, next) {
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
  async function load() {
    more.disabled = true;
    more.hidden = true;
    status.textContent = 'Loading print attempts…';
    try {
      const page = await next();
      for (const message of page.errors || []) warnings.append(el('p', message));
      entries.push(...page.entries);
      for (const entry of page.entries) cards.set(entry, reportCard(entry, selection, !p));
      if (!p) entries.sort(newestFirst);
      content.replaceChildren(...entries.map(entry => cards.get(entry)));
      if (entries.length) stats.replaceChildren(statistics(entries));
      if (entries.length) status.textContent = page.more ? entries.length + ' reports loaded' : '';
      else if (page.more) status.textContent = 'No prints in the revisions scanned so far.';
      else status.textContent = warnings.childElementCount ? 'No reports available.' : 'No print attempts recorded.';
      more.textContent = p ? 'Load older reports' : 'Load more reports';
      more.hidden = !page.more;
    } catch (error) {
      status.textContent = 'Print history unavailable — ' + error.message;
      more.textContent = 'Retry loading reports';
      more.hidden = false;
    } finally {
      more.disabled = false;
    }
  }
  more.addEventListener('click', load);
  load();
  return section;
}

export function printHistory(p, selection = reportSelection()) {
  let before;
  return feedSection(p, selection, async () => {
    const page = await reportPage(api, p, before);
    before = page.before;
    return {entries: page.entries, more: Boolean(before)};
  });
}

export async function journal() {
  document.title = 'Print history · PrintBench';
  const {projects, warnings} = await api('/api/catalog');
  const section = feedSection(null, reportSelection(), journalFeed(api, projects));
  app.replaceChildren(section);
  section.querySelector('.journal-warnings').append(...warnings.map(message => el('p', message)));
}
