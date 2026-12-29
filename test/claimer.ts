// Run as its own process by the claim race test: node claimer.ts <data folder> <agent> <ticket> <start time>
import { people } from './helpers.ts';
import { Store } from '../src/core/store.ts';
const [dir, agent, ticket, at] = process.argv.slice(2);
const store = new Store(dir!, people);
while (Date.now() < Number(at));
try { store.claim(agent!, { ticket }); console.log('won'); } catch (e: any) { console.log(e.status === 409 ? 'lost' : `error: ${e.message}`); }
