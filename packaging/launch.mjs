// What the installed OpenPolsia icon runs: start the app if needed, then open it in the browser.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const app = path.resolve(import.meta.dirname, '..');
// Your data lives outside the installed app, so updating or uninstalling never touches it.
const home = process.env.OPENPOLSIA_HOME || (
  process.platform === 'win32' ? path.join(process.env.APPDATA || homedir(), 'OpenPolsia')
  : process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support', 'OpenPolsia')
  : path.join(process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'), 'openpolsia'));
mkdirSync(home, { recursive: true, mode: 0o700 });
process.env.OPENPOLSIA_HOME = home;

const { loadConfig } = await import(pathToFileURL(path.join(app, 'src', 'core', 'config.ts')).href);
const { host, port } = loadConfig(home).server;
const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
const running = async () => {
  try {
    return (await (await fetch(url, { signal: AbortSignal.timeout(500) })).text()).includes('<title>OpenPolsia</title>');
  } catch {
    return false;
  }
};
const openBrowser = () => {
  console.log(`\n  OpenPolsia is ready: ${url}\n  Close this window to stop it.\n`);
  if (process.env.NO_OPEN) return;
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
};

process.title = 'OpenPolsia - close this window to stop';
if (await running()) {
  openBrowser();
} else {
  console.log('Starting OpenPolsia...');
  import(pathToFileURL(path.join(app, 'scripts', 'start.mjs')).href);
  for (let i = 0; i < 300; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (await running()) {
      openBrowser();
      break;
    }
  }
}
