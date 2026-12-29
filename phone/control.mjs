// The laptop page: shows the square to scan and the connected phones. Never published to Tailscale.
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { laptopPage, qrSvg } from './pages.mjs';

const same = (a, b) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function createControl({ app, key, phones, publisher, running }) {
  let adding = false;
  let count = phones.list().length;

  async function state() {
    const list = phones.list();
    if (list.length > count) adding = false; // the new phone arrived
    count = list.length;
    const tailscale = publisher.state();
    let pair = null;
    if (tailscale.step === 'ready' && publisher.url() && (adding || !list.length)) {
      const code = phones.code();
      const link = `${publisher.url()}/_phone/pair#${code}`;
      pair = { link, code: `${code.slice(0, 4)}-${code.slice(4)}`, address: publisher.url().replace('https://', ''), svg: qrSvg(link) };
    } else phones.cancel();
    return { name: app.name, tailscale, running: await running(), pair, phones: list };
  }

  const server = createServer((req, res) => {
    void (async () => {
      const send = (status, type, body) => {
        res.writeHead(status, {
          'content-type': `${type}; charset=utf-8`,
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
          'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
        });
        res.end(body);
      };
      const { port } = server.address();
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return send(403, 'text/plain', 'Wrong address.');
      const url = new URL(req.url, 'http://laptop');
      if (req.method === 'GET' && url.pathname === '/') {
        if (!same(url.searchParams.get('k') || '', key)) return send(403, 'text/plain', 'Open this page using the link printed by the phone link window.');
        return send(200, 'text/html', laptopPage(app));
      }
      if (!same(String(req.headers['x-link-key'] || ''), key)) return send(403, 'application/json', '{}');
      if (req.method === 'POST') {
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 1000) return send(413, 'application/json', '{}'); }
        if (url.pathname === '/add') adding = true;
        else if (url.pathname === '/remove') { phones.remove(String(JSON.parse(body || '{}').id)); count = phones.list().length; }
        else return send(404, 'application/json', '{}');
      } else if (url.pathname !== '/state') return send(404, 'application/json', '{}');
      return send(200, 'application/json', JSON.stringify(await state()));
    })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  return server;
}
