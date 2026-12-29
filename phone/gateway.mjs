// The door the phone comes through: checks the phone, then passes the request to the app on this computer.
import { createServer, request } from 'node:http';
import { createGzip } from 'node:zlib';
import { messagePage, pairPage } from './pages.mjs';

const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect']);
// Never passed on to the app: the phone's secret and anything that says where the request came from.
const PRIVATE = /^(cookie|host|origin|referer|forwarded|x-forwarded-.*|tailscale-.*)$/;
const SQUEEZE = /^(text\/|application\/(javascript|json)|image\/svg)/;

const cookie = (header, name) => new RegExp(`(?:^|;\\s*)${name}=([\\w-]+)`).exec(header || '')?.[1];

function send(res, status, type, body) {
  res.writeHead(status, {
    'content-type': `${type}; charset=utf-8`,
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}
const json = (res, status, body) => send(res, status, 'application/json', JSON.stringify(body));

async function smallJson(req) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 1000) return null;
  }
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * @param app       the per-project config
 * @param phones    the pairing store
 * @param publicUrl () => the address the phone uses (https://laptop.tailnet.ts.net:8443), or null
 */
export function createGateway({ app, phones, publicUrl }) {
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => { if (res.headersSent) res.destroy(); else json(res, 500, { error: 'Something went wrong on the laptop.' }); });
  });
  server.requestTimeout = 0; // a big upload over mobile data can take a while

  async function handle(req, res) {
    const { port } = server.address();
    const local = [`127.0.0.1:${port}`, `localhost:${port}`];
    const outside = publicUrl() ? new URL(publicUrl()) : null;
    const hosts = new Set(local);
    if (outside) hosts.add(outside.host.toLowerCase());
    if (!hosts.has(String(req.headers.host).toLowerCase()) || !req.url.startsWith('/')) return json(res, 403, { error: 'Wrong address.' });

    const from = req.headers.origin;
    const path = req.url.split('?')[0];

    if (path === '/_phone/claim' && req.method === 'POST') {
      // Only the app asks for this. Web pages always send an Origin, so they are turned away.
      if (from) return json(res, 403, { error: 'Not from a web page.' });
      const body = await smallJson(req);
      const token = body && phones.claim(body.code, body.name);
      if (!token) return json(res, 403, { error: 'That code is wrong or too old. Use the one on your laptop now.' });
      return json(res, 200, { token, cookie: `${app.id}_phone`, name: app.name });
    }
    if (path === '/_phone/pair' && req.method === 'GET') return send(res, 200, 'text/html', pairPage(app));

    if (!phones.check(cookie(req.headers.cookie, `${app.id}_phone`))) {
      return send(res, 401, 'text/html', messagePage(app, 'This phone is not connected', 'Open the laptop page and scan the square again.'));
    }

    // Changes must come from our own pages, never from another site or port.
    const origins = new Set(local.map((h) => `http://${h}`));
    if (outside) origins.add(outside.origin.toLowerCase());
    const changes = req.method !== 'GET' && req.method !== 'HEAD';
    if (from ? !origins.has(from.toLowerCase()) : changes) return json(res, 403, { error: 'Not allowed from there.' });

    // Read the path the same way the app will.
    let route;
    try { route = decodeURIComponent(new URL(req.url, 'http://app').pathname); } catch { return json(res, 400, { error: 'Bad address.' }); }
    const no = app.refuse?.(req.method, route);
    if (no) return json(res, 403, { error: 'laptop_only', message: no });
    return forward(req, res, route);
  }

  function forward(req, res, route) {
    const down = () => send(res, 502, 'text/html', messagePage(app, `${app.name} is not running`, `Start ${app.name} on your laptop, then try again.`));
    const up = app.upstream();
    if (!up) return down();
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) if (!HOP.has(key) && !PRIVATE.test(key)) headers[key] = value;
    Object.assign(headers, up.headers, { host: `127.0.0.1:${up.port}` });
    if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked'; // keep the body framed
    if (req.headers.origin) headers.origin = `http://127.0.0.1:${up.port}`;

    const out = request({ host: '127.0.0.1', port: up.port, method: req.method, path: req.url, headers, agent: false }, (back) => {
      const head = {};
      for (const [key, value] of Object.entries(back.headers)) if (!HOP.has(key)) head[key] = value;
      if (head.location) head.location = head.location.replace(/^https?:\/\/(127\.0\.0\.1|localhost):\d+/, '') || '/';
      if (app.keep?.(route) && back.statusCode === 200) head['cache-control'] = 'private, max-age=31536000, immutable';

      // Squeeze text for mobile data, unless the app already did. Live streams (one line at a time) are left alone.
      const squeeze = back.statusCode === 200 && !head['content-encoding'] && SQUEEZE.test(head['content-type'] || '')
        && !/ndjson|event-stream/.test(head['content-type'] || '') && /\bgzip\b/.test(req.headers['accept-encoding'] || '')
        && !(Number(head['content-length']) < 1400);
      if (squeeze) {
        delete head['content-length'];
        head['content-encoding'] = 'gzip';
        head.vary = 'accept-encoding';
      }
      res.writeHead(back.statusCode, head);
      res.flushHeaders();
      back.on('error', () => res.destroy());
      if (squeeze) back.pipe(createGzip()).pipe(res);
      else back.pipe(res);
    });
    out.on('error', () => { if (res.headersSent) res.destroy(); else down(); });
    // Phone went away or pressed Stop: stop the work on the laptop too.
    res.on('close', () => { if (!res.writableFinished) out.destroy(); });
    req.pipe(out);
  }

  return server;
}
