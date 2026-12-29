import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadNames } from '../src/core/names.ts';
import { Store } from '../src/core/store.ts';

export const people = loadNames(path.resolve(import.meta.dirname, '../names.txt'));

export function setup(source: 'empty' | 'jira' = 'empty') {
  const dir = mkdtempSync(path.join(tmpdir(), 'tickets-'));
  const clock = { ms: Date.parse('2027-01-01T09:00:00Z') };
  const store = new Store(dir, people, () => new Date(clock.ms));
  const project = store.createProject({ key: 'APP', name: 'App', source });
  const agent = () => store.registerAgent({ role: 'dev', model: 'test' }).id;
  const todo = (title = 'Work', f = {}) => store.createTicket('human', project.id, { title, ...f }, 'todo');
  return { dir, clock, store, project, agent, todo, done: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
export const work = { work_summary: 'Changed it', testing_notes: 'Ran the tests' };
