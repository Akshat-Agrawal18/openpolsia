import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
// @ts-ignore plain JavaScript modules
import app from '../../phone/config.mjs';
// @ts-ignore
import { startLink } from '../../phone/link.mjs';
// @ts-ignore
import { createPhones } from '../../phone/phones.mjs';
// @ts-ignore
import { createPublisher, portTaken } from '../../phone/tailscale.mjs';

const NAME = 'laptop.tail1234.ts.net';
const PUBLIC = `https://${NAME}:8443`;
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'phone-'));

/** A stand-in for the tailscale program. */
function fakeTailscale(over: Record<string, any> = {}) {
  const calls: string[][] = [];
  return {
    calls,
    run: async (args: string[]) => {
      calls.push(args);
      if (args[0] === 'status') {
        if (over.missing) throw Object.assign(new Error('no'), { code: 'ENOENT' });
        return JSON.stringify(over.status ?? { BackendState: 'Running', Self: { DNSName: NAME + '.' } });
      }
      return JSON.stringify(over.serve ?? {});
    },
    watch: async (args: string[], onText: (t: string) => void) => {
      calls.push(args);
      if (over.says) onText(over.says);
      return { done: Promise.resolve(over.code ?? 0), stop: () => {} };
    },
    runNow: (args: string[]) => calls.push(args),
  };
}

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: Buffer; text: string };
function call(port: number, url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method: options.method ?? 'GET', headers: options.headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode!, headers: res.headers, body, text: body.toString() });
      });
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

async function setup(t: import('node:test').TestContext, over: Record<string, any> = {}) {
  const seen: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  let aborted = false;
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url!, headers: req.headers, body });
      if (req.url === '/forever') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('{"n":1}\n');
        res.on('close', () => (aborted = true));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('hello '.repeat(500));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const upPort = (upstream.address() as { port: number }).port;
  const cli = fakeTailscale(over);
  const link = await startLink({
    app: { ...app, localPort: 0, controlPort: 0, upstream: () => ({ port: upPort, headers: { 'x-extra': 'from-laptop' } }) },
    home: tempDir(), cli, log: () => {}, everyMs: 60_000,
  });
  await link.first;
  t.after(() => {
    link.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  const host = `${NAME}:8443`;
  const state = async () => JSON.parse((await call(link.controlPort, '/state', { headers: { 'x-link-key': link.key } })).text);
  const pair = async () => {
    const { pair: shown } = await state();
    const reply = await call(link.localPort, '/_phone/claim', { method: 'POST', headers: { host }, body: JSON.stringify({ code: shown.code, name: 'Test phone' }) });
    return { host, cookie: `openpolsia_phone=${JSON.parse(reply.text).token}` };
  };
  return { link, cli, seen, pair, state, host, upPort, aborted: () => aborted };
}

test('phone: the square to scan leads to a paired phone', async (t) => {
  const { link, cli, pair, state, host } = await setup(t);
  assert.deepEqual(cli.calls.find((c) => c[0] === 'serve' && c[1] === '--bg'), ['serve', '--bg', '--https=8443', `http://127.0.0.1:${link.localPort}`]);
  const first = await state();
  assert.equal(first.tailscale.step, 'ready');
  assert.ok(first.pair.link.startsWith(`${PUBLIC}/_phone/pair#`));
  assert.match(first.pair.svg, /^<svg/);
  assert.equal((await call(link.localPort, '/_phone/pair', { headers: { host } })).status, 200);
  await pair();
  const after = await state();
  assert.equal(after.pair, null);
  assert.equal(after.phones[0].name, 'Test phone');
  link.close();
  assert.deepEqual(cli.calls.at(-1), ['serve', '--https=8443', 'off']);
});

test('phone: nothing gets through without a paired phone', async (t) => {
  const { link, seen, host, state } = await setup(t);
  assert.equal((await call(link.localPort, '/api/state', { headers: { host } })).status, 401);
  assert.equal((await call(link.localPort, '/', { headers: { host, cookie: 'openpolsia_phone=guess' } })).status, 401);
  assert.equal((await call(link.localPort, '/', { headers: { host: 'evil.example' } })).status, 403);
  // A web page cannot try codes, and five wrong guesses burn the code.
  const claim = (code: string, extra = {}) => call(link.localPort, '/_phone/claim', { method: 'POST', headers: { host, ...extra }, body: JSON.stringify({ code }) });
  const { pair } = await state();
  assert.equal((await claim(pair.code, { origin: PUBLIC })).status, 403);
  for (let i = 0; i < 5; i++) assert.equal((await claim('AAAAAAAA')).status, 403);
  assert.equal((await claim(pair.code)).status, 403);
  assert.equal(seen.length, 0);
  // The laptop page needs its key.
  assert.equal((await call(link.controlPort, '/state')).status, 403);
  assert.equal((await call(link.controlPort, '/?k=wrong')).status, 403);
});

test('phone: requests are passed on cleanly, and other sites cannot change anything', async (t) => {
  const { link, seen, pair, upPort } = await setup(t);
  const phone = await pair();
  const post = (origin?: string) => call(link.localPort, '/api/tick', {
    method: 'POST', body: '{}', headers: { ...phone, 'x-csrf-token': 'abc', ...(origin ? { origin } : {}) },
  });
  assert.equal((await post()).status, 403);
  assert.equal((await post('https://evil.example')).status, 403);
  assert.equal((await post(`https://${NAME}:8444`)).status, 403);
  assert.equal(seen.length, 0);
  assert.equal((await post(PUBLIC)).status, 200);
  const got = seen[0]!;
  assert.equal(got.headers.host, `127.0.0.1:${upPort}`);
  assert.equal(got.headers.origin, `http://127.0.0.1:${upPort}`);
  assert.equal(got.headers.cookie, undefined);
  assert.equal(got.headers['x-csrf-token'], 'abc');
  assert.equal(got.headers['x-extra'], 'from-laptop');

  const squeezed = await call(link.localPort, '/', { headers: { ...phone, 'accept-encoding': 'gzip' } });
  assert.equal(squeezed.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(squeezed.body).toString(), 'hello '.repeat(500));
  assert.ok(squeezed.body.length < 200);

  const connect = await call(link.localPort, '/api/integrations/google/connect', { method: 'POST', body: '{}', headers: { ...phone, origin: PUBLIC } });
  assert.equal(connect.status, 403);
  assert.match(connect.text, /on your laptop/);
});

test('phone: live answers arrive as they come, and leaving stops the work', async (t) => {
  const { link, pair, aborted } = await setup(t);
  const phone = await pair();
  await new Promise<void>((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: link.localPort, path: '/forever', headers: { ...phone, 'accept-encoding': 'gzip' }, agent: false }, (res) => {
      assert.equal(res.headers['content-encoding'], undefined);
      res.once('data', (first) => {
        assert.equal(String(first), '{"n":1}\n');
        req.destroy();
        resolve();
      });
    });
  });
  for (let i = 0; i < 100 && !aborted(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(aborted(), true);
});

test('phone: codes run out, secrets are stored only as hashes, phones can be removed', () => {
  const dir = tempDir();
  let time = 1000;
  const phones = createPhones(dir, () => time);
  const old = phones.code();
  time += 11 * 60_000;
  assert.equal(phones.claim(old, 'late'), null);
  const token = phones.claim(phones.code(), 'mine');
  assert.ok(phones.check(token));
  assert.ok(!fs.readFileSync(path.join(dir, 'phones.json'), 'utf8').includes(token));
  assert.ok(createPhones(dir).check(token), 'still paired after a restart');
  phones.remove(phones.list()[0].id);
  assert.ok(!phones.check(token));
});

test('phone: says what is missing in Tailscale, and never takes a port in use', async () => {
  const run = async (over: Record<string, any>) => {
    const cli = fakeTailscale(over);
    const publisher = createPublisher({ cli, tailnetPort: 8443, localPort: 4401 });
    await publisher.tick();
    return { publisher, cli };
  };
  assert.equal((await run({ missing: true })).publisher.state().step, 'missing');
  assert.equal((await run({ status: { BackendState: 'NeedsLogin' } })).publisher.state().step, 'off');
  const link = 'https://login.tailscale.com/f/serve?node=abc';
  assert.deepEqual((await run({ says: `Serve is not enabled. Visit:\n ${link}\n`, code: 1 })).publisher.state(), { step: 'https', link });
  const taken = { Web: { [`${NAME}:8443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } };
  const busy = await run({ serve: taken });
  assert.equal(busy.publisher.state().step, 'error');
  assert.ok(!busy.cli.calls.some((c) => c.includes('--bg')));
  assert.equal(portTaken(taken, NAME, 8443, 'http://127.0.0.1:3000'), false);
});
