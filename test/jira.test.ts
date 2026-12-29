import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { toMarkdown } from '../src/jira/markup.ts';
import { parseDate, parseExport } from '../src/jira/parse.ts';
import { setup, work } from './helpers.ts';

const HEADER = ['Summary', 'Issue key', 'Issue id', 'Issue Type', 'Status', 'Project key', 'Project name', 'Priority', 'Resolution', 'Assignee', 'Assignee Id', 'Reporter', 'Reporter Id', 'Created', 'Updated',
  'Resolved', 'Due date', 'Labels', 'Labels', 'Description', 'Outward issue link (Blocks)', 'Inward issue link (Blocks)', 'Outward issue link (Relates)', 'Attachment', 'Custom field (Rank)', 'Custom field (Team colour)', 'Sprint', 'Comment', 'Comment', 'Parent key', 'Status Category'];
type Row = Record<string, string | string[]>;
const base: Row = { 'Issue Type': 'Task', Status: 'To Do', 'Status Category': 'To Do', 'Project key': 'WEB', 'Project name': 'Website', Priority: 'Medium', Reporter: 'Sam Lee', 'Reporter Id': '712020:aa-bb', Created: '25/Dec/26 7:24 PM', Updated: '26/Dec/26 12:05 AM' };
const one: Row = { ...base, Summary: 'Fix login, "again"', 'Issue key': 'WEB-1', 'Issue id': '101', 'Issue Type': 'Bug', Priority: 'High', Labels: ['auth', 'web'], Description: 'It is *broken*;\n{{x}}', 'Custom field (Rank)': '0|b:', 'Custom field (Team colour)': 'blue',
  Comment: ['25/Dec/26 8:00 PM;712020:aa-bb;First; with *semicolons*'], Attachment: ['25/Dec/26 8:00 PM;zz;a;b.png;https://site.example/rest/api/3/attachment/content/7'], 'Outward issue link (Blocks)': 'WEB-2', Sprint: '1.0' };
const two: Row = { ...base, Summary: 'Second', 'Issue key': 'WEB-2', 'Issue id': '102', 'Issue Type': 'Story', 'Inward issue link (Blocks)': 'WEB-1', 'Parent key': 'WEB-3', 'Custom field (Rank)': '0|a:', 'Due date': '01/Feb/27 12:00 AM' };
const three: Row = { ...base, Summary: 'Epic', 'Issue key': 'WEB-3', 'Issue id': '103', 'Issue Type': 'Epic', Status: 'Doing', 'Status Category': 'In Progress', 'Outward issue link (Relates)': 'OPS-9' };

const csv = (...rows: Row[]) => '\uFEFF' + [HEADER, ...rows.map(r => {
  const used: Record<string, number> = {};
  return HEADER.map(h => { const n = used[h] = (used[h] ?? -1) + 1, v = r[h]; return (Array.isArray(v) ? v[n] : n ? '' : v) ?? ''; });
})].map(r => r.map(v => `"${v.replaceAll('"', '""')}"`).join(',')).join('\n');
const read = (...rows: Row[]) => parseExport([{ name: 'export.csv', text: csv(...rows) }]);

let s: ReturnType<typeof setup>;
const load = (...rows: Row[]) => { const x = read(...rows), p = s.store.jira.preview(x); return s.store.jira.import(x, { types: Object.fromEntries(p.types.map(t => [t.name, t.to])), statuses: Object.fromEntries(p.statuses.map(t => [t.name, t.to])) }); };
const labels = (key: string) => s.store.detail(key).jira!.items.map(i => i.label);
const finish = (key: string) => { const a = s.agent(); s.store.claim(a, { ticket: key }); s.store.submit(a, key, work); s.store.approve(key); return a; };
beforeEach(() => { s = setup(); });
afterEach(() => s.done());

test('dates are read in this computer’s time zone', () => {
  expect(parseDate('25/Dec/26 7:24 PM')).toEqual(new Date(2026, 11, 25, 19, 24));
  expect(parseDate('26/Dec/26 12:05 AM')).toEqual(new Date(2026, 11, 26, 0, 5));
  expect(parseDate('2026-12-25 19:24')).toEqual(new Date(2026, 11, 25, 19, 24));
  expect(parseDate('soon')).toBeNull();
});

test('JIRA markup becomes Markdown', () => {
  const md = (t: string) => toMarkdown(t, id => id === '1:a' ? 'Sam' : undefined);
  expect(md('h2. Title\n*bold* and _soft_ and {{a_b*c}}')).toBe('## Title\n\n**bold** and *soft* and `a_b*c`');
  expect(md('* one\n** two\n# first')).toBe('- one\n   - two\n1. first');
  expect(md('{code:language=js}\nlet *a* = 1;\n{code}')).toBe('```js\nlet *a* = 1;\n```');
  expect(md('Ask [~accountid:1:a] at [the site|https://x.example/a_b_c]')).toBe('Ask @Sam at [the site](https://x.example/a_b_c)');
  expect(md('!shot one.png|width=20! {color:#ff0000}red{color}')).toBe('*(attachment: shot one.png)* red');
  expect(md('||A||B||\n|1|2|')).toBe('| A | B |\n| --- | --- |\n| 1 | 2 |');
  expect(md('2 * 3 * 4 and snake_case_name and https://x.example/_a_')).toBe('2 * 3 * 4 and snake_case_name and https://x.example/_a_');
});

describe('first import', () => {
  test('a preview changes nothing', () => {
    const p = s.store.jira.preview(read(one, two, three));
    expect(p).toMatchObject({ created: 3, projects: ['WEB'], comments: 1, attachments: 1 });
    expect(p.types).toContainEqual({ name: 'Epic', count: 1, to: 'task' });
    expect(p.statuses).toContainEqual({ name: 'Doing', count: 1, to: 'backlog' });
    expect(p.problems).toEqual(['WEB-3: its link "relates to OPS-9" was left out, because OPS-9 is not in the export.']);
    expect(s.store.projects()).toHaveLength(1);
  });

  test('everything arrives, and nothing is waiting to be copied back', () => {
    load(one, two, three);
    const t = s.store.detail('WEB-1');
    expect(t).toMatchObject({ title: 'Fix login, "again"', type: 'bug', priority: 'high', status: 'todo', labels: ['auth', 'web'], description: 'It is **broken**;\n`x`', jira_url: 'https://site.example/browse/WEB-1',
      comments: [{ body: 'First; with **semicolons**', jira_author: 'Sam Lee', kind: 'imported' }], attachments: [{ filename: 'a;b.png', stored_path: null }], links: [{ kind: 'blocks', key: 'WEB-2' }] });
    expect(t.jira!.raw['Custom field (Team colour)']).toEqual(['blue']);
    expect(t.jira!.raw.Labels).toEqual(['auth', 'web']);
    expect(t.jira!.fields!.sprints).toEqual(['1.0']);
    expect(s.store.ticket('WEB-2')).toMatchObject({ parent_key: 'WEB-3', open_blockers: ['WEB-1'], due_date: '2027-02-01' });
    expect(s.store.tickets({ project_id: t.project_id, status: ['todo'] }).tickets.map(x => x.key)).toEqual(['WEB-2', 'WEB-1']); // by rank
    for (const k of ['WEB-1', 'WEB-2', 'WEB-3']) expect(s.store.detail(k).jira!.items).toEqual([]);
  });

  test('columns that differ only by a capital letter are kept apart', () => {
    const x = parseExport([{ name: 'x', text: 'Summary,Issue key,Issue Type,Status,Custom field (Big Thing),Custom field (Big thing)\nHi,WEB-1,Task,To Do,one,two' }]);
    expect(x.issues[0]!.raw).toMatchObject({ 'Custom field (Big Thing)': ['one'], 'Custom field (Big thing)': ['two'] });
  });

  test('a file that is not an export, or a key already in use, is refused', () => {
    expect(() => s.store.jira.preview(parseExport([{ name: 'x.csv', text: 'a,b\n1,2' }]))).toThrow('no column named');
    expect(() => load({ ...one, 'Issue key': 'APP-1', 'Project key': 'APP' })).toThrow('started empty');
  });
});

describe('copying back', () => {
  test('the list holds exactly what changed, ticks reset when a value changes, and marking clears it', () => {
    load(one, two, three);
    const v = s.store.ticket('WEB-1').version;
    s.store.updateTicket('human', 'WEB-1', { title: 'Better title', labels: ['web', 'auth'] }, v); // same labels in another order
    finish('WEB-1');
    s.store.addComment('human', 'WEB-1', 'Tell the team');
    writeFileSync(path.join(s.dir, 'new.txt'), 'x');
    s.store.attach('human', 'WEB-1', { path: path.join(s.dir, 'new.txt'), filename: 'new.txt' });
    expect(labels('WEB-1')).toEqual(['Title', 'Work report, as a comment', 'New comment', 'New file', 'Status']);
    expect(s.store.ticket('WEB-1')).toMatchObject({ status: 'jira', jira_changes: 5 });

    const title = () => s.store.detail('WEB-1').jira!.items.find(i => i.label === 'Title')!;
    expect(title()).toMatchObject({ from: 'Fix login, "again"', to: 'Better title', ticked: false });
    s.store.jira.tick('WEB-1', title().id, true);
    expect(title().ticked).toBe(true);
    s.store.updateTicket('human', 'WEB-1', { title: 'Best title' });
    expect(title().ticked).toBe(false);

    expect(s.store.jira.markUpdated('WEB-1').status).toBe('done');
    expect(labels('WEB-1')).toEqual([]);
    expect(s.store.detail('WEB-1').jira!.synced_at).toBeTruthy();
  });

  test('a ticket created here needs its JIRA key first', () => {
    load(one, two, three);
    const p = s.store.project('WEB').id;
    const t = s.store.createTicket('human', p, { title: 'Brand new' }, 'todo');
    expect(t.key).toBe('WEB-L1');
    finish(t.key);
    expect(() => s.store.jira.markUpdated(t.key)).toThrow('Create this ticket in JIRA');
    expect(() => s.store.jira.setKey(t.key, 'WEB-2')).toThrow('already belongs');
    s.store.jira.setKey(t.key, 'web-50');
    s.store.jira.markUpdated(t.key);
    const r = load(one, two, three, { ...base, Summary: 'Brand new', 'Issue key': 'WEB-50', 'Issue id': '150' });
    expect(r.created).toBe(0);
    expect(s.store.ticket('WEB-L1')).toMatchObject({ jira_key: 'WEB-50', jira_url: 'https://site.example/browse/WEB-50' });
  });

  test('a file added for a JIRA attachment fills it in', () => {
    load(one, two, three);
    writeFileSync(path.join(s.dir, 'b.png'), 'x');
    s.store.attach('human', 'WEB-1', { path: path.join(s.dir, 'b.png'), filename: 'a;b.png' });
    expect(s.store.detail('WEB-1').attachments).toHaveLength(1);
    expect(s.store.detail('WEB-1').attachments[0]!.stored_path).toBeTruthy();
    expect(labels('WEB-1')).toEqual([]);
  });
});

describe('importing again', () => {
  test('the same file changes nothing', () => {
    load(one, two, three);
    expect(load(one, two, three)).toMatchObject({ created: 0, updated: 0, unchanged: 3, comments: 0, attachments: 0, conflicts: 0 });
  });

  test('JIRA’s changes come in, mine stay, and clashes are shown', () => {
    load(one, two, three);
    s.store.updateTicket('human', 'WEB-1', { title: 'Mine', priority: 'low' });
    const r = load({ ...one, Summary: 'Theirs', Description: 'New words', Comment: [...one.Comment as string[], '27/Dec/26 9:00 AM;712020:aa-bb;Second'] }, two, three);
    expect(r).toMatchObject({ updated: 1, unchanged: 2, conflicts: 1, comments: 1 });
    expect(s.store.ticket('WEB-1')).toMatchObject({ title: 'Mine', priority: 'low', description: 'New words', jira_conflict: true, comment_count: 2 });
    expect(s.store.detail('WEB-1').jira!.conflicts).toEqual([{ field: 'title', jira: 'Theirs', mine: 'Mine' }]);
    load({ ...one, Summary: 'Theirs', Description: 'New words' }, two, three);
    expect(s.store.ticket('WEB-1').jira_conflict).toBe(true);
    s.store.jira.resolve('WEB-1', 'title', 'jira');
    expect(s.store.ticket('WEB-1')).toMatchObject({ title: 'Theirs', jira_conflict: false });
    expect(labels('WEB-1')).toEqual(['Priority']);
  });

  test('a comment and a file I copied to JIRA do not come back twice', () => {
    load(one, two, three);
    finish('WEB-1');
    s.store.addComment('human', 'WEB-1', 'Looks **good**');
    writeFileSync(path.join(s.dir, 'new.txt'), 'x');
    s.store.attach('human', 'WEB-1', { path: path.join(s.dir, 'new.txt'), filename: 'new.txt' });
    s.store.jira.markUpdated('WEB-1');
    load({ ...one, Status: 'Done', 'Status Category': 'Done', Comment: [...one.Comment as string[], '27/Dec/26 9:00 AM;712020:aa-bb;Looks *good*'] , Attachment: ['27/Dec/26 9:00 AM;zz;new.txt;https://site.example/rest/api/3/attachment/content/8'] }, two, three);
    const t = s.store.detail('WEB-1');
    expect(t.comments.filter(c => c.body.includes('good'))).toHaveLength(1);
    expect(t.attachments.filter(a => a.filename === 'new.txt')).toHaveLength(1);
    expect(t).toMatchObject({ status: 'done' });
    expect(labels('WEB-1')).toEqual([]);
  });

  test('a ticket closed in JIRA is closed here, unless an agent is working on it', () => {
    load(one, two, three);
    s.store.claim(s.agent(), { ticket: 'WEB-1' });
    const closed = { Status: 'Done', 'Status Category': 'Done' };
    const r = load({ ...one, ...closed }, { ...two, ...closed }, three);
    expect(s.store.ticket('WEB-2').status).toBe('done');
    expect(s.store.ticket('WEB-1').status).toBe('in_progress');
    expect(r.problems.join()).toContain('WEB-1: JIRA moved it to "Done"');
  });

  test('links removed in JIRA go, links added here stay and are listed', () => {
    load(one, two, three);
    s.store.link('human', 'WEB-1', 'relates_to', 'WEB-3');
    load({ ...one, 'Outward issue link (Blocks)': '' }, { ...two, 'Inward issue link (Blocks)': '' }, three);
    expect(s.store.detail('WEB-1').links).toMatchObject([{ kind: 'relates_to', key: 'WEB-3' }]);
    expect(s.store.detail('WEB-1').jira!.items).toMatchObject([{ label: 'New link', to: 'relates to WEB-3' }]);
  });
});
