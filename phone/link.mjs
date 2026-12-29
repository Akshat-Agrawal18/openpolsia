#!/usr/bin/env node
// Lets the phone app reach this computer from anywhere, over your own private Tailscale network.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import app from './config.mjs';
import { keepAwake } from './awake.mjs';
import { createControl } from './control.mjs';
import { createGateway } from './gateway.mjs';
import { createPhones } from './phones.mjs';
import { createPublisher, tailscaleCli } from './tailscale.mjs';

const listening = (port) => new Promise((resolve) => {
  const socket = connect({ port, host: '127.0.0.1' });
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
});

const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});

export async function startLink({ app: config = app, home = join(homedir(), config.home), cli = tailscaleCli(), log = console.log, everyMs = 5000 } = {}) {
  const phones = createPhones(home);
  let publisher;
  const gateway = createGateway({ app: config, phones, publicUrl: () => publisher.url() });
  const localPort = await listen(gateway, config.localPort);
  publisher = createPublisher({ cli, tailnetPort: config.tailnetPort, localPort, log: (t) => log(t.trim()) });
  const running = async () => { const up = config.upstream(); return Boolean(up) && listening(up.port); };
  const key = randomBytes(18).toString('base64url');
  const control = createControl({ app: config, key, phones, publisher, running });
  const controlPort = await listen(control, config.controlPort);

  let timer = null;
  let closed = false;
  const loop = async () => {
    try { await publisher.tick(); } catch (e) { log(e.message); }
    if (!closed) timer = setTimeout(loop, everyMs);
  };
  const first = loop();

  return {
    page: `http://127.0.0.1:${controlPort}/?k=${key}`,
    key, localPort, controlPort, phones, publisher, running, first,
    close() {
      closed = true;
      clearTimeout(timer);
      publisher.close();
      for (const server of [gateway, control]) { server.closeAllConnections(); server.close(); }
    },
  };
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

async function main() {
  let link;
  try {
    link = await startLink();
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    console.log('The phone link is already running in another window.');
    process.exit(0); // drop anything that did start
  }
  let child = null;
  if (!(await link.running())) {
    console.log(`Starting ${app.name}…`);
    child = spawn(process.execPath, app.start.args, { cwd: app.start.cwd, env: { ...process.env, ...app.start.env }, stdio: 'inherit' });
    child.on('error', (e) => console.log(`${app.name} did not start: ${e.message}`));
  }
  keepAwake();
  const stop = () => {
    link.close();
    child?.kill('SIGINT');
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
  console.log(`\nPhone link is on. Set up your phone here:\n${link.page}\n\nClose this window to switch it off.\n`);
  if (!process.env.NO_OPEN) openBrowser(link.page);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
