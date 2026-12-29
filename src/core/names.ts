import { readFileSync } from 'node:fs';

export interface Person { full: string; first: string; initials: string; pool: string }

// Chosen to stay apart with red-green colour blindness as well as without, most distinct first. The app's own blue is left out.
export const COLORS = ['#3d2a02', '#a0902a', '#78a5ef', '#280183', '#835865', '#a7c5a0', '#7b208e', '#a9819b', '#1b2e4c', '#adca20', '#965200'];

export function parseNames(text: string): Person[] {
  const people: Person[] = [];
  let pool = 'all';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const group = /^\[(.+)\]$/.exec(line);
    if (group) { pool = group[1]!; continue; }
    const words = line.split(/\s+/);
    const first = words[0]!;
    const clash = people.find(p => p.first.toLowerCase() === first.toLowerCase());
    if (clash) throw new Error(`names.txt: "${line}" and "${clash.full}" share the first name ${first}. First names must be unique.`);
    people.push({ full: line, first, pool, initials: words.slice(0, 2).map(w => [...w][0]!.toUpperCase()).join('') });
  }
  if (!people.length) throw new Error('names.txt has no names in it.');
  return people;
}

export const loadNames = (file: string) => parseNames(readFileSync(file, 'utf8'));
