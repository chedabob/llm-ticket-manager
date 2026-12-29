import { readFile } from 'node:fs/promises';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import * as z from 'zod';
import { RuleError, type Store } from '../core/store.ts';
import { HUMAN, LINK_KINDS, MAX_ATTACHMENT_BYTES, PRIORITIES, STATUSES, TYPES, type HistoryEvent } from '../core/types.ts';
import { parseExport } from '../jira/parse.ts';
import { mcpHandler } from '../mcp/server.ts';

const text = z.string();
const ticketFields = z.strictObject({
  type: z.enum(TYPES), title: text, description: text, acceptance_criteria: z.array(z.object({ text, done: z.boolean() })),
  priority: z.enum(PRIORITIES), labels: z.array(text), components: z.array(text),
  due_date: z.iso.date().nullable(), estimate: z.number().nonnegative().nullable(), parent: text.nullable(),
  blocked_reason: text.nullable(), assignee: text.nullable(), branch: text, commits: z.array(text),
  work_summary: text, testing_notes: text,
}).partial();
const link = z.strictObject({ kind: z.enum(LINK_KINDS), ticket: text, remove: z.boolean().default(false) });
const projectFields = z.strictObject({ name: text, description: text, repo_path: text.nullable(), jira_url: z.url({ protocol: /^https?$/ }).nullable(), archived: z.boolean() }).partial();

// Types a browser can show without running anything from the file.
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain']);

export function createApp(store: Store, webDir = 'dist', openToNetwork = false) {
  const app = new Hono();
  const mcp = mcpHandler(store);

  app.onError((e, c) => {
    if (e instanceof RuleError) return c.json({ error: e.message }, e.status);
    if (e instanceof z.ZodError) return c.json({ error: z.prettifyError(e) }, 400);
    if (e instanceof SyntaxError) return c.json({ error: 'The request is not valid JSON.' }, 400);
    console.error(e);
    return c.json({ error: 'Something went wrong on the server. Check its log.' }, 500);
  });

  // There is no login, so refuse anything that did not come from this computer's own pages or tools.
  app.use(async (c, next) => {
    const host = c.req.header('host') ?? new URL(c.req.url).host;
    const origin = c.req.header('origin');
    // On a network, accept this computer's IP addresses and .local name, but no other names: a website could point one here.
    const local = (openToNetwork ? /^(localhost|\d+\.\d+\.\d+\.\d+|[\w-]+\.local)(:\d+)?$/i : /^(localhost|127\.0\.0\.1)(:\d+)?$/).test(host);
    if (!local || (origin && origin !== `http://${host}`) || c.req.header('sec-fetch-site') === 'cross-site')
      return c.json({ error: 'Requests from other sites are not allowed.' }, 403);
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
  });

  app.all('/mcp', c => mcp.fetch(c.req.raw));

  const id = (s: string) => {
    const n = Number(s);
    if (!Number.isSafeInteger(n)) throw new RuleError(404, 'Not found.');
    return n;
  };

  app.get('/api/state', c => c.json({
    projects: store.projects(true), agents: store.agents(),
    held: store.tickets({ status: ['in_progress'] }).tickets, review: store.tickets({ status: ['review'] }).tickets
      .sort((a, b) => (a.submitted_at ?? '').localeCompare(b.submitted_at ?? '')),
  }));

  app.get('/api/events', c => streamSSE(c, async stream => {
    const queue: HistoryEvent[] = [];
    let wake = () => {};
    const push = (e: HistoryEvent) => { queue.push(e); wake(); };
    store.changes.on('event', push);
    stream.onAbort(() => { store.changes.off('event', push); wake(); });
    try {
      let last = Number(c.req.header('last-event-id') ?? NaN);
      if (Number.isNaN(last)) {
        last = store.lastEventId();
        await stream.writeSSE({ event: 'ready', id: String(last), data: '{}' });
      } else for (let missed; (missed = store.eventsAfter(last)).length;) for (const e of missed) {
        await stream.writeSSE({ id: String(e.id), data: JSON.stringify(e) });
        last = e.id;
      }
      while (!stream.aborted && !stream.closed) {
        const e = queue.shift();
        if (e) {
          if (e.id > last) await stream.writeSSE({ id: String(e.id), data: JSON.stringify(e) });
        } else {
          let timer: NodeJS.Timeout | undefined;
          const idle = await new Promise<boolean>(r => { wake = () => r(false); timer = setTimeout(() => r(true), 20_000); });
          clearTimeout(timer);
          if (idle) await stream.writeSSE({ event: 'ping', data: '' });
        }
      }
    } finally { store.changes.off('event', push); }
  }));

  app.post('/api/projects', async c => c.json(store.createProject(
    z.strictObject({ key: text, name: text, description: text.optional(), repo_path: text.nullish() }).parse(await c.req.json())), 201));
  app.patch('/api/projects/:id', async c => c.json(store.updateProject(id(c.req.param('id')), projectFields.parse(await c.req.json()))));
  app.get('/api/projects/:id/tickets', c => c.json(store.tickets({ project_id: id(c.req.param('id')), archived: c.req.query('archived') === '1' }).tickets));
  app.post('/api/projects/:id/tickets', async c => {
    const { status, ...f } = ticketFields.extend({ title: text, status: z.enum(['backlog', 'todo']).default('backlog') }).parse(await c.req.json());
    return c.json(store.createTicket(HUMAN, id(c.req.param('id')), f, status), 201);
  });

  app.get('/api/tickets/:key', c => c.json(store.detail(c.req.param('key'))));
  app.patch('/api/tickets/:key', async c => {
    const { version, ...f } = ticketFields.extend({ version: z.number().int() }).parse(await c.req.json());
    return c.json(store.updateTicket(HUMAN, c.req.param('key'), f, version));
  });
  app.post('/api/tickets/:key/move', async c => {
    const b = z.strictObject({ status: z.enum(STATUSES), before: z.number().int().nullish() }).parse(await c.req.json());
    return c.json(store.move(c.req.param('key'), b.status, b.before));
  });
  app.post('/api/tickets/:key/approve', c => c.json(store.approve(c.req.param('key'))));
  app.post('/api/tickets/:key/send-back', async c => c.json(store.sendBack(c.req.param('key'), z.object({ comment: text }).parse(await c.req.json()).comment)));
  app.post('/api/tickets/:key/release', c => c.json(store.release(HUMAN, c.req.param('key'))));
  app.post('/api/tickets/:key/archive', async c => c.json(store.archive(c.req.param('key'), z.object({ archived: z.boolean() }).parse(await c.req.json()).archived)));
  app.post('/api/tickets/:key/links', async c => {
    const b = link.parse(await c.req.json());
    store.link(HUMAN, c.req.param('key'), b.kind, b.ticket, b.remove);
    return c.json({ ok: true });
  });
  app.post('/api/tickets/:key/comments', async c => c.json(store.addComment(HUMAN, c.req.param('key'), z.object({ body: text }).parse(await c.req.json()).body), 201));
  app.patch('/api/comments/:id', async c => c.json(store.editComment(HUMAN, id(c.req.param('id')), z.object({ body: text }).parse(await c.req.json()).body)));

  app.post('/api/tickets/:key/attachments',
    bodyLimit({ maxSize: MAX_ATTACHMENT_BYTES + 64 * 1024, onError: c => c.json({ error: 'Attachments can be at most 50 MB.' }, 413) }),
    async c => {
      const file = (await c.req.formData()).get('file');
      if (!(file instanceof File)) throw new RuleError(400, 'No file was sent.');
      return c.json(store.attach(HUMAN, c.req.param('key'), { filename: file.name, data: new Uint8Array(await file.arrayBuffer()) }), 201);
    });
  app.get('/api/attachments/:id', async c => {
    const a = store.attachment(id(c.req.param('id')));
    if (!a.stored_path) throw new RuleError(404, 'This file is still in JIRA.');
    const inline = INLINE.has(a.mime);
    return c.body(await readFile(a.stored_path), 200, {
      'Content-Type': inline ? (a.mime === 'text/plain' ? 'text/plain; charset=utf-8' : a.mime) : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.filename).replace(/['()*]/g, x => `%${x.charCodeAt(0).toString(16)}`)}`,
      ...(a.mime !== 'application/pdf' && { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" }),
    });
  });
  app.delete('/api/attachments/:id', c => { store.deleteAttachment(id(c.req.param('id'))); return c.json({ ok: true }); });

  const MAX_IMPORT = 200 * 1024 * 1024;
  const importLimit = bodyLimit({ maxSize: MAX_IMPORT, onError: c => c.json({ error: 'Exports can be at most 200 MB in total.' }, 413) });
  const importMap = z.strictObject({ types: z.record(text, z.enum(TYPES)), statuses: z.record(text, z.enum(['backlog', 'todo', 'done'])) });
  const readImport = async (form: FormData) => {
    const files = form.getAll('file').filter(f => f instanceof File);
    if (!files.length) throw new RuleError(400, 'Choose a CSV file first.');
    return parseExport(await Promise.all(files.map(async f => ({ name: f.name, text: await f.text() }))));
  };
  app.post('/api/import/preview', importLimit, async c => c.json(store.jira.preview(await readImport(await c.req.formData()))));
  app.post('/api/import', importLimit, async c => {
    const form = await c.req.formData();
    return c.json(store.jira.import(await readImport(form), importMap.parse(JSON.parse(String(form.get('map'))))));
  });
  app.post('/api/tickets/:key/jira/tick', async c => {
    const b = z.strictObject({ item: text, on: z.boolean() }).parse(await c.req.json());
    store.jira.tick(c.req.param('key'), b.item, b.on);
    return c.json({ ok: true });
  });
  app.post('/api/tickets/:key/jira/key', async c => { store.jira.setKey(c.req.param('key'), z.object({ key: text }).parse(await c.req.json()).key); return c.json({ ok: true }); });
  app.post('/api/tickets/:key/jira/resolve', async c => {
    const b = z.strictObject({ field: text, use: z.enum(['mine', 'jira']) }).parse(await c.req.json());
    store.jira.resolve(c.req.param('key'), b.field, b.use);
    return c.json({ ok: true });
  });
  app.post('/api/tickets/:key/jira/updated', c => c.json(store.jira.markUpdated(c.req.param('key'))));

  app.get('/api/agents/:id/activity', c => c.json(store.agentActivity(c.req.param('id'))));
  app.all('/api/*', c => c.json({ error: 'Not found.' }, 404));

  app.use(async (c, next) => {
    await next();
    c.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  });
  app.get('*', serveStatic({ root: webDir }));
  return app;
}
