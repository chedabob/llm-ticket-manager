import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { HUMAN, JIRA, QUIET_MS, STATUS_LABEL, type Agent, type HistoryEvent, type Project, type Ticket, type TicketType } from '../core/types.ts';

export async function api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  const form = body instanceof FormData;
  const r = await fetch(`/api${url}`, {
    method, headers: body && !form ? { 'content-type': 'application/json' } : {},
    body: form ? body : body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => { throw new Error('The ticket server is not responding. Is it still running?'); });
  const data = await r.json().catch(() => ({ error: `The server answered with an error (${r.status}).` }));
  if (!r.ok) throw Object.assign(new Error(data.error), { status: r.status });
  return data as T;
}

/** Counts up whenever something changes on the server. */
export function useLive() {
  const [tick, setTick] = useState(0);
  const [connected, setConnected] = useState(true);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bump = () => { timer ??= setTimeout(() => { timer = undefined; setTick(t => t + 1); }, 40); };
    const source = new EventSource('/api/events');
    source.onopen = () => { setConnected(true); bump(); };
    source.onmessage = bump;
    source.onerror = () => setConnected(false);
    const slow = setInterval(bump, 30_000); // keeps "last seen" times fresh
    return () => { source.close(); clearInterval(slow); clearTimeout(timer); };
  }, []);
  return { tick, connected };
}

/** Loads url again on every live change. Keeps showing the old data meanwhile. */
export function useData<T>(url: string | null, tick: number) {
  const [got, setGot] = useState<{ url: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    let current = true;
    api<T>('GET', url).then(data => current && setGot({ url, data }), e => current && setGot(old => ({ url, data: old?.url === url ? old.data : undefined, error: e.message })));
    return () => { current = false; };
  }, [url, tick]);
  return got?.url === url ? got : undefined;
}

export interface AppState { projects: Project[]; agents: Agent[]; held: Ticket[]; review: Ticket[] }
interface Ctx { state: AppState; tick: number; agents: Map<string, Agent>; open: (key: string | null) => void; act: (fn: () => Promise<unknown>) => Promise<boolean> }
export const App = createContext<Ctx>(null!);
export const useApp = () => useContext(App);

/** Runs an action and shows its error, if any, in the message bar. */
export function useAction() {
  const [error, setError] = useState('');
  const act = useCallback(async (fn: () => Promise<unknown>) => {
    try { await fn(); setError(''); return true; } catch (e: any) { setError(e.message); return false; }
  }, []);
  return { error, clear: () => setError(''), act };
}

export const isQuiet = (a: Agent) => Date.now() - Date.parse(a.last_seen) > QUIET_MS;

const nameOf = (id: string) => id === HUMAN ? 'You' : id === JIRA ? 'JIRA' : id;

/** White or navy, whichever reads better on the colour. */
export const inkOn = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255) ** 2.2) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.183 ? '#14254a' : '#fff';
};

export function Avatar({ id }: { id: string }) {
  const a = useApp().agents.get(id);
  if (!a) return <span className="avatar you" title={id === JIRA ? 'From JIRA' : 'You'} aria-hidden>{id === JIRA ? 'JI' : 'You'}</span>;
  return <span className={`avatar${isQuiet(a) ? ' quiet' : ''}`} style={{ background: a.color, color: inkOn(a.color) }} title={a.full_name} aria-hidden>{a.initials}</span>;
}

const GLYPH: Record<TicketType, ReactNode> = {
  task: <path d="M5.5 10.5l3 3 6-7" />,
  improvement: <path d="M10 15V5.5M5.8 9.5L10 5.3l4.2 4.2" />,
  bug: <><ellipse cx="10" cy="11.2" rx="2.9" ry="3.9" fill="currentColor" /><path d="M8.2 6.6L6.9 4.6M11.8 6.6l1.3-2M7 9.4L4.4 8.2M13 9.4l2.6-1.2M6.9 11.8H4M13.1 11.8H16M7.3 13.8l-2.4 1.6M12.7 13.8l2.4 1.6" strokeWidth="1.4" /></>,
};
export function TypeIcon({ type }: { type: TicketType }) {
  const name = type[0]!.toUpperCase() + type.slice(1);
  return <svg className={`type ${type}`} viewBox="0 0 20 20" role="img" aria-label={name} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><title>{name}</title>{GLYPH[type]}</svg>;
}

export function Who({ id }: { id: string }) {
  const a = useApp().agents.get(id);
  return <span className="who" title={a?.full_name}><Avatar id={id} /><span>{a?.name ?? nameOf(id)}</span></span>;
}

export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => {
    const box = DOMPurify.sanitize(marked.parse(text, { async: false, breaks: true }), { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'form', 'input', 'button'], FORBID_ATTR: ['style'] })!;
    for (const a of box.querySelectorAll('a')) { a.target = '_blank'; a.rel = 'noreferrer'; }
    // Pictures on other sites are not loaded, so that opening a ticket tells nobody; link to them instead.
    for (const i of box.querySelectorAll('img')) {
      const src = i.getAttribute('src') ?? '', a = document.createElement('a');
      if (!/^https?:/.test(src)) { i.replaceWith(i.alt); continue; }
      Object.assign(a, { href: src, target: '_blank', rel: 'noreferrer', textContent: i.alt || 'picture' });
      i.replaceWith(i.closest('a') ? a.textContent! : a);
    }
    const div = document.createElement('div');
    div.append(box);
    return div.innerHTML;
  }, [text]);
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
export function Ago({ at }: { at: string }) {
  const s = Math.min(0, (Date.parse(at) - Date.now()) / 1000);
  const text = s > -60 ? 'just now' : s > -3600 ? relative.format(Math.round(s / 60), 'minute')
    : s > -86400 ? relative.format(Math.round(s / 3600), 'hour') : s > -30 * 86400 ? relative.format(Math.round(s / 86400), 'day') : new Date(at).toLocaleDateString();
  return <time dateTime={at} title={new Date(at).toLocaleString()}>{text}</time>;
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current!.showModal(); }, []);
  return <dialog ref={ref} onClose={onClose} aria-label={title}>
    <header><h2>{title}</h2><button className="plain" onClick={() => ref.current!.close()} aria-label="Close">✕</button></header>
    {children}
  </dialog>;
}

const show = (v: unknown): string => {
  const s = v === null || v === '' || (Array.isArray(v) && !v.length) ? 'empty'
    : Array.isArray(v) ? v.map(x => typeof x === 'object' ? `${x.done ? '☑' : '☐'} ${x.text}` : x).join(', ') : String(v);
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
};
export const fieldName = (f: string) => f.replaceAll('_', ' ');
export function describe(e: HistoryEvent, agents: Map<string, Agent>): string {
  const d = e.data;
  const name = (id: string) => id === HUMAN ? 'you' : agents.get(id)?.name ?? id;
  const column = (s: keyof typeof STATUS_LABEL) => STATUS_LABEL[s];
  switch (e.type) {
    case 'created': return `created it in ${column(d.status)}`;
    case 'field_changed':
      if (d.field === 'assignee') return d.to ? `assigned it to ${name(d.to)}` : 'removed the assignee';
      return `changed ${fieldName(d.field)} from ${show(d.from)} to ${show(d.to)}`;
    case 'claimed': return 'claimed it';
    case 'released': return d.from === e.actor ? 'released it' : `released it from ${name(d.from)}`;
    case 'submitted': return `submitted it for review, round ${d.round}`;
    case 'approved': return 'approved it';
    case 'sent_back': return 'sent it back for changes';
    case 'moved': return `moved it from ${column(d.from)} to ${column(d.to)}`;
    case 'reordered': return 'changed its place in the column';
    case 'commented': return 'commented';
    case 'comment_edited': return 'edited a comment';
    case 'attached': return `attached ${d.filename}`;
    case 'attachment_deleted': return `deleted ${d.filename}`;
    case 'linked': return `added link: ${fieldName(d.kind)} ${d.ticket}`;
    case 'unlinked': return `removed link: ${fieldName(d.kind)} ${d.ticket}`;
    case 'imported': return `imported it into ${column(d.status)}`;
    case 'reimported': return 'brought in changes from a newer export';
    case 'jira_ticked': return `${d.on ? 'ticked off' : 'unticked'} ${fieldName(d.item)}`;
    case 'jira_key_set': return `linked it to ${d.key}`;
    case 'conflict_settled': return `kept ${d.use === 'mine' ? 'the value here' : 'JIRA’s value'} for ${fieldName(d.field)}`;
    case 'jira_updated': return 'marked JIRA as updated';
    case 'archived': return 'archived it';
    case 'restored': return 'restored it';
    case 'agent_registered': return 'joined';
    case 'agent_renamed': return `is now called ${d.to}`;
    default: return fieldName(e.type);
  }
}
