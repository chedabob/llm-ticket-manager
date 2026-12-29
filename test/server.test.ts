import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createApp } from '../src/server/app.ts';
import { setup } from './helpers.ts';

let s: ReturnType<typeof setup>, server: any, base: string, client: Client;
beforeEach(async () => {
  s = setup();
  await new Promise<void>(r => { server = serve({ fetch: createApp(s.store).fetch, port: 0, hostname: '127.0.0.1' }, i => { base = `http://127.0.0.1:${i.port}`; r(); }); });
  client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
});
afterEach(async () => { await client.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); s.done(); });

const call = async (name: string, args: object = {}) => {
  const r: any = await client.callTool({ name, arguments: args as any });
  return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
};
const post = (url: string, body?: unknown, headers = {}) =>
  fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });

test('there are 14 tools and the instructions reach the agent', async () => {
  expect((await client.listTools()).tools).toHaveLength(14);
  expect(client.getInstructions()).toContain('register_agent');
});

test('an agent works a ticket from start to review over MCP', async () => {
  const me = (await call('register_agent', { role: 'dev', model: 'test' })).agent_id;
  const sub = await call('register_agent', { role: 'helper', model: 'test', parent_agent_id: me });
  expect((await call('list_tickets', { agent_id: 'nobody' })).error).toContain('register_agent');

  const made = await call('create_ticket', { agent_id: me, project: 'APP', type: 'bug', title: 'Crash' });
  expect(made.status).toBe('Backlog');
  expect((await call('claim_ticket', { agent_id: me, ticket: made.key })).error).toContain('Backlog');
  await post(`/api/tickets/${made.key}/move`, { status: 'todo' });
  expect((await call('list_tickets', { agent_id: me, ready: true })).tickets).toHaveLength(1);
  const t = await call('claim_ticket', { agent_id: me });
  expect(t).toMatchObject({ key: made.key, status: 'In progress' });
  expect((await call('claim_ticket', { agent_id: sub.agent_id, ticket: t.key })).error).toContain('already held');

  expect((await call('update_ticket', { agent_id: me, ticket: t.key, version: 1, branch: 'fix' })).error).toContain('Read it again');
  expect((await call('update_ticket', { agent_id: me, ticket: t.key, version: t.version, branch: 'fix' })).key).toBe(t.key);
  writeFileSync(path.join(s.dir, 'trace.log'), 'boom');
  await call('add_attachment', { agent_id: me, ticket: t.key, path: path.join(s.dir, 'trace.log') });
  await call('add_comment', { agent_id: sub.agent_id, ticket: t.key, body: 'Seen this before' });
  expect((await call('get_updates', { agent_id: me })).updates.at(-1)).toMatchObject({ what: 'commented', text: 'Seen this before' });
  expect((await call('submit_for_review', { agent_id: me, ticket: t.key, work_summary: 'Fixed', testing_notes: 'Ran it' })).status).toBe('Ready for Human Review');
  await post(`/api/tickets/${t.key}/send-back`, { comment: 'Add a test' });
  expect((await call('get_updates', { agent_id: me })).updates).toContainEqual(expect.objectContaining({ text: 'Add a test', by: 'human' }));
  const full = await call('get_ticket', { agent_id: me, ticket: t.key });
  expect(full).toMatchObject({ changes_requested: true, branch: 'fix', attachments: [{ filename: 'trace.log', size: 4 }] });
  expect((await call('list_agents', { agent_id: me }))).toHaveLength(2);
});

test('changes reach an open page quickly, and missed ones are replayed', async () => {
  const read = async (headers = {}) => {
    const stop = new AbortController();
    const reader = (await fetch(`${base}/api/events`, { headers, signal: stop.signal })).body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    return { stop, until: async (s: string) => { while (!text.includes(s)) text += (await reader.read()).value; return text; } };
  };
  const live = await read();
  const ready = await live.until('ready');
  const t = s.todo('Live');
  const start = performance.now();
  await live.until('Live');
  expect(performance.now() - start).toBeLessThan(1000);
  live.stop.abort();
  s.store.addComment('human', t.key, 'while away');
  const again = await read({ 'last-event-id': /id: (\d+)/.exec(ready)![1]! });
  expect(await again.until('commented')).toContain('"type":"created"');
  again.stop.abort();
});

test('other websites are refused', async () => {
  const body = { key: 'EVIL', name: 'x' };
  expect((await post('/api/projects', body, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await post('/mcp', {}, { origin: 'https://evil.example' })).status).toBe(403);
  const rebound = await createApp(s.store).request('http://evil.example/api/state', { headers: { host: 'evil.example' } });
  expect(rebound.status).toBe(403);
  const ask = async (open: boolean, host: string) => (await createApp(s.store, 'dist', open).request(`http://${host}/api/state`, { headers: { host } })).status;
  expect(await Promise.all([ask(false, '192.168.1.5:4400'), ask(true, '192.168.1.5:4400'), ask(true, 'my-mac.local:4400'), ask(true, 'evil.example')])).toEqual([403, 200, 200, 403]);
  expect((await post('/api/projects', body, { origin: base })).status).toBe(201);
});

test('uploaded HTML is downloaded, never opened', async () => {
  const t = s.todo(), form = new FormData();
  form.set('file', new File(['<script>alert(1)</script>'], 'page.html', { type: 'text/html' }));
  const a = await (await fetch(`${base}/api/tickets/${t.key}/attachments`, { method: 'POST', body: form })).json() as any;
  const r = await fetch(`${base}/api/attachments/${a.id}`);
  expect(r.headers.get('content-type')).toBe('application/octet-stream');
  expect(r.headers.get('content-disposition')).toMatch(/^attachment/);
  expect(await r.text()).toContain('alert(1)');
});

test('bad input gets a readable error', async () => {
  const t = s.todo();
  const r = await fetch(`${base}/api/tickets/${t.key}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 1, status: 'done' }) });
  expect(r.status).toBe(400);
  expect((await fetch(`${base}/api/tickets/NOPE-1`)).status).toBe(404);
});
