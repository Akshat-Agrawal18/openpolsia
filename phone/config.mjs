// The only file that differs between OpenPolsia and Agent Notebook.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The port OpenPolsia itself would pick: the environment, then .env, then .env.local.
function port() {
  if (Number(process.env.PORT)) return Number(process.env.PORT);
  for (const file of ['.env', '.env.local']) {
    try {
      const found = /^\s*PORT\s*=\s*["']?(\d+)/m.exec(readFileSync(join(root, file), 'utf8'));
      if (found) return Number(found[1]);
    } catch { /* no such file */ }
  }
  return 4319;
}

export default {
  id: 'openpolsia',
  name: 'OpenPolsia',
  scheme: 'openpolsia-phone', // matches the Android app
  androidPackage: 'app.openpolsia.phone',
  colors: { paper: '#e9f1ff', ink: '#1a2151', accent: '#2a50d8' },
  controlPort: 4400, // the laptop page, this computer only
  localPort: 4401, // what Tailscale forwards to
  tailnetPort: 8443, // what the phone connects to
  home: join('.openpolsia-phone'), // under your user folder: paired phones
  // Where the app listens right now, and any header it needs.
  upstream: () => ({ port: port(), headers: {} }),
  // How to start the app when it isn't running.
  start: { args: [join('scripts', 'start.mjs')], cwd: root, env: {} },
  // Things that only work on the laptop.
  refuse: (method, path) => (method === 'POST' && /^\/api\/integrations\/[a-z]+\/connect$/.test(path)
    ? 'Connect accounts on your laptop. After that your phone can use them too.'
    : null),
  // Files that never change can stay on the phone.
  keep: (path) => path.startsWith('/assets/fonts/'),
};
