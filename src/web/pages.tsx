import { useState } from 'react';
import type { Agent, HistoryEvent, Project } from '../core/types.ts';
import { JiraImport } from './jira.tsx';
import { Ago, api, describe, isQuiet, useApp, useData, Who, TypeIcon } from './lib.tsx';

export function ReviewQueue() {
  const { state, open } = useApp();
  return <main className="page"><h1>Waiting for your review</h1>
    {!state.review.length && <p>Nothing is waiting. Tickets appear here when an agent submits them.</p>}
    <ul className="rows">{state.review.map(t => <li key={t.id}>
      <button className="link" onClick={() => open(t.key)}>{t.title}</button>
      <p className="small"><TypeIcon type={t.type} /> {t.key} in {state.projects.find(p => p.id === t.project_id)?.name}{t.review_rounds > 1 && `, round ${t.review_rounds}`}</p>
      <p className="by">{t.assignee && <Who id={t.assignee} />}<span className="small">submitted {t.submitted_at && <Ago at={t.submitted_at} />}</span></p></li>)}</ul></main>;
}

export function Agents() {
  const { state } = useApp();
  const recent = (a: Agent) => Date.now() - Date.parse(a.last_seen) < 24 * 3600_000 || state.held.some(t => t.assignee === a.id);
  const older = state.agents.filter(a => !recent(a));
  return <main className="page"><h1>Agents</h1>
    {!state.agents.length && <><p>No agent has joined yet. Connect Claude Code with this command, then start a new session:</p>
      <pre>claude mcp add --transport http --scope user tickets {location.origin}/mcp</pre></>}
    <ul className="rows">{state.agents.filter(recent).map(a => <AgentRow key={a.id} a={a} />)}</ul>
    {older.length > 0 && <details><summary>{older.length} not seen for a day or more</summary><ul className="rows">{older.map(a => <AgentRow key={a.id} a={a} />)}</ul></details>}</main>;
}

function AgentRow({ a }: { a: Agent }) {
  const { state, agents, open, act, tick } = useApp();
  const [more, setMore] = useState(false);
  const activity = useData<HistoryEvent[]>(more ? `/agents/${a.id}/activity` : null, tick);
  const held = state.held.filter(t => t.assignee === a.id);
  return <li>
    <p className="by"><Who id={a.id} /><span className="small">{a.role}{a.model && `, ${a.model}`}{a.parent_id && `, started by ${agents.get(a.parent_id)?.name}`}. {isQuiet(a) ? 'Quiet, last seen' : 'Last seen'} <Ago at={a.last_seen} />.</span></p>
    {held.map(t => <p key={t.id} className="by"><button className="link" onClick={() => open(t.key)}>{t.key} {t.title}</button><button onClick={() => act(() => api('POST', `/tickets/${t.key}/release`))}>Release</button></p>)}
    {!held.length && <p className="small">Holds no tickets.</p>}
    <button className="plain" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Hide activity' : 'Show activity'}</button>
    {more && <ul className="history">{activity?.data?.map(e => <li key={e.id}>{e.ticket_key && <button className="link" onClick={() => open(e.ticket_key)}>{e.ticket_key}</button>} {describe(e, agents)} <Ago at={e.created_at} /></li>)}</ul>}
  </li>;
}

export function Projects({ go }: { go: (hash: string) => void }) {
  const { state, act } = useApp();
  const [editing, setEditing] = useState<number | null>(null);
  const [error, setError] = useState('');
  const row = (p: Project) => <li key={p.id}>
    {editing === p.id ? <form onSubmit={async e => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
      if (await act(() => api('PATCH', `/projects/${p.id}`, { ...d, repo_path: d.repo_path || null }))) setEditing(null);
    }}><ProjectFields p={p} /><button className="primary">Save</button> <button type="button" onClick={() => setEditing(null)}>Cancel</button></form>
      : <><p className="by">{p.archived ? <strong>{p.name}</strong> : <button className="link" onClick={() => go(`board/${p.key}`)}>{p.name}</button>}<span className="small">{p.key}{p.source === 'jira' && ', from JIRA'}{p.repo_path && `, ${p.repo_path}`}</span></p>
        {p.description && <p>{p.description}</p>}
        <button onClick={() => setEditing(p.id)}>Edit</button> <button onClick={() => act(() => api('PATCH', `/projects/${p.id}`, { archived: !p.archived }))}>{p.archived ? 'Restore' : 'Archive'}</button></>}
  </li>;
  const archived = state.projects.filter(p => p.archived);
  return <main className="page"><h1>Projects</h1>
    <ul className="rows">{state.projects.filter(p => !p.archived).map(row)}</ul>
    {archived.length > 0 && <details><summary>{archived.length} archived</summary><ul className="rows">{archived.map(row)}</ul></details>}
    <h2>Import from JIRA</h2>
    <JiraImport go={go} />
    <h2>New empty project</h2>
    <form onSubmit={async e => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
      try { const p = await api<Project>('POST', '/projects', { ...d, repo_path: d.repo_path || null }); go(`board/${p.key}`); } catch (x: any) { setError(x.message); }
    }}><label>Key<input name="key" required maxLength={10} pattern="[A-Za-z][A-Za-z0-9_]*" title="Letters and digits, starting with a letter" placeholder="APP, used in ticket numbers such as APP-12" /></label>
      <ProjectFields />{error && <p className="error">{error}</p>}<button className="primary">Create project</button></form></main>;
}

const ProjectFields = ({ p }: { p?: Project }) => <>
  <label>Name<input name="name" required defaultValue={p?.name} /></label>
  <label>Repository folder<input name="repo_path" defaultValue={p?.repo_path ?? ''} placeholder="Optional full path. Helps agents find the right project" /></label>
  <label>Description<textarea name="description" rows={2} defaultValue={p?.description} placeholder="Optional. Agents can read this" /></label></>;
