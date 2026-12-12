import {test} from 'node:test';
import assert from 'node:assert/strict';
import {reportStats, reportPage, journalFeed, newestFirst} from '../web/journal-data.mjs';

test('success rate excludes unreadable reports and is absent without measurements', () => {
  const unreadable = {report: {id: 'lost', unavailable: true}};
  const pass = {report: {result: 'passed'}};
  const fail = {report: {result: 'failed'}};
  assert.equal(reportStats([]).rate, '—');
  assert.equal(reportStats([unreadable]).rate, '—');
  assert.deepEqual(reportStats([pass, pass, unreadable, fail]),
    {rate: '67%', passed: 2, failed: 1, unavailable: 1});
});

test('journal keeps historical prints and follows independent revision cursors across batches', async () => {
  const project = {id: 'case', name: 'Case', updated_at: '2026-02-01', revision: 'r2'};
  const api = async path => {
    switch (path) {
      case '/api/projects/case/history': return {revisions: ['r1', 'r2']};
      case '/api/projects/case/revisions/r2/attempt-pages': return {reports: [], before: null};
      case '/api/projects/case/revisions/r1/attempt-pages':
        return {reports: Array.from({length: 20}, (_, i) => ({id: String(21-i)})), before: '2'};
      case '/api/projects/case/revisions/r1/attempt-pages/2': return {reports: [{id: '1'}], before: null};
      default: throw Error('Unexpected request');
    }
  };
  const next = journalFeed(api, [project]);
  const first = await next();
  assert.equal(first.more, true);
  assert.equal(first.entries.length, 20);
  assert.equal(first.entries[0].project.revision, 'r1');
  const last = await next();
  assert.equal(last.more, false);
  assert.deepEqual(last.entries, [{project: {id: 'case', name: 'Case', revision: 'r1'}, report: {id: '1'}}]);
});

test('journal limits parallelism and pages searched, surfacing failures beside other results', async () => {
  let count = 0, active = 0, peak = 0;
  const api = async path => {
    count++;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--;
    if (path.includes('/0/')) throw Error('Unreadable project');
    if (path.endsWith('/history')) return {revisions: ['r1']};
    if (path.includes('/1/')) throw Error('Unreadable page');
    return {reports: path.includes('/2/') ? [{id: 'good'}] : []};
  };
  const projects = Array.from({length: 25}, (_, i) => ({id: String(i), updated_at: '2026'}));
  const next = journalFeed(api, projects);
  const first = await next();
  assert.equal(first.more, true);
  assert.ok(count <= 24);
  assert.ok(peak <= 3);
  const pages = [first];
  while (pages.at(-1).more && pages.length < 4) pages.push(await next());
  assert.equal(pages.at(-1).more, false);
  assert.equal(pages.flatMap(page => page.errors).length, 2);
  assert.deepEqual(pages.flatMap(page => page.entries).map(entry => entry.report.id), ['good']);
  const failing = async () => { throw Error('Unavailable'); };
  await assert.rejects(reportPage(failing, {id: 'test', revision: 'r1'}), /Unavailable/);
});

test('journal uses actual instants across offsets and fractions and puts unreadable prints last', () => {
  const times = [undefined,'2026-04-01T12:00:00+00:00','2026-04-01T10:00:00-05:00',
    '2026-04-01T12:00:00.500000Z','2026-04-01T12:00:00.500001+00:00'];
  const entries = times.map((recorded_at,id)=>({report:{id,recorded_at}}));
  assert.deepEqual(entries.sort(newestFirst).map(e=>e.report.id),[2,4,3,1,0]);
});
