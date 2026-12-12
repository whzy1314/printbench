// Parse the UTC offset and keep Python's sub-millisecond precision for ties.
function recordedTime({report}) {
  const text = report.recorded_at;
  const millis = Date.parse(text);
  if (!Number.isFinite(millis)) return -Infinity;
  const fraction = text.match(/\.(\d+)/)?.[1] || '';
  return millis + Number(fraction.padEnd(6, '0').slice(3, 6)) / 1000;
}

export function newestFirst(a, b) {
  const first = recordedTime(a), second = recordedTime(b);
  return first === second ? 0 : second - first;
}

export function reportStats(entries) {
  let passed = 0, failed = 0;
  for (const {report} of entries) {
    if (report.result === 'passed') passed++;
    if (report.result === 'failed') failed++;
  }
  const measured = passed + failed;
  return {passed, failed, unavailable: entries.length - measured,
    rate: measured ? Math.round(passed / measured * 100) + '%' : '—'};
}

export async function reportPage(api, project, before) {
  const path = '/api/projects/' + encodeURIComponent(project.id) + '/revisions/' +
    encodeURIComponent(project.revision) + '/attempt-pages';
  const page = await api(path + (before ? '/' + encodeURIComponent(before) : ''));
  return {entries: page.reports.map(report => ({project, report})), before: page.before};
}

// The catalog summarizes current revisions only. Walk published revision lists so an
// older print remains visible after an update. Bound requests per click on large libraries.
export function journalFeed(api, projects) {
  const remaining = [...projects].sort((a, b) => a.updated_at.localeCompare(b.updated_at));
  const pages = [];
  let offset = 0;
  return async function next() {
    const entries = [], errors = [];
    async function read() {
      if (offset < pages.length) {
        const {project, before} = pages[offset++];
        try {
          const page = await reportPage(api, project, before);
          entries.push(...page.entries);
          if (page.before) pages.push({project, before: page.before});
        } catch {
          errors.push('Could not read reports for ' + project.id + ' · ' + project.revision + '.');
        }
      } else if (remaining.length) {
        const project = remaining.pop();
        try {
          const history = await api('/api/projects/' + encodeURIComponent(project.id) + '/history');
          for (const revision of [...history.revisions].reverse()) {
            pages.push({project: {id: project.id, name: project.name, revision}});
          }
        } catch {
          errors.push('Could not read revisions for ' + project.id + '.');
        }
      }
    }
    const hasMore = () => offset < pages.length || remaining.length > 0;
    for (let i = 0; i < 8 && entries.length < 20 && hasMore(); i++) {
      await Promise.all([read(), read(), read()]);
    }
    return {entries, errors, more: hasMore()};
  };
}
