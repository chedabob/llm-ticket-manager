import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { loadNames } from '../core/names.ts';
import { Store } from '../core/store.ts';
import { createApp } from './app.ts';

const root = path.resolve(import.meta.dirname, '../..');
const port = Number(process.env.PORT ?? 4400);
const host = process.env.HOST ?? '127.0.0.1';
const openToNetwork = !['127.0.0.1', 'localhost'].includes(host);
const dataDir = process.env.TICKETS_DATA ?? path.join(root, 'data');

const store = new Store(dataDir, loadNames(path.join(root, 'names.txt')));
const server = serve({ fetch: createApp(store, path.join(root, 'dist'), openToNetwork).fetch, port, hostname: host }, () => {
  console.log(`Ticket board:  http://127.0.0.1:${port}
For agents:    claude mcp add --transport http --scope user tickets http://127.0.0.1:${port}/mcp
Data folder:   ${dataDir}`);
  if (openToNetwork) {
    const addresses = Object.values(networkInterfaces()).flat().filter(a => a?.family === 'IPv4' && !a.internal).map(a => `http://${a!.address}:${port}`);
    console.log(`On the network: ${addresses.join('  ')}\nThere is no login: anyone on the network can use the board and, through the agent tools, read this computer's files.`);
  }
});
server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Is the board already running? To use another: PORT=4401 npm start` : e);
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
  server.close();
  if ('closeAllConnections' in server) server.closeAllConnections();
  store.close();
  process.exit(0);
});
