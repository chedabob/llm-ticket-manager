import { useEffect, useRef, useState, type ReactNode } from 'react';
import { HUMAN, LINK_KINDS, PRIORITIES, STATUSES, STATUS_LABEL, TYPES, type Attachment, type Comment, type Status, type TicketDetail } from '../core/types.ts';
import { JiraConflicts, JiraFacts, JiraSyncPanel } from './jira.tsx';
import { Ago, api, Avatar, describe, fieldName, isQuiet, Markdown, useAction, useApp, useData, Who, TypeIcon } from './lib.tsx';

export function TicketPanel({ ticketKey, sendBack, onClose }: { ticketKey: string; sendBack: boolean; onClose: () => void }) {
  const { tick, state, agents, open } = useApp();
  const [saved, setSaved] = useState(0);
  const got = useData<TicketDetail>(`/tickets/${encodeURIComponent(ticketKey)}`, tick * 1000 + saved);
  const { error, act: run, clear } = useAction();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); clear(); }, [ticketKey]);
  const t = got?.data;
  const act = async (fn: () => Promise<unknown>) => { const ok = await run(fn); setSaved(n => n + 1); return ok; };
  if (!t) return <aside className="panel" ref={panel} tabIndex={-1}><header><span>{ticketKey}</span><button className="plain" onClick={onClose}>Close</button></header><p>{got?.error ?? 'Loading…'}</p></aside>;

  const url = `/tickets/${t.key}`;
  const project = state.projects.find(p => p.id === t.project_id);
  const save = (fields: object, version = t.version) => act(() => api('PATCH', url, { ...fields, version }));
  const post = (action: string, body: object = {}) => act(() => api('POST', `${url}/${action}`, body));
  const upload = async (files: Iterable<File>) => {
    for (const file of files) { const form = new FormData(); form.set('file', file); if (!await act(() => api('POST', `${url}/attachments`, form))) break; }
  };
  const list = (s: string) => s.split(',');
  const agentHolder = t.assignee && t.assignee !== HUMAN ? agents.get(t.assignee) : undefined;

  return <aside className={`panel ${t.type}`} ref={panel} tabIndex={-1} aria-label={`Ticket ${t.key}`}
    onKeyDown={e => { if (e.key === 'Escape' && !(e.target as HTMLElement).closest('input,textarea,select')) onClose(); }}
    onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
    onDrop={e => { if (e.dataTransfer.files.length) { e.preventDefault(); upload([...e.dataTransfer.files]); } }}>
    <header>
      <span><TypeIcon type={t.type} /> {t.jira_url ? <a href={t.jira_url} target="_blank" rel="noreferrer" title="Open in JIRA">{t.jira_key}</a> : t.key}{t.jira_key && t.jira_key !== t.key && ` (${t.key} here)`}{t.parent_key && <> in <button className="link" onClick={() => open(t.parent_key)}>{t.parent_key}</button></>}</span>
      <button className="plain" onClick={onClose}>Close</button>
    </header>
    {error && <p className="error" role="alert">{error}</p>}
    <Edit key={`title${t.key}`} name="Title" value={t.title} version={t.version} onSave={(title, v) => save({ title }, v)}><h1>{t.title}</h1></Edit>

    {t.status === 'review' && <Review key={`review${t.key}`} t={t} sendBack={sendBack} approve={() => post('approve')} back={comment => post('send-back', { comment })} jira={project?.source === 'jira'} />}
    {t.jira && <JiraConflicts t={t} post={post} />}
    {t.jira && (t.status === 'jira' || (t.status !== 'review' && t.jira.items.length > 0 && !!t.jira.fields)) && <JiraSyncPanel key={`jira${t.key}`} t={t} post={post} />}
    {t.open_blockers.length > 0 && <p className="stop">Waiting for {t.open_blockers.join(', ')} to be approved.</p>}
    {agentHolder && t.status === 'in_progress' && <p className="holder"><Who id={agentHolder.id} /><span>{isQuiet(agentHolder) ? 'has been quiet, last seen' : 'is on this, last seen'} <Ago at={agentHolder.last_seen} /></span>
      <button onClick={() => post('release')}>Release ticket</button></p>}

    <Edit key={`desc${t.key}`} name="Description" value={t.description} version={t.version} multiline onSave={(description, v) => save({ description }, v)}>{t.description && <Markdown text={t.description} />}</Edit>

    <div className="fields">
      <label>Column<select value={t.status} disabled={t.archived} onChange={e => {
        const status = e.target.value as Status;
        if (t.status === 'review' && status === 'todo') panel.current?.querySelector<HTMLElement>('#send-back')?.focus(); else post('move', { status });
      }}>{STATUSES.filter(s => s !== 'jira' || project?.source === 'jira').map(s => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}</select></label>
      <label>Type<select value={t.type} onChange={e => save({ type: e.target.value })}>{TYPES.map(x => <option key={x}>{x}</option>)}</select></label>
      <label>Priority<select value={t.priority} onChange={e => save({ priority: e.target.value })}>{PRIORITIES.map(x => <option key={x}>{x}</option>)}</select></label>
      <label>Assignee<select value={t.assignee ?? ''} onChange={e => save({ assignee: e.target.value || null })}>
        <option value="" disabled={t.status === 'in_progress'}>Nobody</option><option value={HUMAN}>You</option>
        {state.agents.filter(a => a.id === t.assignee || !isQuiet(a)).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select></label>
      <label>Due date<input type="date" value={t.due_date ?? ''} onChange={e => save({ due_date: e.target.value || null })} /></label>
      <Edit key={`est${t.key}`} name="Estimate" value={t.estimate?.toString() ?? ''} version={t.version} type="number" onSave={(x, v) => save({ estimate: x === '' ? null : Number(x) }, v)} />
      <Edit key={`lab${t.key}`} name="Labels" hint="Separate with commas" value={t.labels.join(', ')} version={t.version} onSave={(x, v) => save({ labels: list(x) }, v)} />
      <Edit key={`com${t.key}`} name="Components" hint="Separate with commas" value={t.components.join(', ')} version={t.version} onSave={(x, v) => save({ components: list(x) }, v)} />
      <Edit key={`par${t.key}`} name="Parent" hint="Ticket key" value={t.parent_key ?? ''} version={t.version} onSave={(x, v) => save({ parent: x.trim() || null }, v)} />
      <Edit key={`blo${t.key}`} name="Blocked reason" value={t.blocked_reason ?? ''} version={t.version} onSave={(x, v) => save({ blocked_reason: x || null }, v)} />
      <Edit key={`bra${t.key}`} name="Branch" value={t.branch} version={t.version} onSave={(branch, v) => save({ branch }, v)} />
      <Edit key={`cmt${t.key}`} name="Commits and pull request" hint="Separate with commas" value={t.commits.join(', ')} version={t.version} onSave={(x, v) => save({ commits: list(x) }, v)} />
    </div>

    <h2>Acceptance criteria</h2>
    <ul className="criteria">{t.acceptance_criteria.map((c, i) => <li key={i}>
      <label className="check"><input type="checkbox" checked={c.done} onChange={() => save({ acceptance_criteria: t.acceptance_criteria.map((x, j) => j === i ? { ...x, done: !x.done } : x) })} />{c.text}</label>
      <button className="plain" aria-label={`Remove "${c.text}"`} onClick={() => save({ acceptance_criteria: t.acceptance_criteria.filter((_, j) => j !== i) })}>Remove</button></li>)}</ul>
    <Quick label="Add a criterion" onSubmit={text => save({ acceptance_criteria: [...t.acceptance_criteria, { text, done: false }] })} />

    <Edit key={`sum${t.key}`} name="Work summary" value={t.work_summary} version={t.version} multiline onSave={(work_summary, v) => save({ work_summary }, v)}>{t.work_summary && <Markdown text={t.work_summary} />}</Edit>
    <Edit key={`tes${t.key}`} name="Testing notes" value={t.testing_notes} version={t.version} multiline onSave={(testing_notes, v) => save({ testing_notes }, v)}>{t.testing_notes && <Markdown text={t.testing_notes} />}</Edit>

    <h2>Links</h2>
    <ul className="links">
      {t.children.map(c => <li key={c.key}>parent of <button className="link" onClick={() => open(c.key)}>{c.key}</button> {c.title} <small>{STATUS_LABEL[c.status]}</small></li>)}
      {t.links.map(l => <li key={l.kind + l.key}>{fieldName(l.kind)} <button className="link" onClick={() => open(l.key)}>{l.key}</button> {l.title} <small>{STATUS_LABEL[l.status]}</small>
        <button className="plain" aria-label={`Remove link to ${l.key}`} onClick={() => l.kind === 'duplicated_by'
          ? act(() => api('POST', `/tickets/${l.key}/links`, { kind: 'duplicates', ticket: t.key, remove: true })) : post('links', { kind: l.kind, ticket: l.key, remove: true })}>Remove</button></li>)}
    </ul>
    <form className="inline" onSubmit={async e => {
      e.preventDefault();
      const form = e.currentTarget;
      if (await post('links', Object.fromEntries(new FormData(form)))) form.reset();
    }}><select name="kind" aria-label="Kind of link">{LINK_KINDS.map(k => <option key={k} value={k}>{fieldName(k)}</option>)}</select>
      <input name="ticket" aria-label="Ticket key" placeholder="Ticket key" required /><button>Add link</button></form>

    <h2>Attachments</h2>
    <ul className="files">{t.attachments.map(a => <File key={a.id} a={a} onDelete={() => confirm(`Delete ${a.filename}? This cannot be undone.`) && act(() => api('DELETE', `/attachments/${a.id}`))} />)}</ul>
    <label className="upload">Add files, or drop them on this panel<input type="file" multiple onChange={e => { upload([...e.target.files!]); e.target.value = ''; }} /></label>

    <h2>Comments</h2>
    <ul className="comments">{t.comments.map(c => <CommentItem key={c.id} c={c} onSave={body => act(() => api('PATCH', `/comments/${c.id}`, { body }))} />)}</ul>
    <Quick key={`comment${t.key}`} label="Add a comment" multiline onSubmit={body => post('comments', { body })} />

    {t.jira?.fields && <JiraFacts t={t} />}
    <details><summary>History, {t.history.length} entries</summary>
      <ul className="history">{t.history.map(e => <li key={e.id}><Who id={e.actor} /> {describe(e, agents)} <Ago at={e.created_at} /></li>)}</ul></details>
    <p className="small">Created <Ago at={t.created_at} /> by {agents.get(t.reporter)?.name ?? t.jira?.fields?.reporter ?? 'you'}. Updated <Ago at={t.updated_at} />.
      {t.review_rounds > 0 && ` Reviewed ${t.review_rounds} time${t.review_rounds > 1 ? 's' : ''}.`}{t.completed_at && <> Completed <Ago at={t.completed_at} />.</>}</p>
    <button onClick={() => post('archive', { archived: !t.archived })}>{t.archived ? 'Restore ticket' : 'Archive ticket'}</button>
  </aside>;
}

function Review({ t, sendBack, approve, back, jira }: { t: TicketDetail; sendBack: boolean; approve: () => void; back: (comment: string) => Promise<boolean>; jira: boolean }) {
  const [comment, setComment] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (sendBack) box.current?.focus(); }, [sendBack]);
  return <section className="review" aria-label="Your review">
    <h2>Your review, round {t.review_rounds}</h2>
    {t.work_summary ? <Markdown text={t.work_summary} /> : <p>No work summary.</p>}
    {t.testing_notes && <><h3>How it was tested</h3><Markdown text={t.testing_notes} /></>}
    <button className="primary" onClick={approve}>Approve and move to {jira ? 'Ready for JIRA update' : 'Done'}</button>
    <form onSubmit={e => { e.preventDefault(); back(comment); }}>
      <label>What needs to change?<textarea id="send-back" ref={box} rows={3} value={comment} onChange={e => setComment(e.target.value)} /></label>
      <button disabled={!comment.trim()}>Send back to To do</button>
    </form>
  </section>;
}

/** Shows a value with an Edit button. A draft survives live updates; if the ticket changed meanwhile, a second save overwrites. */
function Edit({ name, value, version, multiline, type = 'text', hint, onSave, children }: {
  name: string; value: string; version: number; multiline?: boolean; type?: string; hint?: string; onSave: (v: string, version: number) => Promise<boolean>; children?: ReactNode;
}) {
  const [draft, setDraft] = useState<{ text: string; version: number } | null>(null);
  const button = <button className="plain" aria-label={`Edit ${name.toLowerCase()}`} onClick={() => setDraft({ text: value, version })}>Edit</button>;
  if (!draft) return name === 'Title' ? <div className="edit title">{children}{button}</div>
    : multiline ? <><h2>{name} {button}</h2>{children || <p className="none">None yet</p>}</>
    : <div className="edit"><span>{name}</span><div><span className={value ? '' : 'none'}>{value || 'None'}</span>{button}</div></div>;
  const props = { value: draft.text, autoFocus: true, placeholder: hint, onChange: (e: any) => setDraft({ ...draft, text: e.target.value }) };
  return <form className="edit open" onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setDraft(null); } }} onSubmit={async e => {
    e.preventDefault();
    if (await onSave(draft.text, draft.version === -1 ? version : draft.version)) setDraft(null); else setDraft(d => d && { ...d, version: -1 });
  }}>
    <label>{name}{multiline ? <textarea rows={8} {...props} /> : <input type={type} step="any" min={type === 'number' ? 0 : undefined} {...props} />}</label>
    {draft.version === -1 && draft.text !== value && <p className="small">Not saved. Current value: {value || 'none'}</p>}
    <button className="primary">Save</button> <button type="button" onClick={() => setDraft(null)}>Cancel</button>
  </form>;
}

function Quick({ label, multiline, onSubmit }: { label: string; multiline?: boolean; onSubmit: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState('');
  const send = async () => { if (text.trim() && await onSubmit(text)) setText(''); };
  return <form className={multiline ? '' : 'inline'} onSubmit={e => { e.preventDefault(); send(); }}>
    {multiline ? <textarea rows={3} aria-label={label} placeholder={label} value={text} onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }} />
      : <input aria-label={label} placeholder={label} value={text} onChange={e => setText(e.target.value)} />}
    <button disabled={!text.trim()}>{multiline ? 'Comment' : 'Add'}</button>
  </form>;
}

function CommentItem({ c, onSave }: { c: Comment; onSave: (body: string) => Promise<boolean> }) {
  const { agents } = useApp();
  const [draft, setDraft] = useState<string | null>(null);
  return <li className={c.kind}><Avatar id={c.author} /><div>
    <p className="small"><strong title={agents.get(c.author)?.full_name}>{c.jira_author ?? agents.get(c.author)?.name ?? 'You'}</strong>{agents.has(c.author) && ' (agent)'} {c.kind === 'review' && 'sent it back '}<Ago at={c.created_at} />{c.edited_at && ', edited'}
      {c.author === HUMAN && c.kind !== 'imported' && draft === null && <button className="plain" onClick={() => setDraft(c.body)}>Edit</button>}</p>
    {draft === null ? <Markdown text={c.body} /> : <form onSubmit={async e => { e.preventDefault(); if (await onSave(draft)) setDraft(null); }}>
      <textarea rows={4} aria-label="Edit comment" value={draft} autoFocus onChange={e => setDraft(e.target.value)} />
      <button className="primary">Save</button> <button type="button" onClick={() => setDraft(null)}>Cancel</button></form>}
  </div></li>;
}

const size = (n: number) => n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
function File({ a, onDelete }: { a: Attachment; onDelete: () => void }) {
  const href = a.stored_path ? `/api/attachments/${a.id}` : a.jira_url ?? '';
  const image = a.stored_path && /^image\/(png|jpeg|gif|webp)$/.test(a.mime);
  return <li>{!a.stored_path && a.mime.startsWith('image/') && <small>Add the file here to see it, and to let agents open it. </small>}{image && <a href={href} target="_blank" rel="noreferrer"><img src={href} alt={a.filename} loading="lazy" /></a>}
    <div><a href={href} target="_blank" rel="noreferrer">{a.filename}</a> <small>{a.stored_path ? size(a.size ?? 0) : 'in JIRA'}, <Ago at={a.created_at} /></small> <button className="plain" aria-label={`Delete ${a.filename}`} onClick={onDelete}>Delete</button></div></li>;
}
