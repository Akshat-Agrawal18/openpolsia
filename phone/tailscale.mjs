// Tailscale gives the phone a private, encrypted address for this laptop. Only your own devices can reach it.
// We only ever use `serve` (your devices only), never `funnel` (the public internet).
import { execFile, spawn, spawnSync } from 'node:child_process';

const PLACES = [process.env.TAILSCALE_BIN, 'tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

export function tailscaleCli(places = PLACES) {
  let bin = null;
  const exec = (file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15_000, windowsHide: true }, (error, stdout, stderr) => (error ? reject(Object.assign(error, { stderr })) : resolve(stdout)));
  });
  async function find() {
    for (const place of places.filter(Boolean)) {
      if (bin) break;
      try { await exec(place, ['version']); bin = place; } catch (e) { if (e.code !== 'ENOENT') bin = place; }
    }
    if (!bin) throw Object.assign(new Error('Tailscale is not installed.'), { code: 'ENOENT' });
    return bin;
  }
  return {
    run: async (args) => exec(await find(), args),
    // For commands that may wait for you to click a link.
    async watch(args, onText) {
      const child = spawn(await find(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const pipe of [child.stdout, child.stderr]) pipe.on('data', (d) => onText(String(d)));
      const done = new Promise((resolve) => { child.on('error', () => resolve(1)); child.on('close', resolve); });
      return { done, stop: () => child.kill() };
    },
    runNow(args) { if (bin) spawnSync(bin, args, { windowsHide: true, timeout: 10_000, stdio: 'ignore' }); },
  };
}

export async function readStatus(cli) {
  let status;
  try { status = JSON.parse(await cli.run(['status', '--json'])); } catch (e) { return { step: e.code === 'ENOENT' ? 'missing' : 'off' }; }
  const name = String(status.Self?.DNSName || '').replace(/\.$/, '');
  if (status.BackendState !== 'Running' || !name) return { step: 'off' };
  return { step: 'ready', name };
}

// True if something else is already published on this port.
export function portTaken(config, name, port, target) {
  const web = config?.Web?.[`${name}:${port}`];
  if (web) return web.Handlers?.['/']?.Proxy !== target;
  return Boolean(config?.TCP?.[port]);
}

/**
 * Keeps one private address pointing at the gateway. `state()` says what the person still has to do.
 */
export function createPublisher({ cli, tailnetPort, localPort, log = () => {} }) {
  const target = `http://127.0.0.1:${localPort}`;
  let state = { step: 'starting' };
  let url = null;
  let job = null;
  let lastSaid = '';
  const SWITCH_ON = /https:\/\/login\.tailscale\.com\/\S+/;

  async function tick() {
    if (job) return; // still waiting for the person to click the link
    const found = await readStatus(cli);
    if (found.step !== 'ready') { state = found; url = null; return; }
    const wanted = `https://${found.name}:${tailnetPort}`;
    if (url === wanted && state.step === 'ready') return;
    let config = {};
    try { config = JSON.parse((await cli.run(['serve', 'status', '--json'])) || '{}'); } catch { /* nothing published yet */ }
    if (portTaken(config, found.name, tailnetPort, target)) {
      state = { step: 'error', detail: `Port ${tailnetPort} is already used by something else in Tailscale.` };
      return;
    }
    url = wanted; // accept the phone as soon as Tailscale starts forwarding
    let said = '';
    job = await cli.watch(['serve', '--bg', `--https=${tailnetPort}`, target], (text) => {
      said += text;
      const link = SWITCH_ON.exec(said);
      if (link && state.link !== link[0]) { state = { step: 'https', link: link[0] }; log(`Turn on the secure link (once): ${link[0]}`); }
    });
    void job.done.then((code) => {
      job = null;
      if (said !== lastSaid && said.trim()) log(lastSaid = said);
      if (code === 0) { state = { step: 'ready' }; return; }
      url = null;
      const link = SWITCH_ON.exec(said);
      state = link ? { step: 'https', link: link[0] } : { step: 'error', detail: said.trim().split('\n').slice(-3).join(' ') || 'Tailscale refused.' };
    });
    await Promise.race([job.done, new Promise((r) => setTimeout(r, 3000))]);
  }

  return {
    tick,
    state: () => state,
    url: () => url,
    close() {
      job?.stop();
      if (url) cli.runNow(['serve', `--https=${tailnetPort}`, 'off']);
      url = null;
    },
  };
}
