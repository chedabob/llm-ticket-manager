import { useState } from 'react';
import { TYPES, type ImportPreview, type ImportResult, type SyncItem, type TicketDetail } from '../core/types.ts';
import { Ago, api, fieldName, useApp } from './lib.tsx';

/** Browsers only offer the clipboard on https and localhost, so fall back to the older way elsewhere. */
async function copyText(text: string) {
  if (navigator.clipboard) return navigator.clipboard.writeText(text);
  const box = Object.assign(document.createElement('textarea'), { value: text });
  document.body.append(box);
  box.select();
  const ok = document.execCommand('copy');
  box.remove();
  if (!ok) throw new Error('not copied');
}

type Post = (action: string, body?: object) => Promise<boolean>;

export function JiraConflicts({ t, post }: { t: TicketDetail; post: Post }) {
  if (!t.jira!.conflicts.length) return null;
  return <section className="jira"><h2>Changed both here and in JIRA</h2>
    <ul className="sync">{t.jira!.conflicts.map(c => <li key={c.field}><strong>{fieldName(c.field)}</strong>
      <span className="to">Here: {c.mine || 'empty'}</span><span className="to">JIRA: {c.jira || 'empty'}</span>
      <button onClick={() => post('jira/resolve', { field: c.field, use: 'mine' })}>Keep mine</button> <button onClick={() => post('jira/resolve', { field: c.field, use: 'jira' })}>Use JIRA’s</button></li>)}</ul></section>;
}

export function JiraSyncPanel({ t, post }: { t: TicketDetail; post: Post }) {
  const { items } = t.jira!, due = t.status === 'jira';
  const [key, setKey] = useState('');
  const left = items.filter(i => !i.ticked).length;
  return <section className={`jira${due ? ' due' : ''}`} aria-label="JIRA update">
    <h2>{!t.jira_key ? 'Create this ticket in JIRA' : due ? 'Copy these changes to JIRA' : 'Different from JIRA'}</h2>
    {!t.jira_key && <form className="inline" onSubmit={e => { e.preventDefault(); post('jira/key', { key }); }}>
      <input aria-label="JIRA key" placeholder="Its new key, such as WEB-142" value={key} onChange={e => setKey(e.target.value)} /><button disabled={!key.trim()}>Save key</button></form>}
    {t.jira_url && <p><a href={t.jira_url} target="_blank" rel="noreferrer">Open {t.jira_key} in JIRA</a></p>}
    {!items.length && <p>Nothing differs from JIRA.</p>}
    {due ? <ul className="sync">{items.map(i => <Item key={i.id} i={i} post={post} />)}</ul>
      : <details><summary>{items.length} difference{items.length > 1 && 's'}, to copy after approval</summary><ul className="sync">{items.map(i => <Item key={i.id} i={i} />)}</ul></details>}
    {due && <button className="primary" disabled={!t.jira_key} onClick={() => {
      if (!left || confirm(`${left} item${left > 1 ? 's are' : ' is'} not ticked. Mark JIRA as updated anyway? They will no longer be listed.`)) post('jira/updated');
    }}>Mark as updated and move to Done</button>}
  </section>;
}

function Item({ i, post }: { i: SyncItem; post?: Post }) {
  const { agents } = useApp();
  const [copied, setCopied] = useState('');
  const label = <>{i.label}{i.by && agents.has(i.by) && ` by ${agents.get(i.by)!.name}`}</>;
  const copy = () => copyText(i.to).then(() => setCopied('Copied'), () => setCopied('Select the text to copy it'));
  return <li className={i.ticked ? 'done' : ''}><div className="head">
    {post ? <label className="check"><input type="checkbox" checked={i.ticked} onChange={e => post('jira/tick', { item: i.id, on: e.target.checked })} />{label}</label> : <strong>{label}</strong>}
    {i.attachment_id ? <a href={`/api/attachments/${i.attachment_id}`} target="_blank" rel="noreferrer">Open file</a> : i.copy && i.to && <button onClick={copy} onBlur={() => setCopied('')}>{copied || 'Copy'}</button>}</div>
    {i.from && <del>{i.from}</del>}<span className="to">{i.to || (i.from && 'Now empty')}</span></li>;
}

export function JiraFacts({ t }: { t: TicketDetail }) {
  const f = t.jira!.fields!;
  const facts: [string, string][] = [['Type', f.type], ['Status', f.status], ['Priority', f.priority], ['Resolution', f.resolution], ['Assignee', f.assignee], ['Reporter', f.reporter],
    ['Sprint', f.sprints.join(', ')], ['Fix versions', f.fix_versions.join(', ')], ['Affected versions', f.affected_versions.join(', ')]];
  const raw = Object.entries(t.jira!.raw), empty = raw.filter(([, v]) => !v.length).map(([k]) => k);
  return <><h2>In JIRA</h2>
    <table className="raw"><tbody>{facts.filter(([, v]) => v).map(([k, v]) => <tr key={k}><th>{k}</th><td>{v}</td></tr>)}</tbody></table>
    {t.jira!.synced_at && <p className="small">You last marked JIRA as updated <Ago at={t.jira!.synced_at} />.</p>}
    <details><summary>All {raw.length} original columns</summary>
      <table className="raw"><tbody>{raw.filter(([, v]) => v.length).map(([k, v]) => <tr key={k}><th>{k}</th><td>{v.join('\n')}</td></tr>)}</tbody></table>
      {empty.length > 0 && <p className="small">Empty: {empty.join(', ')}.</p>}</details></>;
}

const COLUMNS = [['backlog', 'Backlog'], ['todo', 'To do'], ['done', 'Done']] as const;
const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

export function JiraImport({ go }: { go: (hash: string) => void }) {
  const [files, setFiles] = useState<File[]>([]);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async <T,>(url: string, list: File[], map?: object) => {
    const form = new FormData();
    for (const f of list) form.append('file', f);
    if (map) form.set('map', JSON.stringify(map));
    setBusy(true); setError('');
    try { return await api<T>('POST', url, form); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  const choose = async (list: File[]) => {
    setFiles(list); setPreview(null); setResult(null);
    if (list.length) setPreview(await send<ImportPreview>('/import/preview', list) ?? null);
  };
  const pick = (kind: 'types' | 'statuses', name: string, to: string) => setPreview(p => p && { ...p, [kind]: p[kind].map(x => x.name === name ? { ...x, to } : x) } as ImportPreview);
  const run = async () => {
    const map = { types: Object.fromEntries(preview!.types.map(t => [t.name, t.to])), statuses: Object.fromEntries(preview!.statuses.map(s => [s.name, s.to])) };
    const r = await send<ImportResult>('/import', files, map);
    if (r) { setResult(r); setPreview(null); setFiles([]); }
  };
  const problems = (list: string[]) => list.length > 0 && <details><summary>{plural(list.length, 'note')} about this file</summary><ul className="problems">{list.map((p, i) => <li key={i}>{p}</li>)}</ul></details>;
  const counts = (r: ImportResult) => `${plural(r.created, 'new ticket')}, ${r.updated} changed, ${r.unchanged} unchanged, ${plural(r.comments, 'new comment')}, ${plural(r.attachments, 'new attachment link')}`;

  return <>
    <label className="upload">A CSV export with all fields. Choose several files at once if JIRA split it.
      <input type="file" accept=".csv,text/csv" multiple disabled={busy} onChange={e => { choose([...e.target.files!]); e.target.value = ''; }} /></label>
    {busy && <p role="status">Reading {files.map(f => f.name).join(', ')}…</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {preview && <form className="import jira" onSubmit={e => { e.preventDefault(); run(); }}>
      <h2>Preview of {preview.projects.join(', ')}</h2>
      <p>{counts(preview)}.{preview.conflicts > 0 && ` ${plural(preview.conflicts, 'field')} changed on both sides; you choose which to keep on each ticket.`} Nothing is saved yet.</p>
      <h3>Where tickets go</h3>
      <div className="map">{preview.statuses.map(s => <label key={s.name}>{s.name} ({s.count})<select value={s.to} onChange={e => pick('statuses', s.name, e.target.value)}>{COLUMNS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>)}</div>
      <p className="small">Agents can start on anything in To do straight away. Choose Backlog to release tickets yourself.</p>
      <h3>Which type they become</h3>
      <div className="map">{preview.types.map(s => <label key={s.name}>{s.name} ({s.count})<select value={s.to} onChange={e => pick('types', s.name, e.target.value)}>{TYPES.map(v => <option key={v}>{v}</option>)}</select></label>)}</div>
      {problems(preview.problems)}
      <div><button className="primary" disabled={busy}>Import</button> <button type="button" onClick={() => setPreview(null)}>Cancel</button></div></form>}
    {result && <div className="jira import" role="status"><p>Imported: {counts(result)}.</p>{problems(result.problems)}
      {result.projects.map(k => <button key={k} className="primary" onClick={() => go(`board/${k}`)}>Open {k}</button>)}</div>}
  </>;
}
