import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { parseNames } from '../src/core/names.ts';
import { people, setup, work } from './helpers.ts';

let s: ReturnType<typeof setup>;
beforeEach(() => { s = setup(); });
afterEach(() => s.done());

describe('claims', () => {
  test('20 processes claiming at once give exactly one winner', async () => {
    const t = s.todo();
    const at = Date.now() + 2500;
    const out = await Promise.all(Array.from({ length: 20 }, () => s.agent()).map(a =>
      promisify(execFile)(process.execPath, [path.join(import.meta.dirname, 'claimer.ts'), s.dir, a, t.key, String(at)])));
    expect(out.map(o => o.stdout.trim()).sort()).toEqual([...Array(19).fill('lost'), 'won']);
    expect(s.store.detail(t.key).history.filter(e => e.type === 'claimed')).toHaveLength(1);
  });

  test('picks sent-back work first, then priority, and skips what is not ready', () => {
    const a = s.agent();
    const back = s.todo('back', { priority: 'low' });
    s.store.claim(a, { ticket: back.key });
    s.store.submit(a, back.key, work);
    s.store.sendBack(back.key, 'Not yet');
    s.todo('blocked', { priority: 'highest', blocked_reason: 'no key' });
    s.todo('normal');
    s.todo('urgent', { priority: 'highest' });
    s.store.createTicket('human', s.project.id, { title: 'backlog', priority: 'highest' });
    const order = [1, 2, 3].map(() => s.store.claim(a, {}).title);
    expect(order).toEqual(['back', 'urgent', 'normal']);
    expect(() => s.store.claim(a, {})).toThrow('No ticket is ready');
  });

  test('a blocked ticket opens only after the human approves its blocker', () => {
    const a = s.agent(), first = s.todo('first'), second = s.todo('second');
    s.store.link(a, second.key, 'blocked_by', first.key);
    const attempt = () => s.store.claim(a, { ticket: second.key });
    expect(attempt).toThrow('waiting for APP-1');
    s.store.claim(a, { ticket: first.key });
    s.store.submit(a, first.key, work);
    expect(attempt).toThrow('waiting for APP-1');
    s.store.approve(first.key);
    expect(attempt().status).toBe('in_progress');
  });

  test('blocking links cannot form a loop', () => {
    const [x, y, z] = [s.todo(), s.todo(), s.todo()];
    s.store.link('human', x.key, 'blocks', y.key);
    s.store.link('human', y.key, 'blocks', z.key);
    expect(() => s.store.link('human', x.key, 'blocked_by', z.key)).toThrow('wait for each other');
  });

  test('a ticket reserved for one agent is refused to another', () => {
    const a = s.agent(), b = s.agent(), t = s.todo();
    s.store.updateTicket('human', t.key, { assignee: a });
    expect(() => s.store.claim(b, { ticket: t.key })).toThrow('reserved');
    expect(() => s.store.claim(b, {})).toThrow('No ticket is ready');
    expect(s.store.claim(a, {}).key).toBe(t.key);
  });
});

describe('the review gate', () => {
  test('tickets made by agents go to Backlog and cannot be claimed there', () => {
    const a = s.agent();
    const t = s.store.createTicket(a, s.project.id, { title: 'Idea' }, 'todo');
    expect(t.status).toBe('backlog');
    expect(() => s.store.claim(a, { ticket: t.key })).toThrow('human has to move it');
    s.store.move(t.key, 'todo');
    expect(s.store.claim(a, { ticket: t.key }).assignee).toBe(a);
  });

  test('after submitting, an agent can only comment', () => {
    const a = s.agent(), t = s.todo();
    s.store.claim(a, { ticket: t.key });
    expect(() => s.store.submit(a, t.key, { ...work, testing_notes: ' ' })).toThrow('required');
    expect(s.store.submit(a, t.key, work)).toMatchObject({ status: 'review', review_outcome: 'waiting', review_rounds: 1 });
    expect(() => s.store.updateTicket(a, t.key, { title: 'x' })).toThrow('belongs to the human');
    expect(() => s.store.claim(a, { ticket: t.key })).toThrow('cannot be claimed');
    expect(() => s.store.release(a, t.key, 'x')).toThrow('do not hold');
    expect(() => s.store.submit(a, t.key, work)).toThrow('do not hold');
    s.store.addComment(a, t.key, 'One more thing');
    expect(s.store.ticket(t.key).comment_count).toBe(1);
  });

  test('only the holder can change or submit work in progress', () => {
    const a = s.agent(), b = s.agent(), t = s.todo();
    s.store.claim(a, { ticket: t.key });
    expect(() => s.store.updateTicket(b, t.key, { title: 'x' })).toThrow('held by');
    expect(() => s.store.submit(b, t.key, work)).toThrow('do not hold');
    expect(() => s.store.updateTicket(a, t.key, { due_date: '2027-02-01' })).toThrow('Only the human');
  });

  test('sending back needs a comment and puts the ticket first in To do for anyone', () => {
    const a = s.agent(), b = s.agent(), t = s.todo('one');
    s.todo('two');
    s.store.claim(a, { ticket: t.key });
    s.store.submit(a, t.key, work);
    expect(() => s.store.sendBack(t.key, ' ')).toThrow('what needs to change');
    expect(() => s.store.move(t.key, 'todo')).toThrow('Send back');
    expect(s.store.sendBack(t.key, 'Handle nulls')).toMatchObject({ status: 'todo', assignee: null, review_outcome: 'changes_requested', position: 0 });
    expect(s.store.claim(b, {}).key).toBe(t.key);
    expect(s.store.submit(b, t.key, work).review_rounds).toBe(2);
  });

  test('approval goes to Done, or to the JIRA column on a JIRA project', () => {
    const run = (x: typeof s) => { const a = x.agent(), t = x.todo(); x.store.claim(a, { ticket: t.key }); x.store.submit(a, t.key, work); return x.store.approve(t.key); };
    expect(run(s)).toMatchObject({ status: 'done', review_outcome: 'approved' });
    expect(() => s.store.move(s.todo().key, 'jira')).toThrow('JIRA export');
    const j = setup('jira');
    expect(run(j)).toMatchObject({ key: 'APP-L1', status: 'jira', completed_at: null });
    j.done();
  });
});

describe('edits', () => {
  test('an edit made from an old copy is refused', () => {
    const t = s.todo();
    s.store.updateTicket('human', t.key, { title: 'New' }, t.version);
    expect(() => s.store.updateTicket(s.agent(), t.key, { title: 'Stale' }, t.version)).toThrow('Read it again');
    expect(s.store.ticket(t.key).title).toBe('New');
  });

  test('history keeps old and new values and cannot be altered', () => {
    const t = s.todo('Old');
    s.store.updateTicket('human', t.key, { title: 'New', priority: 'medium' });
    expect(s.store.detail(t.key).history[0]).toMatchObject({ type: 'field_changed', data: { field: 'title', from: 'Old', to: 'New' } });
    expect(s.store.detail(t.key).history).toHaveLength(2);
    expect(() => s.store.db.prepare('DELETE FROM events').run()).toThrow('append-only');
  });

  test('a failed action leaves nothing behind', () => {
    const t = s.todo(), seen: string[] = [];
    s.store.changes.on('event', e => seen.push(e.type));
    expect(() => s.store.atomically(() => { s.store.addComment('human', t.key, 'hi'); s.store.approve(t.key); })).toThrow();
    expect(s.store.ticket(t.key).comment_count).toBe(0);
    expect(seen).toEqual([]);
  });

  test('dragging puts a ticket above the one it was dropped on', () => {
    const [x, y, z] = [s.todo('x'), s.todo('y'), s.todo('z')];
    s.store.move(z.key, 'todo', y.id);
    expect(s.store.tickets({ status: ['todo'] }).tickets.map(t => t.title)).toEqual(['x', 'z', 'y']);
    s.store.move(x.key, 'todo');
    expect(s.store.tickets({ status: ['todo'] }).tickets.map(t => t.title)).toEqual(['z', 'y', 'x']);
  });

  test('parents cannot loop', () => {
    const x = s.todo(), y = s.todo('y', { parent: x.key });
    expect(() => s.store.updateTicket('human', x.key, { parent: y.key })).toThrow('ancestor');
  });

  test('attachments are copied in, and removed from disk when deleted', () => {
    const t = s.todo(), src = path.join(s.dir, 'log.txt');
    writeFileSync(src, 'hello');
    const f = s.store.attach(s.agent(), t.key, { path: src, filename: '../../evil name.txt' });
    expect(f).toMatchObject({ filename: 'evil name.txt', size: 5, mime: 'text/plain' });
    expect(f.stored_path!.startsWith(path.join(s.dir, 'attachments'))).toBe(true);
    s.store.deleteAttachment(f.id);
    expect(existsSync(f.stored_path!)).toBe(false);
  });
});

describe('agent names', () => {
  test('40 agents get 40 different names, evenly split, and then Ada 2 style names', () => {
    const agents = Array.from({ length: 41 }, () => s.store.registerAgent({}));
    expect(new Set(agents.map(a => a.name)).size).toBe(41);
    const women = new Set(people.filter(p => p.pool === 'women').map(p => p.full));
    for (let i = 0; i < 40; i += 2) expect(agents.slice(i, i + 2).filter(a => women.has(a.full_name))).toHaveLength(1);
    expect(agents[40]!.name).toMatch(/^\p{L}+ 2$/u);
    const same = agents.filter(a => a.initials === agents[40]!.initials);
    expect(new Set(same.map(a => a.color)).size).toBe(2);
  });

  test('the pool has no repeated first names or initials', () => {
    expect(people).toHaveLength(40);
    expect(new Set(people.map(p => p.initials)).size).toBe(40);
    expect(() => parseNames('Matt One\nMatt Two')).toThrow('must be unique');
  });

  test('a returning agent never shares a name with a newer one', () => {
    const old = s.store.registerAgent({});
    s.clock.ms += 25 * 3600_000;
    for (let i = 0; i < 40; i++) s.store.registerAgent({});
    expect(s.store.agents().filter(a => a.name === old.name)).toHaveLength(2);
    expect(s.store.touch(old.id).name).toBe(`${old.name} 2`);
  });

  test('a name is kept while its agent still holds a ticket', () => {
    const a = s.store.registerAgent({}), t = s.todo();
    s.store.claim(a.id, { ticket: t.key });
    s.clock.ms += 99 * 3600_000;
    expect(Array.from({ length: 39 }, () => s.store.registerAgent({}).name)).not.toContain(a.name);
  });
});

test('updates cover my tickets and mentions, once each', () => {
  const a = s.agent(), b = s.agent(), mine = s.todo(), other = s.todo('other');
  s.store.claim(a, { ticket: mine.key });
  s.store.updatesFor(a);
  s.store.addComment(b, mine.key, 'On yours');
  s.store.addComment(b, other.key, 'Nothing to do with you');
  s.store.addComment(b, other.key, `Hey @${s.store.agent(a).name}, look`);
  s.store.addComment(a, mine.key, 'My own');
  const { updates } = s.store.updatesFor(a);
  expect(updates.map(e => e.ticket_key)).toEqual([mine.key, other.key]);
  expect(updates[1]!.data.mentions).toEqual([a]);
  expect(s.store.updatesFor(a).updates).toEqual([]);
});
