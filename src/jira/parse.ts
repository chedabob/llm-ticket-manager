import { parse } from 'csv-parse/sync';
import type { LinkKind, Priority, Status, TicketType } from '../core/types.ts';
import { toMarkdown } from './markup.ts';

export interface JiraIssue {
  key: string; id: string; project: string; type: string; title: string; description: string; status: string; category: string;
  priority: Priority; labels: string[]; components: string[]; due_date: string | null; estimate: number | null;
  parent: string | null; links: { kind: LinkKind; key: string }[];
  created: string | null; updated: string | null; resolved: string | null; assignee: string; reporter: string;
  fields: { type: string; status: string; category: string; priority: string; resolution: string; assignee: string; reporter: string; sprints: string[]; fix_versions: string[]; affected_versions: string[]; created: string | null; updated: string | null };
  comments: { ref: string; at: string | null; author: string; body: string }[];
  attachments: { at: string | null; author: string; filename: string; url: string }[];
  raw: Record<string, string[]>;
}
export interface JiraExport { projects: { key: string; name: string; description: string }[]; issues: JiraIssue[]; site: string | null; problems: string[] }

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** Exports carry no time zone. JIRA writes them in the exporting person's, so read them as this computer's. */
export function parseDate(s: string): Date | null {
  s = s.trim();
  if (!s) return null;
  const m = /^(\d{1,2})[/ -](\p{L}{3})\p{L}*\.?[/ -](\d{2}|\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)?)?$/iu.exec(s);
  if (m) {
    const month = MONTHS.indexOf(m[2]!.toLowerCase());
    if (month < 0) return null;
    const hour = Number(m[4] ?? 0), h = m[6] ? hour % 12 + (/p/i.test(m[6]) ? 12 : 0) : hour;
    return new Date(m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]), month, Number(m[1]), h, Number(m[5] ?? 0));
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return null;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00` : s.replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : d;
}
const dayOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const PRIORITY: Record<string, Priority> = {
  highest: 'highest', blocker: 'highest', critical: 'highest', high: 'high', major: 'high', medium: 'medium', normal: 'medium',
  low: 'low', minor: 'low', lowest: 'lowest', trivial: 'lowest',
};
export const suggestType = (t: string): TicketType => /^(bug|defect)$/i.test(t) ? 'bug' : /^(improvement|enhancement)$/i.test(t) ? 'improvement' : 'task';
/** Work a person has started goes to Backlog, so that no agent picks it up. */
export const suggestStatus = (category: string): Status => /^done$/i.test(category) ? 'done' : /^(to do|new)$/i.test(category) ? 'todo' : 'backlog';

export function parseExport(files: { name: string; text: string }[]): JiraExport {
  const problems: string[] = [];
  const issues = new Map<string, JiraIssue>();
  const projects = new Map<string, JiraExport['projects'][number]>();
  let site: string | null = null;

  for (const file of files) {
    let rows: string[][];
    const text = file.text.replace(/^\uFEFF/, '');
    const first = text.slice(0, text.indexOf('\n') < 0 ? undefined : text.indexOf('\n'));
    try { rows = parse(text, { delimiter: first.includes(',') ? ',' : first.includes(';') ? ';' : '\t', relax_column_count: true, skip_empty_lines: true }); }
    catch (e: any) { problems.push(`${file.name} could not be read as CSV: ${e.message}`); continue; }
    const header = rows.shift()?.map(h => h.trim()) ?? [];
    const columns = new Map<string, number[]>();
    header.forEach((h, i) => { const k = h.toLowerCase(); columns.set(k, [...columns.get(k) ?? [], i]); });
    // Two columns can differ only by a capital letter, so originals are kept under their exact names.
    const exact = new Map<string, number[]>();
    header.forEach((h, i) => exact.set(h, [...exact.get(h) ?? [], i]));
    const missing = ['issue key', 'summary', 'issue type', 'status'].filter(c => !columns.has(c));
    if (missing.length) { problems.push(`${file.name} is not a JIRA "all fields" export in English: it has no column named ${missing.join(' or ')}.`); continue; }

    const all = (r: string[], ...names: string[]) => names.flatMap(n => columns.get(n) ?? []).map(i => r[i] ?? '').filter(v => v.trim());
    const one = (r: string[], ...names: string[]) => all(r, ...names)[0]?.trim() ?? '';

    // Comments and attachments name people by account ID only; other columns pair IDs with names.
    const people = new Map<string, string>();
    for (const [name, at] of columns) {
      const ids = columns.get(`${name} id`);
      if (ids && /^(assignee|reporter|creator|watchers|project lead)$/.test(name)) for (const r of rows) at.forEach((c, i) => {
        const id = ids[i] === undefined ? '' : r[ids[i]!];
        if (id && r[c]) { people.set(id, r[c]!); people.set(id.split(':').pop()!, r[c]!); }
      });
    }
    const person = (id: string) => people.get(id) ?? people.get(id.split(':').pop()!);

    rows.forEach((r, n) => {
      const key = one(r, 'issue key').toUpperCase();
      const where = key || `${file.name}, ticket ${n + 1}`;
      if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) { problems.push(`${where}: skipped, it has no usable issue key.`); return; }
      if (r.length !== header.length) problems.push(`${where}: this row has ${r.length} values for ${header.length} columns, so check it after importing.`);
      const date = (v: string, what: string) => {
        const d = parseDate(v);
        if (v && !d) problems.push(`${where}: could not read the ${what} date "${v.slice(0, 40)}".`);
        return d;
      };
      const iso = (v: string, what: string) => date(v, what)?.toISOString() ?? null;
      const project = one(r, 'project key') || key.replace(/-\d+$/, '');
      projects.set(project, projects.get(project) ?? { key: project, name: one(r, 'project name') || project, description: toMarkdown(one(r, 'project description'), person) });

      const links: JiraIssue['links'] = [];
      for (const [name, at] of columns) {
        const m = /^(inward|outward) issue link \((.+)\)$/.exec(name);
        if (!m) continue;
        const inward = m[1] === 'inward';
        for (const i of at) {
          const other = r[i]?.trim().toUpperCase();
          if (!other || other === key) continue;
          if (/^block/.test(m[2]!)) links.push({ kind: inward ? 'blocked_by' : 'blocks', key: other });
          else if (/^duplicate/.test(m[2]!)) { if (!inward) links.push({ kind: 'duplicates', key: other }); }
          else links.push({ kind: 'relates_to', key: other });
        }
      }

      const seen = new Map<string, number>();
      const comments = all(r, 'comment').map(c => {
        const [, at = '', id = '', body = c] = /^([^;]*);([^;]*);([\s\S]*)$/.exec(c) ?? [];
        const nth = (seen.get(`${at};${id}`) ?? 0) + 1;
        seen.set(`${at};${id}`, nth);
        return { ref: `${at};${id};${nth}`, at: at ? iso(at, 'comment') : null, author: person(id) ?? 'JIRA user', body: toMarkdown(body, person) };
      });
      const attachments = all(r, 'attachment').flatMap(a => {
        // The file name may itself contain semicolons, so take the link from the end.
        const m = /^([^;]*);([^;]*);([\s\S]*);(https?:\/\/[^\s;]+)$/.exec(a);
        if (!m) { problems.push(`${where}: could not read one attachment entry. It is kept under the original columns.`); return []; }
        site ??= new URL(m[4]!).origin;
        return [{ at: iso(m[1]!, 'attachment'), author: person(m[2]!) ?? 'JIRA user', filename: m[3]!, url: m[4]! }];
      });

      const priority = one(r, 'priority');
      if (priority && !PRIORITY[priority.toLowerCase()]) problems.push(`${where}: priority "${priority}" is not one of ours, so it becomes medium.`);
      const title = one(r, 'summary') || key;
      if (title.length > 255) problems.push(`${where}: the title is longer than 255 characters and was shortened.`);
      const estimate = Number(one(r, 'custom field (story points)', 'custom field (story point estimate)', 'story points') || NaN);
      const created = iso(one(r, 'created'), 'created'), updated = iso(one(r, 'updated'), 'updated');
      const status = one(r, 'status'), category = one(r, 'status category') || (/^(done|closed|resolved)/i.test(status) ? 'Done' : /^(to do|open|backlog|new|reopened)/i.test(status) ? 'To Do' : 'In Progress');
      const type = one(r, 'issue type'), assignee = one(r, 'assignee'), reporter = one(r, 'reporter');
      const due = date(one(r, 'due date'), 'due');
      const sorted = (v: string[]) => [...new Set(v.map(x => x.trim()))];
      if (issues.has(key)) problems.push(`${key} appears more than once. The last one is used.`);
      issues.set(key, {
        key, id: one(r, 'issue id'), project, type, title: title.slice(0, 255), description: toMarkdown(one(r, 'description'), person), status, category,
        priority: PRIORITY[priority.toLowerCase()] ?? 'medium', labels: sorted(all(r, 'labels')),
        components: sorted(all(r, 'components', 'component/s', 'custom field (component)', 'custom field (components)')),
        due_date: due && dayOf(due), estimate: Number.isFinite(estimate) ? estimate : null, parent: one(r, 'parent key').toUpperCase() || null, links,
        created, updated, resolved: iso(one(r, 'resolved'), 'resolved'), assignee, reporter,
        fields: { type, status, category, priority, resolution: one(r, 'resolution'), assignee, reporter, sprints: sorted(all(r, 'sprint', 'custom field (sprint)')),
          fix_versions: sorted(all(r, 'fix versions', 'fix version/s')), affected_versions: sorted(all(r, 'affects versions', 'affects version/s')), created, updated },
        comments, attachments,
        raw: Object.fromEntries([...exact].map(([name, at]) => [name, at.map(i => r[i] ?? '').filter(v => v !== '')])),
      });
    });
  }
  return { projects: [...projects.values()], issues: [...issues.values()], site, problems };
}
