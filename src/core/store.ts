import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { openDb } from './db.ts';
import { JiraSync } from '../jira/sync.ts';
import { COLORS, type Person } from './names.ts';
import {
  HUMAN, JIRA, MAX_ATTACHMENT_BYTES, PRIORITIES, STATUS_LABEL,
  type Agent, type Attachment, type Comment, type HistoryEvent, type LinkKind, type Priority, type Project,
  type Status, type Ticket, type TicketDetail, type TicketRef, type TicketType, type Criterion,
} from './types.ts';

/** A request the rules do not allow. The message is written for whoever made it, agent or person. */
export class RuleError extends Error {
  status: 400 | 403 | 404 | 409;
  constructor(status: 400 | 403 | 404 | 409, message: string) { super(message); this.status = status; }
}

export interface TicketFields {
  type?: TicketType; title?: string; description?: string; acceptance_criteria?: Criterion[]; priority?: Priority;
  labels?: string[]; components?: string[]; due_date?: string | null; estimate?: number | null;
  parent?: string | null; blocked_reason?: string | null; assignee?: string | null;
  branch?: string; commits?: string[]; work_summary?: string; testing_notes?: string;
}
export interface TicketFilter {
  project_id?: number; status?: Status[]; type?: TicketType; priority?: Priority; assignee?: string; label?: string;
  search?: string; ready?: boolean; archived?: boolean; limit?: number; offset?: number;
}

const HUMAN_ONLY = ['due_date', 'assignee'] as const;
const JSON_FIELDS = new Set(['acceptance_criteria', 'labels', 'components', 'commits']);
const NAME_REST_MS = 24 * 3600_000;
const APPROVED = `('jira','done')`;
const PRIORITY_ORDER = `CASE t.priority ${PRIORITIES.map((p, i) => `WHEN '${p}' THEN ${i}`).join(' ')} END`;
const OPEN_BLOCKERS = `FROM links l JOIN tickets b ON b.id = l.from_id
  WHERE l.to_id = t.id AND l.kind = 'blocks' AND b.archived = 0 AND b.status NOT IN ${APPROVED}`;
const SELECT_TICKET = `SELECT t.*, p.key AS parent_key,
  (SELECT json_group_array(b.key) ${OPEN_BLOCKERS}) AS open_blockers,
  (SELECT count(*) FROM comments c WHERE c.ticket_id = t.id) AS comment_count,
  (SELECT count(*) FROM attachments a WHERE a.ticket_id = t.id) AS attachment_count
  FROM tickets t LEFT JOIN tickets p ON p.id = t.parent_id`;
// What an agent may claim, and in which order.
const READY = `t.status = 'todo' AND t.archived = 0 AND t.blocked_reason IS NULL AND NOT EXISTS (SELECT 1 ${OPEN_BLOCKERS})`;
const READY_ORDER = `(t.review_outcome IS 'changes_requested') DESC, ${PRIORITY_ORDER}, t.position, t.id`;

export class Store {
  db: Database;
  changes = new EventEmitter().setMaxListeners(0);
  private dataDir: string;
  private people: Person[];
  private now: () => Date;
  private pending: number[] = [];
  jira = new JiraSync(this);

  constructor(dataDir: string, people: Person[], now: () => Date = () => new Date()) {
    this.dataDir = path.resolve(dataDir);
    this.people = people;
    this.now = now;
    mkdirSync(path.join(this.dataDir, 'attachments'), { recursive: true });
    this.db = openDb(path.join(this.dataDir, 'tickets.db'));
  }

  close() { this.db.close(); }

  // --- plumbing ---

  stamp() { return this.now().toISOString(); }

  /** Runs fn in a write transaction, then tells listeners about the events it recorded. */
  write<T>(fn: () => T): T {
    if (this.db.inTransaction) return fn();
    this.pending = [];
    const result = this.db.transaction(fn).immediate();
    const ids = this.pending;
    this.pending = [];
    for (const id of ids) this.changes.emit('event', this.event(id));
    return result;
  }

  /** Groups several calls so that either all of them are saved or none. */
  atomically<T>(fn: () => T): T { return this.write(fn); }

  record(actor: string, type: string, data: object = {}, at: { project_id?: number | null; id?: number } = {}) {
    const r = this.db.prepare('INSERT INTO events (project_id, ticket_id, actor, type, data, created_at) VALUES (?,?,?,?,?,?)')
      .run(at.project_id ?? null, at.id ?? null, actor, type, JSON.stringify(data), this.stamp());
    this.pending.push(Number(r.lastInsertRowid));
  }

  private toEvent = (r: any): HistoryEvent => ({ ...r, data: JSON.parse(r.data) });

  private event(id: number) {
    return this.toEvent(this.db.prepare(
      'SELECT e.*, t.key AS ticket_key FROM events e LEFT JOIN tickets t ON t.id = e.ticket_id WHERE e.id = ?').get(id));
  }

  eventsAfter(id: number, limit = 1000): HistoryEvent[] {
    return this.db.prepare(`SELECT e.*, t.key AS ticket_key FROM events e LEFT JOIN tickets t ON t.id = e.ticket_id
      WHERE e.id > ? ORDER BY e.id LIMIT ?`).all(id, limit).map(this.toEvent);
  }

  lastEventId(): number { return (this.db.prepare('SELECT coalesce(max(id), 0) AS n FROM events').get() as any).n; }

  // --- projects ---

  toProject = (r: any): Project => {
    const { next_number, jira_map, ...p } = r;
    return { ...p, archived: !!p.archived };
  };

  projects(includeArchived = false): Project[] {
    return this.db.prepare(`SELECT * FROM projects ${includeArchived ? '' : 'WHERE archived = 0'} ORDER BY name COLLATE NOCASE`)
      .all().map(this.toProject);
  }

  project(ref: number | string): Project {
    const row = this.db.prepare(`SELECT * FROM projects WHERE ${typeof ref === 'number' ? 'id = ?' : 'key = ? COLLATE NOCASE'}`).get(ref);
    if (!row) throw new RuleError(404, `There is no project ${ref}. Use list_projects to see them.`);
    return this.toProject(row);
  }

  createProject(p: { key: string; name: string; description?: string; repo_path?: string | null; source?: 'empty' | 'jira'; jira_url?: string | null }): Project {
    const key = p.key.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{0,9}$/.test(key)) throw new RuleError(400, 'The key must be 1 to 10 letters or digits and start with a letter.');
    if (!p.name.trim()) throw new RuleError(400, 'Give the project a name.');
    return this.write(() => {
      if (this.db.prepare('SELECT 1 FROM projects WHERE key = ?').get(key)) throw new RuleError(409, `The key ${key} is already in use.`);
      const r = this.db.prepare('INSERT INTO projects (key, name, description, repo_path, source, jira_url, created_at) VALUES (?,?,?,?,?,?,?)')
        .run(key, p.name.trim(), p.description ?? '', p.repo_path || null, p.source ?? 'empty', p.jira_url || null, this.stamp());
      const id = Number(r.lastInsertRowid);
      this.record(HUMAN, 'project_created', { key }, { project_id: id });
      return this.project(id);
    });
  }

  updateProject(id: number, f: { name?: string; description?: string; repo_path?: string | null; jira_url?: string | null; archived?: boolean }): Project {
    return this.write(() => {
      const next = { ...this.project(id), ...f };
      if (!next.name.trim()) throw new RuleError(400, 'Give the project a name.');
      this.db.prepare('UPDATE projects SET name=?, description=?, repo_path=?, jira_url=?, archived=? WHERE id=?')
        .run(next.name.trim(), next.description, next.repo_path || null, next.jira_url || null, next.archived ? 1 : 0, id);
      this.record(HUMAN, 'project_updated', { fields: Object.keys(f) }, { project_id: id });
      return this.project(id);
    });
  }

  // --- agents ---

  private toAgent = (r: any): Agent => { const { pool, cursor, ...a } = r; return a; };

  agents(): Agent[] { return this.db.prepare('SELECT * FROM agents ORDER BY last_seen DESC').all().map(this.toAgent); }

  agent(id: string): Agent {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    if (!row) throw new RuleError(404, `No agent has the ID "${id}". Call register_agent first and use the agent_id it returns.`);
    return this.toAgent(row);
  }

  /** Agents whose name is taken: seen in the last 24 hours, or still holding work. */
  private namedAgents(except = ''): (Agent & { pool: string })[] {
    const cutoff = new Date(this.now().getTime() - NAME_REST_MS).toISOString();
    return this.db.prepare(`SELECT * FROM agents a WHERE a.id <> ? AND (a.last_seen > ? OR EXISTS
      (SELECT 1 FROM tickets t WHERE t.assignee = a.id AND t.status = 'in_progress' AND t.archived = 0))`).all(except, cutoff) as any;
  }

  private pickName(taken: Agent[]) {
    const names = new Set(taken.map(a => a.name));
    const lastPool = (this.db.prepare('SELECT pool FROM agents ORDER BY rowid DESC LIMIT 1').get() as any)?.pool;
    const lastUsed = new Map((this.db.prepare('SELECT full_name, max(last_seen) AS seen FROM agents GROUP BY full_name').all() as any[])
      .map(r => [r.full_name, r.seen as string]));
    for (let round = 1; ; round++) {
      const named = (p: Person) => round === 1 ? p.first : `${p.first} ${round}`;
      // Alternate groups; within one, prefer whoever has rested longest, at random among the unused.
      const free = this.people.filter(p => !names.has(named(p))).map(p => ({ p, seen: lastUsed.get(p.full) ?? '', r: Math.random() }))
        .sort((a, b) => Number(a.p.pool === lastPool) - Number(b.p.pool === lastPool) || a.seen.localeCompare(b.seen) || a.r - b.r);
      if (free[0]) return { person: free[0].p, name: named(free[0].p) };
    }
  }

  private pickColor(taken: Agent[], initials: string) {
    const uses = (c: string) => taken.filter(a => a.color === c).length + (taken.some(a => a.color === c && a.initials === initials) ? 1000 : 0);
    return [...COLORS].sort((a, b) => uses(a) - uses(b))[0]!;
  }

  registerAgent(a: { role?: string; model?: string; client?: string; parent_id?: string | null }): Agent {
    return this.write(() => {
      if (a.parent_id) this.agent(a.parent_id);
      const taken = this.namedAgents();
      const { person, name } = this.pickName(taken);
      const slug = person.first.normalize('NFD').toLowerCase().replace(/[^a-z0-9]/g, '') || 'agent';
      let id: string;
      do id = `${slug}-${randomBytes(2).toString('hex')}`; while (this.db.prepare('SELECT 1 FROM agents WHERE id = ?').get(id));
      const at = this.stamp();
      this.db.prepare(`INSERT INTO agents (id, name, full_name, initials, color, pool, role, model, client, parent_id, first_seen, last_seen, cursor)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, name, person.full, person.initials, this.pickColor(taken, person.initials), person.pool,
        a.role ?? '', a.model ?? '', a.client ?? '', a.parent_id ?? null, at, at, this.lastEventId());
      this.record(id, 'agent_registered', { name });
      return this.agent(id);
    });
  }

  /** Marks an agent as alive. If its name was reused while it was away, it gets a new one. */
  touch(id: string): Agent {
    return this.write(() => {
      const me = this.agent(id);
      const taken = this.namedAgents(id);
      if (taken.some(a => a.name === me.name)) {
        let n = 2;
        const base = me.full_name.split(/\s+/)[0]!;
        while (taken.some(a => a.name === `${base} ${n}`)) n++;
        this.db.prepare('UPDATE agents SET name = ? WHERE id = ?').run(`${base} ${n}`, id);
        this.record(id, 'agent_renamed', { from: me.name, to: `${base} ${n}` });
      }
      this.db.prepare('UPDATE agents SET last_seen = ? WHERE id = ?').run(this.stamp(), id);
      return this.agent(id);
    });
  }

  updateAgent(id: string, f: { role?: string; model?: string }) {
    return this.write(() => {
      const a = { ...this.agent(id), ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)) };
      this.db.prepare('UPDATE agents SET role = ?, model = ? WHERE id = ?').run(a.role, a.model, id);
      return this.agent(id);
    });
  }

  agentActivity(id: string, limit = 30): HistoryEvent[] {
    return this.db.prepare(`SELECT e.*, t.key AS ticket_key FROM events e LEFT JOIN tickets t ON t.id = e.ticket_id
      WHERE e.actor = ? ORDER BY e.id DESC LIMIT ?`).all(id, limit).map(this.toEvent);
  }

  /** Other people's changes to tickets this agent created, commented on or worked on, plus mentions of it. */
  updatesFor(id: string, since?: number) {
    return this.write(() => {
      const from = since ?? (this.db.prepare('SELECT cursor FROM agents WHERE id = ?').get(id) as any).cursor;
      const LIMIT = 50;
      const rows = this.db.prepare(`SELECT e.*, t.key AS ticket_key FROM events e JOIN tickets t ON t.id = e.ticket_id
        WHERE e.id > @from AND e.actor <> @id AND (
          t.assignee = @id OR t.reporter = @id
          OR EXISTS (SELECT 1 FROM events mine WHERE mine.ticket_id = t.id AND mine.actor = @id AND mine.type IN ('claimed','commented','submitted'))
          OR EXISTS (SELECT 1 FROM json_each(e.data, '$.mentions') m WHERE m.value = @id))
        ORDER BY e.id LIMIT @limit`).all({ from, id, limit: LIMIT + 1 }).map(this.toEvent);
      const more = rows.length > LIMIT;
      const updates = rows.slice(0, LIMIT);
      const cursor = more ? updates.at(-1)!.id : Math.max(from, this.lastEventId());
      this.db.prepare('UPDATE agents SET cursor = ? WHERE id = ?').run(cursor, id);
      return { updates, cursor, more };
    });
  }

  // --- reading tickets ---

  private toTicket = (r: any): Ticket => {
    const { jira_id, jira_fields, jira_raw, jira_baseline, jira_conflicts, jira_synced_at, jira_ticks, ...t } = r;
    for (const f of [...JSON_FIELDS, 'open_blockers']) t[f] = JSON.parse(t[f]);
    return { ...t, archived: !!t.archived, jira_conflict: !!jira_conflicts, jira_changes: t.status === 'jira' ? this.jira.items(t.id).length : null };
  };

  ticket(ref: number | string): Ticket {
    const row = this.db.prepare(`${SELECT_TICKET} WHERE ${typeof ref === 'number' ? 't.id = ?' : 't.key = ? COLLATE NOCASE'}`).get(ref);
    if (!row) throw new RuleError(404, `There is no ticket ${ref}.`);
    return this.toTicket(row);
  }

  tickets(f: TicketFilter = {}): { tickets: Ticket[]; total: number } {
    const where = [`t.archived = ${f.archived ? 1 : 0}`, 't.project_id IN (SELECT id FROM projects WHERE archived = 0)'];
    const args: any[] = [];
    const add = (sql: string, ...v: any[]) => { where.push(sql); args.push(...v); };
    if (f.project_id) add('t.project_id = ?', f.project_id);
    if (f.status?.length) add(`t.status IN (${f.status.map(() => '?').join(',')})`, ...f.status);
    if (f.type) add('t.type = ?', f.type);
    if (f.priority) add('t.priority = ?', f.priority);
    if (f.assignee) add('t.assignee = ?', f.assignee);
    if (f.label) add('EXISTS (SELECT 1 FROM json_each(t.labels) j WHERE j.value = ? COLLATE NOCASE)', f.label);
    if (f.ready) add(READY);
    for (const word of f.search?.trim().split(/\s+/).filter(Boolean) ?? []) {
      const like = `%${word.replace(/[\\%_]/g, '\\$&')}%`;
      add(`(t.key LIKE ? ESCAPE '\\' OR t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR t.labels LIKE ? ESCAPE '\\')`, like, like, like, like);
    }
    const sql = where.join(' AND ');
    const total = (this.db.prepare(`SELECT count(*) AS n FROM tickets t WHERE ${sql}`).get(...args) as any).n;
    const rows = this.db.prepare(`${SELECT_TICKET} WHERE ${sql} ORDER BY ${f.ready ? READY_ORDER : 't.position, t.id'} LIMIT ? OFFSET ?`)
      .all(...args, f.limit ?? -1, f.offset ?? 0);
    return { tickets: rows.map(this.toTicket), total };
  }

  detail(ref: number | string): TicketDetail {
    const t = this.ticket(ref);
    const links = this.db.prepare(`
      SELECT o.key, o.title, o.status, l.kind FROM links l JOIN tickets o ON o.id = l.to_id WHERE l.from_id = @id
      UNION ALL SELECT o.key, o.title, o.status, CASE l.kind WHEN 'blocks' THEN 'blocked_by' WHEN 'duplicates' THEN 'duplicated_by' ELSE l.kind END
      FROM links l JOIN tickets o ON o.id = l.from_id WHERE l.to_id = @id`).all({ id: t.id }) as TicketDetail['links'];
    return {
      ...t, links, jira: this.jira.info(t.id),
      children: this.db.prepare('SELECT key, title, status FROM tickets WHERE parent_id = ? AND archived = 0 ORDER BY id').all(t.id) as TicketRef[],
      comments: this.db.prepare('SELECT * FROM comments WHERE ticket_id = ? ORDER BY created_at, id').all(t.id) as Comment[],
      attachments: (this.db.prepare('SELECT * FROM attachments WHERE ticket_id = ? ORDER BY id').all(t.id) as Attachment[])
        .map(a => ({ ...a, stored_path: a.stored_path && path.join(this.dataDir, a.stored_path) })),
      history: this.db.prepare(`SELECT e.*, t.key AS ticket_key FROM events e JOIN tickets t ON t.id = e.ticket_id
        WHERE e.ticket_id = ? ORDER BY e.id DESC`).all(t.id).map(this.toEvent),
    };
  }

  // --- changing tickets ---

  set(t: Ticket, values: Record<string, unknown>): Ticket {
    const next = { ...values, updated_at: this.stamp() };
    const keys = Object.keys(next);
    this.db.prepare(`UPDATE tickets SET ${keys.map(k => `${k} = ?`).join(', ')}, version = version + 1 WHERE id = ?`)
      .run(...Object.entries(next).map(([k, v]) => JSON_FIELDS.has(k) ? JSON.stringify(v) : typeof v === 'boolean' ? Number(v) : v), t.id);
    return this.ticket(t.id);
  }

  /** Agents may change open work, but not a ticket another agent holds or one already handed over for review. */
  private assertEditable(t: Ticket, actor: string) {
    if (t.archived) throw new RuleError(409, `${t.key} is archived.`);
    if (actor === HUMAN || actor === JIRA) return;
    if (this.project(t.project_id).archived) throw new RuleError(409, `${t.key} belongs to an archived project.`);
    if (!['backlog', 'todo', 'in_progress'].includes(t.status))
      throw new RuleError(403, `${t.key} is in "${STATUS_LABEL[t.status]}", which belongs to the human reviewer. You can still comment on it.`);
    if (t.status === 'in_progress' && t.assignee !== actor)
      throw new RuleError(403, `${t.key} is held by ${this.who(t.assignee)}. Leave a comment instead.`);
  }

  private assertHolder(t: Ticket, actor: string) {
    if (t.archived || t.status !== 'in_progress' || t.assignee !== actor)
      throw new RuleError(403, `You do not hold ${t.key}: it is in "${STATUS_LABEL[t.status]}"${t.assignee ? ` with ${this.who(t.assignee)}` : ''}. Claim it first.`);
  }

  private who(id: string | null) {
    if (id === HUMAN) return 'the human reviewer';
    const a = id && this.db.prepare('SELECT name FROM agents WHERE id = ?').get(id) as any;
    return a ? `${a.name} (${id})` : 'nobody';
  }

  private assertVersion(t: Ticket, version?: number) {
    if (version !== undefined && version !== t.version)
      throw new RuleError(409, `${t.key} has changed since you read it (you have version ${version}, it is now ${t.version}). Read it again, then redo your edit.`);
  }

  private clean(f: TicketFields, t?: Ticket): Record<string, any> {
    const { parent, ...out } = f as TicketFields & Record<string, any>;
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    if (out.title !== undefined) {
      out.title = out.title.trim();
      if (!out.title || out.title.length > 255) throw new RuleError(400, 'The title must be 1 to 255 characters.');
    }
    for (const k of ['labels', 'components', 'commits']) if (out[k]) out[k] = [...new Set(out[k].map((s: string) => s.trim()).filter(Boolean))];
    if (out.acceptance_criteria) out.acceptance_criteria = out.acceptance_criteria.filter((c: Criterion) => c.text.trim());
    if (out.blocked_reason !== undefined) out.blocked_reason = out.blocked_reason?.trim() || null;
    if (out.assignee && out.assignee !== HUMAN) this.agent(out.assignee);
    if (parent !== undefined) out.parent_id = parent ? this.ticket(parent).id : null;
    if (t && out.parent_id) {
      if (this.ticket(out.parent_id).project_id !== t.project_id) throw new RuleError(400, 'A parent must be in the same project.');
      for (let p: number | null = out.parent_id; p; p = this.ticket(p).parent_id)
        if (p === t.id) throw new RuleError(400, 'A ticket cannot be its own parent or ancestor.');
    }
    return out;
  }

  createTicket(actor: string, projectId: number, f: TicketFields & { title: string }, status: Status = 'backlog'): Ticket {
    return this.write(() => {
      const project = this.project(projectId);
      if (project.archived) throw new RuleError(409, `${project.key} is archived.`);
      if (actor !== HUMAN) {
        status = 'backlog';
        for (const k of HUMAN_ONLY) if (f[k] !== undefined) throw new RuleError(403, `Only the human can set ${k}.`);
      }
      if (status !== 'backlog' && status !== 'todo') throw new RuleError(400, 'New tickets start in Backlog or To do.');
      const v = this.clean(f);
      if (v.parent_id && this.ticket(v.parent_id).project_id !== projectId) throw new RuleError(400, 'A parent must be in the same project.');
      const n = (this.db.prepare('UPDATE projects SET next_number = next_number + 1 WHERE id = ? RETURNING next_number - 1 AS n').get(projectId) as any).n;
      const at = this.stamp();
      const row: Record<string, any> = {
        type: 'task', ...v, project_id: projectId, status, reporter: actor, created_at: at, updated_at: at,
        key: `${project.key}-${project.source === 'jira' ? 'L' : ''}${n}`, position: this.columnIds(projectId, status).length,
      };
      const keys = Object.keys(row);
      const r = this.db.prepare(`INSERT INTO tickets (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
        .run(...keys.map(k => JSON_FIELDS.has(k) ? JSON.stringify(row[k]) : row[k]));
      const t = this.ticket(Number(r.lastInsertRowid));
      this.place(t, 'bottom');
      this.record(actor, 'created', { title: t.title, status }, t);
      return this.ticket(t.id);
    });
  }

  updateTicket(actor: string, ref: number | string, f: TicketFields, version?: number): Ticket {
    return this.write(() => {
      const t = this.ticket(ref);
      this.assertEditable(t, actor);
      this.assertVersion(t, version);
      if (actor !== HUMAN) for (const k of HUMAN_ONLY) if (f[k] !== undefined) throw new RuleError(403, `Only the human can set ${k}.`);
      const v = this.clean(f, t);
      if (v.assignee !== undefined && v.assignee !== t.assignee) {
        if (t.status === 'in_progress' && !v.assignee) throw new RuleError(400, 'Release the ticket to take it away from its agent.');
        if (t.status === 'backlog' && v.assignee && v.assignee !== HUMAN) throw new RuleError(400, 'Move the ticket to To do before reserving it for an agent.');
      }
      const changed = Object.keys(v).filter(k => JSON.stringify((t as any)[k]) !== JSON.stringify(v[k]));
      if (!changed.length) return t;
      const next = this.set(t, Object.fromEntries(changed.map(k => [k, v[k]])));
      for (const k of changed) {
        const [field, from, to] = k === 'parent_id' ? ['parent', t.parent_key, next.parent_key] : [k, (t as any)[k], (next as any)[k]];
        this.record(actor, 'field_changed', { field, from, to }, t);
      }
      return next;
    });
  }

  claim(agentId: string, target: { ticket?: string; project_id?: number }): Ticket {
    return this.write(() => {
      let t: Ticket;
      if (target.ticket) {
        t = this.ticket(target.ticket);
        if (t.status === 'in_progress' && t.assignee === agentId) return t;
        if (t.archived || this.project(t.project_id).archived) throw new RuleError(409, `${t.key} is archived.`);
        if (t.status === 'backlog') throw new RuleError(403, `${t.key} is in Backlog. The human has to move it to To do before anyone can start it.`);
        if (t.status === 'in_progress') throw new RuleError(409, `${t.key} is already held by ${this.who(t.assignee)}. Pick another ticket.`);
        if (t.status !== 'todo') throw new RuleError(409, `${t.key} is in "${STATUS_LABEL[t.status]}" and cannot be claimed.`);
        if (t.assignee && t.assignee !== agentId) throw new RuleError(409, `${t.key} is reserved for ${this.who(t.assignee)}. Pick another ticket.`);
        if (t.open_blockers.length) throw new RuleError(409, `${t.key} is waiting for ${t.open_blockers.join(', ')} to be approved by the human.`);
        if (t.blocked_reason) throw new RuleError(409, `${t.key} is blocked: ${t.blocked_reason}`);
      } else {
        const row = this.db.prepare(`${SELECT_TICKET} JOIN projects pr ON pr.id = t.project_id AND pr.archived = 0
          WHERE ${READY} AND (t.assignee IS NULL OR t.assignee = ?) ${target.project_id ? 'AND t.project_id = ?' : ''}
          ORDER BY (t.assignee IS NOT NULL) DESC, ${READY_ORDER} LIMIT 1`).get(...[agentId, target.project_id].filter(x => x !== undefined));
        if (!row) throw new RuleError(404, 'No ticket is ready to claim. Tickets may be waiting in Backlog or for review by the human.');
        t = this.toTicket(row);
      }
      const next = this.set(t, { status: 'in_progress', assignee: agentId, claimed_at: this.stamp() });
      this.place(next, 'bottom');
      this.record(agentId, 'claimed', {}, t);
      return this.ticket(t.id);
    });
  }

  release(actor: string, ref: number | string, note = ''): Ticket {
    return this.write(() => {
      const t = this.ticket(ref);
      if (actor !== HUMAN) this.assertHolder(t, actor);
      else if (t.status !== 'in_progress') throw new RuleError(409, `${t.key} is not in progress.`);
      if (actor !== HUMAN && !note.trim()) throw new RuleError(400, 'Leave a note saying where you got to, so the next agent can carry on.');
      if (note.trim()) this.addComment(actor, t.id, note);
      this.set(t, { status: 'todo', assignee: null });
      this.place(this.ticket(t.id), 'top');
      this.record(actor, 'released', { from: t.assignee }, t);
      return this.ticket(t.id);
    });
  }

  submit(agentId: string, ref: string, w: { work_summary: string; testing_notes: string; branch?: string; commits?: string[] }): Ticket {
    return this.write(() => {
      const t = this.ticket(ref);
      this.assertHolder(t, agentId);
      if (!w.work_summary.trim() || !w.testing_notes.trim()) throw new RuleError(400, 'Both work_summary and testing_notes are required.');
      if (t.blocked_reason) throw new RuleError(409, `${t.key} is marked as blocked (${t.blocked_reason}). Clear blocked_reason before submitting.`);
      this.updateTicket(agentId, t.id, w);
      this.set(t, { status: 'review', submitted_at: this.stamp(), review_outcome: 'waiting', review_rounds: t.review_rounds + 1 });
      this.place(this.ticket(t.id), 'bottom');
      this.record(agentId, 'submitted', { round: t.review_rounds + 1 }, t);
      return this.ticket(t.id);
    });
  }

  approve(ref: number | string): Ticket {
    const t = this.ticket(ref);
    if (t.status !== 'review') throw new RuleError(409, `${t.key} is not waiting for review.`);
    return this.move(t.id, this.project(t.project_id).source === 'jira' ? 'jira' : 'done');
  }

  sendBack(ref: number | string, comment: string): Ticket {
    return this.write(() => {
      const t = this.ticket(ref);
      if (t.status !== 'review') throw new RuleError(409, `${t.key} is not waiting for review.`);
      if (!comment.trim()) throw new RuleError(400, 'Say what needs to change.');
      this.addComment(HUMAN, t.id, comment, 'review');
      this.set(t, { status: 'todo', assignee: null, review_outcome: 'changes_requested' });
      this.place(this.ticket(t.id), 'top');
      this.record(HUMAN, 'sent_back', { from: t.assignee }, t);
      return this.ticket(t.id);
    });
  }

  /** The human's drag and drop. before is the ticket it should sit above; omit it for the end of the column. */
  move(ref: number | string, status: Status, before?: number | null, actor = HUMAN): Ticket {
    return this.write(() => {
      const t = this.ticket(ref);
      if (t.archived) throw new RuleError(409, `${t.key} is archived.`);
      if (status === 'jira' && this.project(t.project_id).source !== 'jira')
        throw new RuleError(400, 'Only projects that came from a JIRA export have that column.');
      if (t.status === 'review' && status === 'todo') throw new RuleError(400, 'Use Send back, with a comment saying what needs to change.');
      if (status !== t.status) {
        const at = this.stamp();
        const v: Record<string, unknown> = { status };
        if (status === 'backlog' || status === 'todo') Object.assign(v, { assignee: null, review_outcome: null });
        if (status === 'in_progress') Object.assign(v, { assignee: t.assignee ?? HUMAN, claimed_at: at, review_outcome: null });
        if (status === 'review') Object.assign(v, { review_outcome: 'waiting', submitted_at: at });
        if (status === 'jira' || status === 'done') Object.assign(v, { review_outcome: 'approved', approved_at: t.review_outcome === 'approved' ? t.approved_at : at });
        v.completed_at = status === 'done' ? at : null;
        this.set(t, v);
        this.record(actor, t.status === 'review' && (status === 'jira' || status === 'done') ? 'approved' : 'moved', { from: t.status, to: status }, t);
      }
      this.place(this.ticket(t.id), before ?? 'bottom');
      if (status === t.status) this.record(HUMAN, 'reordered', {}, t);
      return this.ticket(t.id);
    });
  }

  archive(ref: number | string, archived: boolean): Ticket {
    return this.write(() => {
      const t = this.ticket(ref);
      if (t.archived === archived) return t;
      this.set(t, { archived, ...(archived && t.status === 'in_progress' ? { status: 'todo', assignee: null } : {}) });
      this.record(HUMAN, archived ? 'archived' : 'restored', {}, t);
      return this.ticket(t.id);
    });
  }

  private columnIds(projectId: number, status: Status): number[] {
    return (this.db.prepare('SELECT id FROM tickets WHERE project_id = ? AND status = ? ORDER BY position, id').all(projectId, status) as any[]).map(r => r.id);
  }

  private place(t: Ticket, where: 'top' | 'bottom' | number) {
    const ids = this.columnIds(t.project_id, t.status).filter(id => id !== t.id);
    const at = where === 'top' ? 0 : where === 'bottom' ? ids.length : ids.indexOf(where);
    ids.splice(at < 0 ? ids.length : at, 0, t.id);
    const update = this.db.prepare('UPDATE tickets SET position = ? WHERE id = ? AND position <> ?');
    ids.forEach((id, i) => update.run(i, id, i));
  }

  // --- links, comments, attachments ---

  link(actor: string, from: string | number, kind: LinkKind, to: string | number, remove = false) {
    return this.write(() => {
      let [a, b] = [this.ticket(from), this.ticket(to)];
      if (a.id === b.id) throw new RuleError(400, 'A ticket cannot be linked to itself.');
      // Links show up on both tickets, but only the one being edited has to be open to the agent.
      this.assertEditable(a, actor);
      const label = kind;
      if (kind === 'blocked_by') { [a, b] = [b, a]; kind = 'blocks'; }
      if (kind === 'relates_to' && a.id > b.id) [a, b] = [b, a];
      if (remove) {
        const r = this.db.prepare('DELETE FROM links WHERE from_id = ? AND to_id = ? AND kind = ?').run(a.id, b.id, kind);
        if (!r.changes) throw new RuleError(404, 'There is no such link.');
      } else {
        if (kind === 'blocks' && this.db.prepare(`WITH RECURSIVE down(id) AS (SELECT ? UNION SELECT l.to_id FROM links l JOIN down ON l.from_id = down.id AND l.kind = 'blocks')
          SELECT 1 FROM down WHERE id = ?`).get(b.id, a.id)) throw new RuleError(409, `That would make ${a.key} and ${b.key} wait for each other.`);
        if (!this.db.prepare('INSERT OR IGNORE INTO links (from_id, to_id, kind) VALUES (?,?,?)').run(a.id, b.id, kind).changes) return;
      }
      const [edited, other] = [this.ticket(from), this.ticket(to)];
      this.record(actor, remove ? 'unlinked' : 'linked', { kind: label, ticket: other.key }, edited);
    });
  }

  addComment(author: string, ref: number | string, body: string, kind: 'comment' | 'review' = 'comment'): Comment {
    if (!body.trim()) throw new RuleError(400, 'The comment is empty.');
    return this.write(() => {
      const t = this.ticket(ref);
      const r = this.db.prepare('INSERT INTO comments (ticket_id, author, body, kind, created_at) VALUES (?,?,?,?,?)')
        .run(t.id, author, body.trim(), kind, this.stamp());
      const id = Number(r.lastInsertRowid);
      this.record(author, 'commented', { comment_id: id, kind, mentions: this.mentions(body, author) }, t);
      return this.comment(id);
    });
  }

  private mentions(body: string, author: string): string[] {
    const found: string[] = [];
    let rest = body;
    // Longest first, so "@Ada 2" is not read as "@Ada".
    for (const a of this.namedAgents().sort((x, y) => y.name.length - x.name.length)) {
      const re = new RegExp(`@(?:${a.id}|${a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?![\\p{L}\\p{N}-])`, 'giu');
      if (re.test(rest)) { rest = rest.replace(re, ''); if (a.id !== author) found.push(a.id); }
    }
    return found;
  }

  comment(id: number): Comment {
    const row = this.db.prepare('SELECT * FROM comments WHERE id = ?').get(id);
    if (!row) throw new RuleError(404, 'That comment does not exist.');
    return row as Comment;
  }

  editComment(actor: string, id: number, body: string): Comment {
    if (!body.trim()) throw new RuleError(400, 'The comment is empty.');
    return this.write(() => {
      const c = this.comment(id);
      if (c.author !== actor) throw new RuleError(403, 'You can only edit your own comments.');
      this.db.prepare('UPDATE comments SET body = ?, edited_at = ? WHERE id = ?').run(body.trim(), this.stamp(), id);
      this.record(actor, 'comment_edited', { comment_id: id, from: c.body, mentions: this.mentions(body, actor) }, this.ticket(c.ticket_id));
      return this.comment(id);
    });
  }

  attach(actor: string, ref: number | string, file: { filename: string; mime?: string; data?: Uint8Array; path?: string; comment_id?: number }): Attachment {
    const t = this.ticket(ref);
    if (file.path !== undefined) {
      if (!path.isAbsolute(file.path)) throw new RuleError(400, 'Give the full path to the file.');
      const s = statSync(file.path, { throwIfNoEntry: false });
      if (!s?.isFile()) throw new RuleError(404, `There is no file at ${file.path}.`);
      if (s.size > MAX_ATTACHMENT_BYTES) throw new RuleError(400, 'Attachments can be at most 50 MB.');
    } else if (file.data!.byteLength > MAX_ATTACHMENT_BYTES) throw new RuleError(400, 'Attachments can be at most 50 MB.');
    if (file.comment_id && this.comment(file.comment_id).ticket_id !== t.id) throw new RuleError(400, 'That comment is on another ticket.');

    const filename = path.basename(file.filename.replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) || 'file';
    const dir = path.join('attachments', randomUUID());
    const stored = path.join(dir, filename.replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^\.+/, '_') || 'file');
    mkdirSync(path.join(this.dataDir, dir));
    const full = path.join(this.dataDir, stored);
    try {
      if (file.path !== undefined) copyFileSync(file.path, full); else writeFileSync(full, file.data!);
      const data = readFileSync(full);
      return this.write(() => {
        // A file dropped on a ticket stands in for the JIRA attachment of the same name.
        const inJira = this.db.prepare('SELECT id FROM attachments WHERE ticket_id = ? AND filename = ? AND stored_path IS NULL').get(t.id, filename) as any;
        if (inJira) {
          this.db.prepare('UPDATE attachments SET size = ?, sha256 = ?, stored_path = ? WHERE id = ?')
            .run(data.byteLength, createHash('sha256').update(data).digest('hex'), stored, inJira.id);
          this.record(actor, 'attached', { attachment_id: inJira.id, filename }, t);
          return this.attachment(inJira.id);
        }
        const r = this.db.prepare(`INSERT INTO attachments (ticket_id, comment_id, filename, mime, size, sha256, uploaded_by, created_at, stored_path)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(t.id, file.comment_id ?? null, filename, file.mime || mimeOf(filename), data.byteLength,
          createHash('sha256').update(data).digest('hex'), actor, this.stamp(), stored);
        const id = Number(r.lastInsertRowid);
        this.record(actor, 'attached', { attachment_id: id, filename }, t);
        return this.attachment(id);
      });
    } catch (e) {
      rmSync(path.join(this.dataDir, dir), { recursive: true, force: true });
      throw e;
    }
  }

  attachment(id: number): Attachment {
    const row = this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(id) as Attachment | undefined;
    if (!row) throw new RuleError(404, 'That attachment does not exist.');
    return { ...row, stored_path: row.stored_path && path.join(this.dataDir, row.stored_path) };
  }

  deleteAttachment(id: number) {
    const a = this.attachment(id);
    this.write(() => {
      this.db.prepare('DELETE FROM attachments WHERE id = ?').run(id);
      this.record(HUMAN, 'attachment_deleted', { filename: a.filename }, this.ticket(a.ticket_id));
    });
    if (a.stored_path) rmSync(path.dirname(a.stored_path), { recursive: true, force: true });
  }
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', json: 'application/json', html: 'text/html', zip: 'application/zip',
  txt: 'text/plain', log: 'text/plain', md: 'text/plain', csv: 'text/plain', diff: 'text/plain', patch: 'text/plain',
};
export const mimeOf = (name: string) => MIME[name.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream';
