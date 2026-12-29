import { createHash } from 'node:crypto';
import { mimeOf, RuleError, type Store } from '../core/store.ts';
import {
  HUMAN, JIRA, type ImportPreview, type ImportResult, type JiraFields, type JiraInfo, type Priority, type Status, type SyncItem, type TicketType, type Criterion,
} from '../core/types.ts';
import { suggestStatus, suggestType, type JiraExport, type JiraIssue } from './parse.ts';

/** What JIRA holds, as far as we know: from the last import or the last "mark as updated". */
interface Baseline {
  title: string; type: TicketType; priority: Priority; description: string; labels: string[]; components: string[];
  due_date: string | null; estimate: number | null; parent: string | null; links: string[];
  acceptance_criteria?: Criterion[]; report?: string; status_done?: boolean;
}
export interface ImportMap { types: Record<string, TicketType>; statuses: Record<string, Status> }

const FIELDS = ['title', 'type', 'priority', 'description', 'labels', 'components', 'due_date', 'estimate', 'parent'] as const;
type Field = (typeof FIELDS)[number];
const LISTS = new Set<string>(['labels', 'components']);
const LABEL: Record<string, string> = { title: 'Title', type: 'Type', priority: 'Priority', description: 'Description', labels: 'Labels', components: 'Components', due_date: 'Due date', estimate: 'Estimate', parent: 'Parent' };

const same = (a: unknown, b: unknown) => JSON.stringify(Array.isArray(a) ? [...a].sort() : a ?? null) === JSON.stringify(Array.isArray(b) ? [...b].sort() : b ?? null);
const text = (v: unknown) => v === null || v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v);
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 10);
const letters = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

export class JiraSync {
  private store: Store;
  constructor(store: Store) { this.store = store; }

  private row(id: number): any { return this.store.db.prepare('SELECT * FROM tickets WHERE id = ?').get(id); }
  private keyOf(id: number | null): string | null {
    if (!id) return null;
    const r = this.row(id);
    return r.jira_key ?? r.key;
  }

  private links(id: number): string[] {
    return (this.store.db.prepare(`
      SELECT l.kind, coalesce(o.jira_key, o.key) AS key FROM links l JOIN tickets o ON o.id = l.to_id WHERE l.from_id = @id
      UNION ALL SELECT CASE l.kind WHEN 'blocks' THEN 'blocked by' WHEN 'duplicates' THEN 'duplicated by' ELSE l.kind END, coalesce(o.jira_key, o.key)
      FROM links l JOIN tickets o ON o.id = l.from_id WHERE l.to_id = @id`).all({ id }) as any[]).map(l => `${l.kind.replaceAll('_', ' ')} ${l.key}`).sort();
  }

  private report(r: any): string {
    const commits: string[] = JSON.parse(r.commits);
    return [r.work_summary, r.testing_notes && `**Testing**\n\n${r.testing_notes}`, r.branch && `Branch: ${r.branch}`, commits.length && `Commits: ${commits.join(', ')}`].filter(Boolean).join('\n\n');
  }

  private current(r: any): Baseline {
    return {
      title: r.title, type: r.type, priority: r.priority, description: r.description, labels: JSON.parse(r.labels), components: JSON.parse(r.components),
      due_date: r.due_date, estimate: r.estimate, parent: this.keyOf(r.parent_id), links: this.links(r.id),
      acceptance_criteria: JSON.parse(r.acceptance_criteria), report: this.report(r),
    };
  }

  /** Everything that differs from JIRA, including the whole ticket if it was created here. */
  items(id: number): SyncItem[] {
    const r = this.row(id), now = this.current(r), base: Partial<Baseline> | null = JSON.parse(r.jira_baseline ?? 'null');
    const ticks = new Set<string>(JSON.parse(r.jira_ticks));
    const out: SyncItem[] = [];
    const add = (name: string, label: string, from: string | null, to: string, more: Partial<SyncItem> = {}) => {
      const itemId = `${name}:${hash(to)}`; // a tick stops counting once the value changes again
      out.push({ id: itemId, label, from, to, copy: true, ticked: ticks.has(itemId), ...more });
    };
    for (const f of FIELDS) {
      if (base ? !same(now[f], base[f]) : text(now[f])) add(f, LABEL[f]!, base ? text(base[f]) : null, text(now[f]));
    }
    const criteria = now.acceptance_criteria!;
    if (!same(criteria, base?.acceptance_criteria ?? [])) add('criteria', 'Acceptance criteria', null, criteria.map(c => `- [${c.done ? 'x' : ' '}] ${c.text}`).join('\n'));
    for (const l of now.links) if (!base?.links?.includes(l)) add(`link ${l}`, 'New link', null, l, { copy: false });
    for (const l of base?.links ?? []) if (!now.links.includes(l)) add(`unlink ${l}`, 'Removed link', l, '', { copy: false });
    if (now.report && now.report !== base?.report) add('report', 'Work report, as a comment', null, now.report);
    for (const c of this.store.db.prepare('SELECT * FROM comments WHERE ticket_id = ? AND author <> ? AND jira_copied_at IS NULL ORDER BY id').all(id, JIRA) as any[])
      add(`comment ${c.id}`, 'New comment', null, c.body, { by: c.author });
    for (const a of this.store.db.prepare('SELECT * FROM attachments WHERE ticket_id = ? AND jira_url IS NULL AND jira_copied_at IS NULL ORDER BY id').all(id) as any[])
      add(`file ${a.id}`, 'New file', null, a.filename, { copy: false, attachment_id: a.id, by: a.uploaded_by });
    const fields: JiraFields | null = JSON.parse(r.jira_fields ?? 'null');
    if ((r.status === 'jira' || r.status === 'done') && !base?.status_done && fields?.category !== 'Done')
      add('status', 'Status', fields?.status ?? null, 'Done', { copy: false });
    return out;
  }

  info(id: number): JiraInfo | null {
    const r = this.row(id);
    if (this.store.project(r.project_id).source !== 'jira') return null;
    const now = this.current(r) as any;
    return {
      fields: JSON.parse(r.jira_fields ?? 'null'), synced_at: r.jira_synced_at, items: this.items(id), raw: JSON.parse(r.jira_raw ?? '{}'),
      conflicts: Object.entries(JSON.parse(r.jira_conflicts ?? '{}')).map(([field, jira]) => ({ field, jira: text(jira), mine: text(now[field]) })),
    };
  }

  private jiraTicket(ref: string) {
    const t = this.store.ticket(ref);
    if (this.store.project(t.project_id).source !== 'jira') throw new RuleError(400, `${t.key} is not in a project that came from JIRA.`);
    return t;
  }

  tick(ref: string, item: string, on: boolean) {
    const t = this.jiraTicket(ref);
    this.store.write(() => {
      const known = new Set(this.items(t.id).map(i => i.id));
      if (!known.has(item)) throw new RuleError(409, 'That item has changed since you opened the ticket. Check it again.');
      const ticks = new Set((JSON.parse(this.row(t.id).jira_ticks) as string[]).filter(i => known.has(i)));
      if (on) ticks.add(item); else ticks.delete(item);
      this.store.db.prepare('UPDATE tickets SET jira_ticks = ? WHERE id = ?').run(JSON.stringify([...ticks]), t.id);
      this.store.record(HUMAN, 'jira_ticked', { on, item: item.split(':')[0] }, t);
    });
  }

  /** Links a ticket created here to the issue the human made for it in JIRA. */
  setKey(ref: string, key: string) {
    const t = this.jiraTicket(ref);
    key = key.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) throw new RuleError(400, 'Enter a JIRA key such as WEB-142.');
    this.store.write(() => {
      const taken = this.store.db.prepare('SELECT key FROM tickets WHERE (jira_key = ? OR key = ?) AND id <> ?').get(key, key, t.id) as any;
      if (taken) throw new RuleError(409, `${key} already belongs to ticket ${taken.key}.`);
      if (this.row(t.id).jira_baseline) throw new RuleError(409, `${t.key} is already linked to ${t.jira_key}.`);
      const site = this.store.project(t.project_id).jira_url;
      this.store.set(t, { jira_key: key, jira_url: site && `${site}/browse/${key}` });
      this.store.record(HUMAN, 'jira_key_set', { key }, t);
    });
  }

  resolve(ref: string, field: string, use: 'mine' | 'jira') {
    const t = this.jiraTicket(ref);
    this.store.write(() => {
      const conflicts = JSON.parse(this.row(t.id).jira_conflicts ?? '{}');
      if (!(field in conflicts)) throw new RuleError(404, 'That conflict is already settled.');
      if (use === 'jira') this.store.updateTicket(HUMAN, t.id, { [field]: conflicts[field] });
      delete conflicts[field];
      this.store.set(t, { jira_conflicts: Object.keys(conflicts).length ? JSON.stringify(conflicts) : null });
      this.store.record(HUMAN, 'conflict_settled', { field, use }, t);
    });
  }

  markUpdated(ref: string) {
    const t = this.jiraTicket(ref);
    if (t.status !== 'jira') throw new RuleError(409, `${t.key} is not in Ready for JIRA update.`);
    if (!t.jira_key) throw new RuleError(400, 'Create this ticket in JIRA first, then enter its key here.');
    return this.store.write(() => {
      const at = this.store.stamp();
      const base: Baseline = { ...this.current(this.row(t.id)), status_done: true };
      this.store.set(t, { jira_baseline: JSON.stringify(base), jira_conflicts: null, jira_ticks: '[]', jira_synced_at: at });
      this.store.db.prepare('UPDATE comments SET jira_copied_at = ? WHERE ticket_id = ? AND author <> ? AND jira_copied_at IS NULL').run(at, t.id, JIRA);
      this.store.db.prepare('UPDATE attachments SET jira_copied_at = ? WHERE ticket_id = ? AND jira_url IS NULL AND jira_copied_at IS NULL').run(at, t.id);
      this.store.record(HUMAN, 'jira_updated', {}, t);
      return this.store.move(t.id, 'done');
    });
  }

  // --- import ---

  private savedMap(x: JiraExport): ImportMap {
    const map: ImportMap = { types: {}, statuses: {} };
    for (const p of x.projects) {
      const saved = JSON.parse((this.store.db.prepare('SELECT jira_map FROM projects WHERE key = ?').get(p.key) as any)?.jira_map ?? 'null');
      if (saved) { Object.assign(map.types, saved.types); Object.assign(map.statuses, saved.statuses); }
    }
    return map;
  }

  /** Runs the whole import, counts what it did, then undoes it. */
  preview(x: JiraExport, chosen?: ImportMap): ImportPreview {
    const saved = this.savedMap(x);
    const count = <T>(pick: (i: JiraIssue) => string, to: (i: JiraIssue) => T) => {
      const m = new Map<string, { name: string; count: number; to: T }>();
      for (const i of x.issues) { const e = m.get(pick(i)) ?? { name: pick(i), count: 0, to: to(i) }; e.count++; m.set(e.name, e); }
      return [...m.values()].sort((a, b) => b.count - a.count);
    };
    const types = count(i => i.type, i => chosen?.types[i.type] ?? saved.types[i.type] ?? suggestType(i.type));
    const statuses = count(i => i.status, i => chosen?.statuses[i.status] ?? saved.statuses[i.status] ?? suggestStatus(i.category));
    const map: ImportMap = { types: Object.fromEntries(types.map(t => [t.name, t.to])), statuses: Object.fromEntries(statuses.map(s => [s.name, s.to])) };
    let result!: ImportResult;
    const undo = new Error('preview');
    try { this.store.write(() => { result = this.apply(x, map); throw undo; }); } catch (e) { if (e !== undo) throw e; }
    return { ...result, types, statuses };
  }

  import(x: JiraExport, map: ImportMap): ImportResult { return this.store.write(() => this.apply(x, map)); }

  private apply(x: JiraExport, map: ImportMap): ImportResult {
    const { store } = this, { db } = store;
    if (!x.issues.length) throw new RuleError(400, x.problems[0] ?? 'There are no tickets in this file.');
    const result: ImportResult = { projects: x.projects.map(p => p.key), created: 0, updated: 0, unchanged: 0, conflicts: 0, comments: 0, attachments: 0, problems: [...x.problems] };
    const projectIds = new Map<string, number>();
    for (const p of x.projects) {
      const row = db.prepare('SELECT id, source FROM projects WHERE key = ?').get(p.key) as any;
      if (row && row.source !== 'jira') throw new RuleError(409, `The key ${p.key} already belongs to a project that was started empty, so this export cannot be added to it.`);
      const id = row?.id ?? store.createProject({ ...p, source: 'jira', jira_url: x.site }).id;
      db.prepare('UPDATE projects SET jira_map = ?, jira_url = coalesce(jira_url, ?) WHERE id = ?').run(JSON.stringify(map), x.site, id);
      projectIds.set(p.key, id);
    }
    const find = (key: string) => db.prepare('SELECT * FROM tickets WHERE jira_key = ?').get(key) as any;
    const at = store.stamp();
    const position = new Map<string, number>();
    const rank = (i: JiraIssue) => i.raw['Custom field (Rank)']?.[0] ?? '';
    const issues = [...x.issues].sort((a, b) => rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0);
    const existed = new Set<string>();
    const changed = new Set<string>();

    // First every ticket, then what ties them together.
    for (const i of issues) {
      const project_id = projectIds.get(i.project)!;
      if (find(i.key)) { existed.add(i.key); continue; }
      const status = map.statuses[i.status] ?? suggestStatus(i.category);
      const slot = `${project_id} ${status}`;
      const next = position.get(slot) ?? (db.prepare('SELECT coalesce(max(position), -1) + 1 AS n FROM tickets WHERE project_id = ? AND status = ?').get(project_id, status) as any).n;
      position.set(slot, next + 1);
      const site = x.site ?? store.project(project_id).jira_url;
      const id = Number(db.prepare(`INSERT INTO tickets (project_id, key, type, title, description, status, priority, labels, components, due_date, estimate, position, reporter,
        created_at, updated_at, completed_at, jira_key, jira_id, jira_url) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(project_id, i.key, map.types[i.type] ?? suggestType(i.type), i.title, i.description, status,
        i.priority, JSON.stringify(i.labels), JSON.stringify(i.components), i.due_date, i.estimate, next, JIRA, i.created ?? at, i.updated ?? i.created ?? at,
        status === 'done' ? i.resolved ?? i.updated ?? at : null, i.key, i.id, site && `${site}/browse/${i.key}`).lastInsertRowid);
      store.record(JIRA, 'imported', { status }, { project_id, id });
      result.created++;
    }

    for (const i of issues) {
      const r = find(i.key), isNew = !existed.has(i.key);
      const parent = i.parent ? find(i.parent) : null;
      if (i.parent && !parent) result.problems.push(`${i.key}: its parent ${i.parent} is not in the export.`);
      const base: Baseline | null = JSON.parse(r.jira_baseline ?? 'null');
      const remote: Baseline = {
        title: i.title, type: map.types[i.type] ?? suggestType(i.type), priority: i.priority, description: i.description, labels: i.labels, components: i.components,
        due_date: i.due_date, estimate: i.estimate, parent: parent ? i.parent : null, links: [],
      };

      const loops = (id: number | null): boolean => { for (let p = id; p; p = this.row(p).parent_id) if (p === r.id) return true; return false; };
      const usable = !parent || (parent.project_id === r.project_id && !loops(parent.id));
      if (!usable) { result.problems.push(`${i.key}: ${i.parent} cannot be its parent here.`); remote.parent = null; }
      if (isNew) { if (parent && usable) db.prepare('UPDATE tickets SET parent_id = ? WHERE id = ?').run(parent.id, r.id); }
      else {
        // Three-way: take JIRA's change unless the same field was also changed here.
        const local = this.current(r) as any, take: Record<string, unknown> = {}, conflicts = JSON.parse(r.jira_conflicts ?? '{}');
        for (const f of FIELDS as readonly Field[]) {
          if (!base || same(remote[f], base[f])) continue;
          changed.add(i.key);
          if (same(local[f], remote[f])) delete conflicts[f];
          else if (same(local[f], base[f])) { take[f === 'parent' ? 'parent_id' : f] = f === 'parent' ? parent?.id ?? null : remote[f]; delete conflicts[f]; }
          else { conflicts[f] = remote[f]; result.conflicts++; }
        }
        const before: JiraFields | null = JSON.parse(r.jira_fields ?? 'null');
        if (before && before.status !== i.status) {
          changed.add(i.key);
          const to = map.statuses[i.status] ?? suggestStatus(i.category);
          if (['backlog', 'todo', 'done'].includes(r.status) && r.status !== to) {
            store.move(r.id, to, null, JIRA);
            if (to === 'done') db.prepare('UPDATE tickets SET completed_at = ? WHERE id = ?').run(i.resolved ?? at, r.id);
          } else if (r.status !== to) result.problems.push(`${i.key}: JIRA moved it to "${i.status}". It stays where it is here, because it is being worked on.`);
        }
        const text = Object.keys(conflicts).length ? JSON.stringify(conflicts) : null;
        if (Object.keys(take).length || text !== r.jira_conflicts) store.set(store.ticket(r.id), { ...take, jira_conflicts: text });
      }

      this.importComments(r.id, i, isNew, result, changed);
      this.importAttachments(r.id, i, result, changed);
      db.prepare('UPDATE tickets SET jira_id = ?, jira_fields = ?, jira_raw = ?, jira_baseline = ? WHERE id = ?').run(i.id, JSON.stringify(i.fields), JSON.stringify(i.raw),
        JSON.stringify({ ...remote, links: base?.links ?? [], acceptance_criteria: base?.acceptance_criteria, report: base?.report, status_done: base?.status_done }), r.id);
    }
    this.importLinks(issues, find, result, changed);

    for (const key of existed) {
      if (changed.has(key)) { const r = find(key); store.record(JIRA, 'reimported', {}, { project_id: r.project_id, id: r.id }); result.updated++; } else result.unchanged++;
    }
    return result;
  }

  private importComments(id: number, i: JiraIssue, isNew: boolean, result: ImportResult, changed: Set<string>) {
    const { db } = this.store;
    const known = new Map((isNew ? [] : db.prepare('SELECT id, jira_ref, body FROM comments WHERE ticket_id = ? AND jira_ref IS NOT NULL').all(id) as any[]).map(c => [c.jira_ref, c]));
    const mine = isNew ? [] : db.prepare('SELECT id, body FROM comments WHERE ticket_id = ? AND jira_ref IS NULL AND jira_copied_at IS NOT NULL').all(id) as any[];
    for (const c of i.comments) {
      const old = known.get(c.ref);
      if (old) {
        // Compared by letters, since our own comments come back with JIRA's formatting.
        if (old.body !== c.body && letters(old.body) !== letters(c.body)) { db.prepare('UPDATE comments SET body = ?, edited_at = ? WHERE id = ?').run(c.body, this.store.stamp(), old.id); changed.add(i.key); }
        continue;
      }
      const copied = mine.findIndex(m => letters(m.body) === letters(c.body));
      if (copied >= 0) { db.prepare('UPDATE comments SET jira_ref = ? WHERE id = ?').run(c.ref, mine.splice(copied, 1)[0].id); continue; }
      db.prepare(`INSERT INTO comments (ticket_id, author, body, kind, created_at, jira_author, jira_ref) VALUES (?,?,?,'imported',?,?,?)`)
        .run(id, JIRA, c.body, c.at ?? i.updated ?? this.store.stamp(), c.author, c.ref);
      result.comments++; changed.add(i.key);
    }
  }

  private importAttachments(id: number, i: JiraIssue, result: ImportResult, changed: Set<string>) {
    const { db } = this.store;
    const known = db.prepare('SELECT id, filename, jira_url, jira_copied_at FROM attachments WHERE ticket_id = ?').all(id) as any[];
    for (const a of i.attachments) {
      if (known.some(k => k.jira_url === a.url)) continue;
      const mine = known.find(k => !k.jira_url && k.jira_copied_at && k.filename === a.filename);
      if (mine) { mine.jira_url = a.url; db.prepare('UPDATE attachments SET jira_url = ? WHERE id = ?').run(a.url, mine.id); continue; }
      db.prepare('INSERT INTO attachments (ticket_id, filename, mime, uploaded_by, created_at, jira_url) VALUES (?,?,?,?,?,?)').run(id, a.filename, mimeOf(a.filename), JIRA, a.at ?? i.updated ?? this.store.stamp(), a.url);
      result.attachments++; changed.add(i.key);
    }
  }

  private importLinks(issues: JiraIssue[], find: (key: string) => any, result: ImportResult, changed: Set<string>) {
    const { db } = this.store;
    const before = new Map<string, string[]>(issues.map(i => [i.key, JSON.parse(find(i.key).jira_baseline).links]));
    const wanted = new Map<string, Set<string>>(issues.map(i => [i.key, new Set()]));
    const OPPOSITE: Record<string, string> = { blocks: 'blocked by', 'blocked by': 'blocks', 'relates to': 'relates to', duplicates: 'duplicated by' };
    for (const i of issues) for (const l of i.links) {
      const other = find(l.key), me = find(i.key), kind = l.kind.replace('_', ' ');
      if (!other) { result.problems.push(`${i.key}: its link "${kind} ${l.key}" was left out, because ${l.key} is not in the export.`); continue; }
      const had = before.get(i.key)!.includes(`${kind} ${l.key}`);
      wanted.get(i.key)!.add(`${kind} ${l.key}`);
      wanted.get(l.key)?.add(`${OPPOSITE[kind]} ${i.key}`);
      if (had) continue; // already known; if it is gone here, that was a choice made here
      try { this.store.link(JIRA, me.id, l.kind, other.id); }
      catch (e) { if (!(e instanceof RuleError)) throw e; result.problems.push(`${i.key}: its link "${kind} ${l.key}" was left out. ${e.message}`); wanted.get(i.key)!.delete(`${kind} ${l.key}`); wanted.get(l.key)?.delete(`${OPPOSITE[kind]} ${i.key}`); }
    }
    for (const i of issues) {
      const r = find(i.key), now = wanted.get(i.key)!, was = before.get(i.key)!;
      for (const gone of was.filter(l => !now.has(l))) {
        const m = /^(.*) (\S+)$/.exec(gone)!, other = find(m[2]!);
        if (!other || !issues.some(x => x.key === m[2])) { now.add(gone); continue; } // the other ticket is not in this file, so we cannot tell
        const [a, b] = m[1] === 'blocked by' || m[1] === 'duplicated by' ? [other.id, r.id] : [r.id, other.id];
        const kind = m[1] === 'relates to' ? 'relates_to' : /dup/.test(m[1]!) ? 'duplicates' : 'blocks';
        db.prepare(`DELETE FROM links WHERE kind = ? AND ((from_id = ? AND to_id = ?) OR (kind = 'relates_to' AND from_id = ? AND to_id = ?))`).run(kind, a, b, b, a);
      }
      if (!same([...now], was)) changed.add(i.key);
      const base = { ...JSON.parse(r.jira_baseline), links: [...now].sort() };
      db.prepare('UPDATE tickets SET jira_baseline = ? WHERE id = ?').run(JSON.stringify(base), r.id);
    }
  }
}
