import {renderPreview} from './preview.mjs';
import {compareRevisions} from './comparison.mjs';
import {printHistory, printPanels, reportSelection} from './journal.mjs';
import {app, el, link, enc, projectURL, fileURL, api, statuses, icon, copyText, projectState, management, sameOrigin} from './api.mjs';

const compareURL = (id, from, to) => projectURL(id, to) + '&compare=' + enc(from);
const tabURL = (id, rev, tab) => projectURL(id, rev) + (tab === 'overview' ? '' : '&tab=' + enc(tab));
const tabs = [
  ['overview', 'Overview', 'box'], ['files', 'Files', 'files'], ['revisions', 'Revisions', 'history'],
  ['history', 'Print history', 'printer'], ['validation', 'Validation', 'shield-check'],
];

function action(text, symbol, href, className = 'button') {
  const a = link(text, href, className);
  a.prepend(icon(symbol, 16));
  return a;
}

function copyButton(label, read) {
  const button = el('button', undefined, 'detail-copy');
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon('copy', 16));
  button.addEventListener('click', () => copyText(read()));
  return button;
}

function revisionSelect(history, selected, title, onChange, exclude) {
  const label = el('label'), select = el('select');
  if (exclude) label.append(title);
  select.setAttribute('aria-label', title);
  for (const rev of [...history.revisions].reverse()) {
    const option = el('option', rev + (rev === history.current ? ' · current' : '') +
      (rev === history.recommended ? ' · recommended' : ''));
    option.value = rev;
    option.selected = rev === selected;
    option.disabled = rev === exclude;
    select.append(option);
  }
  select.addEventListener('change', () => onChange(select.value));
  label.append(select);
  return label;
}

function titleBar(p) {
  const header = el('div', undefined, 'detail-heading');
  const crumbs = el('nav', undefined, 'detail-crumbs');
  crumbs.setAttribute('aria-label', 'Breadcrumb');
  crumbs.append(link('All projects', '/'), icon('chevron-right', 14), el('span', p.id));
  const share = copyButton('Copy link', () => location.href);
  share.replaceChildren(icon('link', 15));
  crumbs.append(share);
  const title = el('div', undefined, 'detail-title');
  title.append(el('h1', p.name));
  header.append(crumbs, title);
  app.replaceChildren(header);
  return title;
}

function box(title, symbol) {
  const section = el('section', undefined, 'panel detail-box');
  const heading = el('h2', title);
  heading.prepend(icon(symbol, 17));
  section.append(heading);
  return section;
}

function overview(p, latest) {
  const info = el('div', undefined, 'detail-info');
  const dimensions = box('Dimensions', 'ruler');
  dimensions.append(el('p', p.dimensions_mm.join(' × ') + ' mm', 'dimension-value'),
    el('p', 'X × Y × Z · Declared design size', 'muted'));
  const checks = box('Published checks', 'shield-check');
  const evidence = link('View evidence', tabURL(p.id, p.revision, 'validation'));
  evidence.dataset.tab = 'validation';
  evidence.append(icon('arrow-right', 14));
  checks.append(statuses(p), evidence);
  const requirements = box('Design requirements', 'list-checks'), list = el('ul');
  for (const requirement of p.requirements) list.append(el('li', requirement));
  requirements.append(list);
  const notes = box('Revision notes', 'notebook-pen');
  notes.append(el('p', p.notes, 'notes'));
  info.append(dimensions, latest, checks, requirements, notes);
  return info;
}

function validation(p) {
  const evidence = box('Check evidence', 'shield-check');
  evidence.append(el('p', 'Published checks stay fixed for this revision. Mesh analysis and print reports are separate.', 'muted'));
  for (const key of ['mesh', 'slicer', 'physical']) {
    const row = el('div', undefined, 'detail-evidence');
    const title = el('h3', key[0].toUpperCase() + key.slice(1));
    title.append(el('span', p.status[key], 'status ' + p.status[key]));
    const name = p.status_evidence[key];
    row.append(title, name ? action(name, 'file', fileURL(p, name), 'filename') :
      el('span', 'No evidence supplied.', 'muted'));
    evidence.append(row);
  }
  return evidence;
}

function files(p) {
  const section = box('Files & provenance', 'files');
  section.append(el('p', 'Each file is verified against its recorded SHA-256 before download.', 'muted'));
  for (const a of p.artifacts) {
    const row = el('article', undefined, 'file-row'), body = el('div');
    const name = action(a.name, 'file', fileURL(p, a.name), 'filename');
    const source = el('details');
    const hash = el('div', undefined, 'detail-hash');
    hash.append(el('code', a.sha256), copyButton('Copy SHA-256 for ' + a.name, () => a.sha256));
    source.append(el('summary', 'Source and SHA-256'),
      el('p', a.provenance.source_directory + '/' + a.provenance.source_name, 'provenance'), hash);
    body.append(name, el('span', a.bytes.toLocaleString() + ' bytes', 'muted'));
    if (a.provenance.reused_from)
      body.append(link('Reused from ' + a.provenance.reused_from, tabURL(p.id, a.provenance.reused_from, 'files'), 'check-details'));
    body.append(source);
    const download = action('Download', 'download', name.href);
    download.setAttribute('aria-label', 'Download ' + a.name);
    download.download = a.name;
    row.append(body, download);
    section.append(row);
  }
  return section;
}

async function recommend(id, history, revision) {
  const state = await projectState(id);
  const stale = 'The project changed. Reload to review its revisions.';
  if (state.current !== history.current || state.recommended !== history.recommended) throw Error(stale);
  const remove = revision === history.recommended;
  const path = management(id) + '/revisions/' + enc(revision) +
    (remove ? '/unrecommend' : '/recommend');
  const unknown = 'Could not confirm the recommendation. Reload to check it.';
  const response = await fetch(path, {...sameOrigin, method:'POST',
    headers:{'If-Match':state.etag}}).catch(() => null);
  if (response?.status === 412) throw Error(stale);
  const result = response?.ok && await response.json().catch(() => null);
  if (result?.current !== history.current || result.recommended !== (remove ? undefined : revision))
    throw Error(unknown);
  location.reload();
}

function timeline(p, history, read, publishing) {
  const section = box('Revision timeline', 'history');
  const list = el('ol', undefined, 'revision-timeline');
  const selectedIndex = history.revisions.indexOf(p.revision);
  for (let i = history.revisions.length - 1; i >= 0; i--) {
    const rev = history.revisions[i];
    const row = el('li'), body = el('div'), actions = el('div', undefined, 'revision-actions');
    const selected = rev === p.revision;
    const title = el('h3', rev);
    if (rev === history.current) title.append(el('span', 'Current', 'status passed'));
    if (rev === history.recommended) title.append(el('span', 'Recommended', 'status'));
    if (selected) title.append(el('span', 'Viewing', 'status'));
    body.append(title);
    if (selected) {
      body.append(el('p', p.notes, 'notes'));
    } else {
      const notes = el('details'), text = el('p', undefined, 'notes');
      notes.append(el('summary', 'Revision notes'), text);
      // Fetch notes on demand, even for very large projects.
      let loading = false;
      notes.addEventListener('toggle', async () => {
        if (!notes.open || loading) return;
        loading = true;
        text.textContent = 'Loading…';
        try {
          text.textContent = (await read(rev)).notes;
        } catch (error) {
          text.textContent = 'Notes unavailable · ' + error.message;
          loading = false;
        }
      });
      body.append(notes);
      const older = i < selectedIndex;
      const url = older ? compareURL(p.id, rev, p.revision) : compareURL(p.id, p.revision, rev);
      actions.append(action('Open', 'external-link', projectURL(p.id, rev)), action('Compare', 'git-compare', url));
    }
    if (publishing) {
      const remove = rev === history.recommended;
      const button = el('button', remove ? 'Remove recommendation' : 'Recommend');
      button.setAttribute('aria-label', button.textContent + ' · ' + rev);
      button.onclick = async () => {
        const buttons = list.querySelectorAll('button');
        buttons.forEach(b => b.disabled = true);
        error.textContent = '';
        try {
          await recommend(p.id, history, rev);
        } catch (e) {
          error.textContent = e.message;
          buttons.forEach(b => b.disabled = false);
        }
      };
      actions.prepend(button);
    }
    row.append(icon('git-commit-horizontal', 21), body, actions);
    list.append(row);
  }
  const error = el('p', '', 'tools-error');
  error.setAttribute('role', 'alert');
  section.append(error, list);
  return section;
}

export async function detail(id, revision, compare, publishing) {
  const base = '/api/projects/' + enc(id);
  const history = await api(base + '/history');
  const current = revision || history.current;
  const read = rev => api(base + '/revisions/' + enc(rev));
  if (compare && compare !== current) {
    const projects = await Promise.all([read(compare), read(current)]);
    comparison(history, projects);
    return;
  }
  const p = await read(current);
  const title = titleBar(p);
  const bar = el('div', undefined, 'revision-bar');
  let active;
  bar.append(revisionSelect(history, current, 'Browse revisions',
    rev => location.href = tabURL(id, rev, active)));
  if (history.revisions.length > 1) {
    const index = history.revisions.indexOf(current);
    const url = index > 0 ? compareURL(id, history.revisions[index - 1], current) :
      compareURL(id, current, history.revisions[1]);
    bar.append(action('Compare revisions', 'git-compare', url));
  }
  const zip = action('Download revision ZIP', 'download', base + '/revisions/' + enc(current) + '/archive.zip', 'button primary zip');
  zip.download = id + '-' + current + '.zip';
  if (publishing) bar.append(action('Add revision', 'plus', '/?view=import&append=' + enc(id)));
  bar.append(zip);
  title.append(bar);
  const tags = el('div', undefined, 'detail-tags');
  if (current !== history.current) tags.append(link('Historical revision · Open current', projectURL(id)));
  if (history.recommended) tags.append(current === history.recommended
    ? el('span', 'Recommended revision', 'status')
    : link('Open recommended · ' + history.recommended, projectURL(id, history.recommended)));
  for (const tag of p.tags || []) tags.append(link('#' + tag, '/?tag=' + enc(tag)));
  if (tags.childElementCount) app.append(tags);
  const nav = el('nav', undefined, 'project-tabs');
  nav.setAttribute('aria-label', 'Project sections');
  for (const [key, label, symbol] of tabs) {
    const a = action(label, symbol, tabURL(id, current, key), 'project-tab');
    a.dataset.tab = key;
    nav.append(a);
  }
  const workspace = el('div', undefined, 'project-workspace');
  const grid = el('div', undefined, 'detail-grid');
  const preview = el('section', undefined, 'panel detail-preview');
  const prints = printPanels(p, publishing);
  const info = overview(p, prints.overview), evidence = validation(p);
  grid.append(preview, info, evidence);
  workspace.append(grid);
  app.append(nav, workspace);
  const sections = new Map();
  const create = {files: () => files(p), revisions: () => timeline(p, history, read, publishing),
    history: () => prints.history};
  let mounted = false;
  function showTab() {
    const key = new URLSearchParams(location.search).get('tab');
    const [next, title] = tabs.find(([tab]) => tab === key) || tabs[0];
    active = next;
    document.title = title + ' · ' + p.name + ' · PrintBench';
    for (const a of nav.children) {
      if (a.dataset.tab === active) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    grid.hidden = active !== 'overview' && active !== 'validation';
    info.hidden = active !== 'overview';
    evidence.hidden = active !== 'validation';
    if (!grid.hidden) {
      if (!mounted) {
        renderPreview(preview, [p], publishing);
        mounted = true;
      }
      if (!evidence.hidden) {
        for (const analysis of preview.querySelectorAll('details.mesh-analysis')) analysis.open = true;
      }
    } else if (!sections.has(active)) {
      const section = create[active]();
      sections.set(active, section);
      workspace.append(section);
    }
    for (const [tab, section] of sections) section.hidden = tab !== active;
  }
  app.addEventListener('click', event => {
    const a = event.target.closest('a[data-tab]');
    if (!a || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (a.dataset.tab !== active) window.history.pushState(null, '', a.href);
    showTab();
    if (!nav.contains(a)) nav.querySelector('[aria-current]').focus();
  });
  window.addEventListener('popstate', showTab);
  showTab();
}

function comparisonTable(title, projects, rows) {
  const section = el('details', undefined, 'panel diff');
  section.open = true;
  const table = el('table'), head = table.createTHead().insertRow();
  const count = rows.filter(row => row.changed).length;
  const summary = el('summary', title);
  summary.append(el('span', count + ' of ' + rows.length + ' changed', 'muted'));
  section.append(summary, table);
  head.append(el('th', 'Field'), ...projects.map(p => el('th', p.revision)));
  const body = table.createTBody();
  for (const {label, values, kind, changed} of rows) {
    const row = body.insertRow(), heading = el('th', label);
    heading.scope = 'row';
    if (changed) {
      row.classList.add('changed');
      if (title !== 'Files') heading.append(el('small', 'Changed'));
    }
    row.append(heading);
    values.forEach((value, i) => {
      const cell = row.insertCell();
      if (value == null) cell.textContent = '—';
      else if (kind === 'file') {
        const item = link(value.name, fileURL(projects[i], value.name), 'filename');
        item.title = 'SHA-256 ' + value.sha256;
        cell.append(item, el('small', value.bytes.toLocaleString() + ' bytes · ' + value.sha256.slice(0, 12)));
      } else if (kind === 'list') {
        const list = el('ul');
        for (const r of value) list.append(el('li', r));
        cell.append(list);
      } else if (kind === 'status') cell.append(el('span', value, 'status ' + value));
      else cell.append(el('span', value, 'notes'));
    });
  }
  return section;
}

function comparison(history, projects) {
  const [a, b] = projects, id = b.id;
  document.title = a.revision + ' → ' + b.revision + ' · ' + b.name + ' · PrintBench';
  const title = titleBar(b);
  title.append(action('Back to ' + b.revision, 'arrow-left', projectURL(id, b.revision), 'button back'));
  const bar = el('div', undefined, 'compare-bar');
  bar.append(revisionSelect(history, a.revision, 'From', rev => location.href = compareURL(id, rev, b.revision), b.revision),
    action('Swap', 'arrow-left-right', compareURL(id, b.revision, a.revision)),
    revisionSelect(history, b.revision, 'To', rev => location.href = compareURL(id, a.revision, rev), a.revision));
  const preview = el('section', undefined, 'panel detail-preview');
  const {rows, artifacts} = compareRevisions(a, b);
  const histories = el('div', undefined, 'histories');
  const selection = reportSelection();
  histories.append(...projects.map(p => printHistory(p, selection)));
  app.append(bar, preview, comparisonTable('Design and checks', projects, rows),
    comparisonTable('Files', projects, artifacts), histories);
  renderPreview(preview, projects);
}
