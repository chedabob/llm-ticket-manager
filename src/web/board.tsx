import { useMemo, useState, type DragEvent } from 'react';
import { HUMAN, PRIORITIES, STATUSES, STATUS_LABEL, TYPES, type Project, type Status, type Ticket } from '../core/types.ts';
import { api, Avatar, Dialog, inkOn, isQuiet, useApp, useData, Who, TypeIcon } from './lib.tsx';

const NONE = { search: '', type: '', priority: '', label: '', agent: '', blocked: false };

export function Board({ project, onSendBack }: { project: Project; onSendBack: (key: string) => void }) {
  const { tick, agents, act } = useApp();
  const [archived, setArchived] = useState(false);
  const got = useData<Ticket[]>(`/projects/${project.id}/tickets${archived ? '?archived=1' : ''}`, tick);
  const [f, setF] = useState(NONE);
  const [adding, setAdding] = useState(false);
  const [drag, setDrag] = useState<Ticket | null>(null);
  const [drop, setDrop] = useState<{ status: Status; before: number | null } | null>(null);
  const all = got?.data ?? [];
  const labels = useMemo(() => [...new Set(all.flatMap(t => t.labels))].sort(), [all]);
  const people = [...new Set(all.flatMap(t => t.assignee ?? []))].filter(id => id === HUMAN || agents.has(id));
  const words = f.search.toLowerCase().split(/\s+/).filter(Boolean);
  const visible = all.filter(t => (!f.type || t.type === f.type) && (!f.priority || t.priority === f.priority) && (!f.label || t.labels.includes(f.label))
    && (!f.agent || t.assignee === f.agent) && (!f.blocked || t.blocked_reason || t.open_blockers.length)
    && words.every(w => `${t.key} ${t.title} ${t.description} ${t.labels.join(' ')}`.toLowerCase().includes(w)));
  const filtering = JSON.stringify(f) !== JSON.stringify(NONE);
  const columns = STATUSES.filter(s => s !== 'jira' || project.source === 'jira');

  const over = (e: DragEvent, status: Status) => {
    if (!drag) return;
    e.preventDefault();
    const cards = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-id]')].filter(c => Number(c.dataset.id) !== drag.id);
    const next = cards.find(c => { const r = c.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
    const before = next ? Number(next.dataset.id) : null;
    if (drop?.status !== status || drop.before !== before) setDrop({ status, before });
  };
  const finish = () => {
    const [t, to] = [drag, drop];
    setDrag(null); setDrop(null);
    if (!t || !to) return;
    if (t.status === 'review' && to.status === 'todo') onSendBack(t.key);
    else act(() => api('POST', `/tickets/${t.key}/move`, to));
  };

  const pick = (k: 'type' | 'priority' | 'label', options: readonly string[]) =>
    <select aria-label={`Filter by ${k}`} value={f[k]} onChange={e => setF({ ...f, [k]: e.target.value })}>
      <option value="">Any {k}</option>{options.map(o => <option key={o}>{o}</option>)}
    </select>;

  return <>
    <div className="bar">
      <h1>{project.name}</h1>
      <input type="search" placeholder="Search tickets" aria-label="Search tickets" value={f.search} onChange={e => setF({ ...f, search: e.target.value })} />
      {pick('type', TYPES)}{pick('priority', PRIORITIES)}{labels.length > 0 && pick('label', labels)}
      <label className="check"><input type="checkbox" checked={f.blocked} onChange={e => setF({ ...f, blocked: e.target.checked })} />Blocked</label>
      <label className="check"><input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} />Archived</label>
      <span className="faces">{people.map(id => <button key={id} className="face" aria-pressed={f.agent === id}
        aria-label={`Only show tickets held by ${agents.get(id)?.name ?? 'you'}`} onClick={() => setF({ ...f, agent: f.agent === id ? '' : id })}><Avatar id={id} /></button>)}</span>
      {filtering && <button className="plain" onClick={() => setF(NONE)}>Clear filters</button>}
      <button className="primary" onClick={() => setAdding(true)}>New ticket</button>
    </div>
    {got?.error && <p className="error">{got.error}</p>}
    <div className="board">
      {columns.map(status => {
        const cards = visible.filter(t => t.status === status);
        return <section key={status} aria-label={STATUS_LABEL[status]} className={`column${status === 'review' || status === 'jira' ? ` mine${cards.length ? ' lit' : ''}` : ''}${drop?.status === status ? ' over' : ''}`}
          onDragOver={e => over(e, status)} onDrop={e => { e.preventDefault(); finish(); }}>
          <h2>{STATUS_LABEL[status]} <span>{cards.length}</span></h2>
          {cards.map(t => <Card key={t.id} t={t} target={drop?.status === status && drop.before === t.id} dragging={drag?.id === t.id}
            onDrag={archived ? undefined : on => { if (on) setDrag(t); else { setDrag(null); setDrop(null); } }} />)}
          {got && !cards.length && <p className="none">{filtering ? 'No matches' : 'Nothing here'}</p>}
        </section>;
      })}
    </div>
    {adding && <NewTicket project={project} onClose={() => setAdding(false)} />}
  </>;
}

function Card({ t, target, dragging, onDrag }: { t: Ticket; target: boolean; dragging: boolean; onDrag?: (on: boolean) => void }) {
  const { open, agents } = useApp();
  const done = t.acceptance_criteria.filter(c => c.done).length;
  const holder = t.status === 'in_progress' && t.assignee ? agents.get(t.assignee) : undefined;
  return <article data-id={t.id} className={`card ${t.type}${target ? ' target' : ''}${dragging ? ' dragging' : ''}`} draggable={!!onDrag}
    onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', t.key); onDrag?.(true); }} onDragEnd={() => onDrag?.(false)}
    onClick={() => open(t.key)}>
    <button className="title" onClick={e => { e.stopPropagation(); open(t.key); }}>{t.title}</button>
    <p className="meta"><TypeIcon type={t.type} /><span>{t.key}</span>{t.priority !== 'medium' && <span className={`priority ${t.priority}`}>{{ highest: '⇈', high: '↑', low: '↓', lowest: '⇊' }[t.priority]} {t.priority}</span>}</p>
    {t.blocked_reason && <p className="stop">Blocked: {t.blocked_reason}</p>}
    {t.open_blockers.length > 0 && <p className="stop">Waiting for {t.open_blockers.join(', ')}</p>}
    {t.status === 'todo' && t.review_outcome === 'changes_requested' && <p className="stop">Changes requested</p>}
    {t.jira_conflict && <p className="stop">Also changed in JIRA</p>}
    {t.status === 'jira' && <p className="stop">{t.jira_key ? `${t.jira_changes} to copy` : 'Create in JIRA'}</p>}
    {t.labels.length > 0 && <p className="labels">{t.labels.map(l => <span key={l}>{l}</span>)}</p>}
    {(t.assignee || t.comment_count + t.attachment_count + t.acceptance_criteria.length > 0) && <footer className={holder ? `held${isQuiet(holder) ? ' away' : ''}` : t.status === 'in_progress' ? 'held' : ''} style={holder && { background: holder.color, color: inkOn(holder.color) }}>
      {t.assignee ? <Who id={t.assignee} /> : <span />}
      <span className="counts">
        {t.acceptance_criteria.length > 0 && <span title="Acceptance criteria met">{done}/{t.acceptance_criteria.length} met</span>}
        {t.comment_count > 0 && <span>{t.comment_count} comment{t.comment_count > 1 && 's'}</span>}
        {t.attachment_count > 0 && <span>{t.attachment_count} file{t.attachment_count > 1 && 's'}</span>}
      </span>
    </footer>}
  </article>;
}

function NewTicket({ project, onClose }: { project: Project; onClose: () => void }) {
  const { open } = useApp();
  const [error, setError] = useState('');
  return <Dialog title={`New ticket in ${project.name}`} onClose={onClose}>
    <form onSubmit={async e => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
      try {
        const t = await api<Ticket>('POST', `/projects/${project.id}/tickets`, { ...d, labels: d.labels!.split(',') });
        onClose(); open(t.key);
      } catch (x: any) { setError(x.message); }
    }}>
      <label>Title<input name="title" required maxLength={255} autoFocus /></label>
      <div className="row">
        <label>Type<select name="type">{TYPES.map(t => <option key={t}>{t}</option>)}</select></label>
        <label>Priority<select name="priority" defaultValue="medium">{PRIORITIES.map(t => <option key={t}>{t}</option>)}</select></label>
        <label>Column<select name="status"><option value="todo">To do</option><option value="backlog">Backlog</option></select></label>
      </div>
      <label>Description<textarea name="description" rows={7} placeholder="Markdown works here" /></label>
      <label>Labels<input name="labels" placeholder="Separate with commas" /></label>
      {error && <p className="error">{error}</p>}
      <button className="primary">Create ticket</button>
    </form>
  </Dialog>;
}
