import { useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Board } from './board.tsx';
import { App, useAction, useData, useLive, type AppState } from './lib.tsx';
import { Agents, Projects, ReviewQueue } from './pages.tsx';
import '@fontsource-variable/schibsted-grotesk';
import './styles.css';
import { TicketPanel } from './ticket.tsx';

// The address holds the page and the open ticket: #board/APP?APP-12
const readHash = () => { const [page = '', ticket] = decodeURIComponent(location.hash.slice(1)).split('?'); return { page, ticket: ticket || null }; };

function Main() {
  const { tick, connected } = useLive();
  const got = useData<AppState>('/state', tick);
  const { error, act, clear } = useAction();
  const [at, setAt] = useState(readHash);
  const [sendBack, setSendBack] = useState<string | null>(null);
  useEffect(() => { const f = () => setAt(readHash()); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  const go = useCallback((page: string) => { location.hash = page; }, []);
  const state = got?.data;
  const agents = useMemo(() => new Map(state?.agents.map(a => [a.id, a])), [state]);
  const live = state?.projects.filter(p => !p.archived) ?? [];
  const page = at.page || (live[0] ? `board/${live[0].key}` : 'projects');
  const open = useCallback((key: string | null) => { setSendBack(null); location.hash = key ? `${page}?${key}` : page; }, [page]);
  const project = page.startsWith('board/') ? live.find(p => p.key === page.slice(6)) : undefined;
  useEffect(() => { document.title = `${state?.review.length ? `(${state.review.length}) ` : ''}${project?.name ?? 'Ticket board'}`; }, [state, project]);

  if (!state) return <p className="page">{got?.error ?? 'Loading…'}</p>;
  const tab = (to: string, text: string) => <a href={`#${to}`} aria-current={page === to ? 'page' : undefined}>{text}</a>;
  return <App value={{ state, tick, agents, open, act }}>
    <nav>
      <svg className="logo" viewBox="0 0 32 32" aria-hidden><rect x="3" y="4" width="7" height="24" rx="2"/><rect x="12.5" y="4" width="7" height="16" rx="2"/><rect x="22" y="4" width="7" height="9" rx="2"/></svg>
      <select aria-label="Project" value={project?.key ?? ''} onChange={e => go(`board/${e.target.value}`)}>
        {!project && <option value="" disabled>Choose a project</option>}{live.map(p => <option key={p.id} value={p.key}>{p.name}</option>)}</select>
      <a href="#review" className={state.review.length ? 'waiting' : ''} aria-current={page === 'review' ? 'page' : undefined}>{`Review${state.review.length ? ` (${state.review.length})` : ''}`}</a>{tab('agents', 'Agents')}{tab('projects', 'Projects')}
      {!connected && <span className="offline" role="status">Reconnecting to the server…</span>}
    </nav>
    {error && <p className="error top" role="alert">{error} <button className="plain" onClick={clear}>Dismiss</button></p>}
    <div className="body"><div className="content">
      {project ? <Board key={project.id} project={project} onSendBack={key => { open(key); setSendBack(key); }} />
        : page === 'review' ? <ReviewQueue /> : page === 'agents' ? <Agents /> : <Projects go={go} />}
    </div>
    {at.ticket && <TicketPanel ticketKey={at.ticket} sendBack={sendBack === at.ticket} onClose={() => open(null)} />}</div>
  </App>;
}

createRoot(document.getElementById('root')!).render(<Main />);
