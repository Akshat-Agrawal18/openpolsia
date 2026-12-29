// The three small web pages: the laptop screen with the square to scan, the phone's "Open the app" page,
// and plain messages. No frameworks, nothing loaded from the internet.
import qrcode from './vendor/qrcode.mjs';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const shell = (app, body, extra = '') => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>${esc(app.name)} on your phone</title>
<style>
:root{--paper:${app.colors.paper};--ink:${app.colors.ink};--accent:${app.colors.accent};--card:#fff;--soft:#5a6080}
@media(prefers-color-scheme:dark){:root{--paper:#12142b;--ink:#eef0fb;--card:#1e2145;--soft:#a9aecb}}
*{box-sizing:border-box;margin:0}
body{font:18px/1.45 system-ui,sans-serif;background:var(--paper);color:var(--ink);min-height:100vh;display:grid;place-items:center;padding:20px}
main{width:min(460px,100%);background:var(--card);border-radius:28px;padding:28px;text-align:center;display:grid;gap:16px;justify-items:center}
h1{font-size:1.6rem;line-height:1.15;text-wrap:balance}p{color:var(--soft)}
.go,button{font:inherit;font-weight:700;border:0;border-radius:999px;cursor:pointer}
.go{background:var(--accent);color:#fff;text-decoration:none;padding:16px 28px;font-size:1.2rem;display:block}
button{background:color-mix(in srgb,var(--accent) 14%,transparent);color:var(--ink);padding:12px 22px;min-height:48px;font-size:1rem}
.qr{width:min(280px,100%);border-radius:18px;background:#fff;padding:14px}.qr svg{display:block;width:100%;height:auto}
.code{font:700 1.5rem ui-monospace,monospace;letter-spacing:.12em;color:var(--ink)}
ul{list-style:none;padding:0;width:100%;text-align:left;display:grid;gap:8px}
li{display:flex;gap:10px;align-items:center;justify-content:space-between}
.dot{width:32px;height:32px;border-radius:50%;background:#d99a00;color:#fff;font-weight:700;font-style:normal;font-size:1rem;display:grid;place-items:center;flex:none}
.ok .dot{background:#1c9b5b}.ok .dot.n{font-size:0}.ok .dot.n::after{content:"\\2713";font-size:1.1rem}
li{background:var(--paper);border-radius:16px;padding:10px 12px}
li span.t{flex:1}a{color:var(--accent);font-weight:700}[hidden]{display:none!important}
.box{display:grid;gap:12px;justify-items:center;width:100%}
.tick{width:72px;height:72px;border-radius:50%;background:#1c9b5b;color:#fff;font-size:2.4rem;display:grid;place-items:center}
</style><main>${body}</main>${extra}`;

export const messagePage = (app, title, text) => shell(app, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`);

// Opened by the phone's camera after scanning. The code stays after the # and is never sent to a server by this page.
export const pairPage = (app) => shell(app, `
<h1 id="h">Almost there</h1>
<p id="p">Tap the button to connect the app.</p>
<a class="go" id="go" href="#">Open ${esc(app.name)}</a>`, `<script>
const go = document.getElementById('go');
if (location.search.includes('need')) {
  document.getElementById('h').textContent = 'Install the app first';
  document.getElementById('p').textContent = 'Then scan the square on your laptop again.';
  go.hidden = true;
}
const code = encodeURIComponent(location.hash.slice(1));
go.href = 'intent://pair?u=' + encodeURIComponent(location.origin) + '&c=' + code
  + '#Intent;scheme=${app.scheme};package=${app.androidPackage};S.browser_fallback_url='
  + encodeURIComponent(location.origin + '/_phone/pair?need=app') + ';end';
</script>`);

export function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -2 ${n + 4} ${n + 4}" shape-rendering="crispEdges" role="img" aria-label="Square to scan"><rect x="-2" y="-2" width="${n + 4}" height="${n + 4}" fill="#fff"/><path fill="#000" d="${d}"/></svg>`;
}

export const laptopPage = (app) => shell(app, `
<h1>${esc(app.name)} on your phone</h1>
<ul>
  <li id="ts"><i class="dot n">1</i><span class="t">Checking Tailscale…</span></li>
  <li id="ap"><i class="dot n">2</i><span class="t">Checking ${esc(app.name)}…</span></li>
  <li id="ph"><i class="dot n">3</i><span class="t">Connect your phone</span></li>
</ul>
<div id="done" class="box" hidden><div class="tick">&#10003;</div><p>Your phone is ready. Open the app any time.</p></div>
<div id="pair" class="box" hidden>
  <p>Point your phone's camera at this square.</p>
  <div class="qr" id="qr"></div>
  <p>Typing it instead?<br><span id="addr"></span><br>Code <span class="code" id="code"></span></p>
</div>
<ul id="phones"></ul>
<button id="add" hidden>Add another phone</button>
<p><small>Keep this laptop on and plugged in, with the lid open.</small></p>`, `<script>
const key = new URLSearchParams(location.search).get('k');
const $ = (id) => document.getElementById(id);
const call = (path, body) => fetch(path, { method: body ? 'POST' : 'GET', headers: { 'x-link-key': key }, body: body && JSON.stringify(body) }).then((r) => r.json());
function row(el, ok, text, link) {
  el.className = ok ? 'ok' : '';
  const t = el.querySelector('.t');
  t.textContent = text;
  if (link) { const a = document.createElement('a'); a.href = link[1]; a.textContent = ' ' + link[0]; a.target = '_blank'; a.rel = 'noreferrer'; t.append(a); }
}
let shown = '';
async function refresh() {
  let s;
  try { s = await call('/state'); } catch { row($('ts'), false, 'The phone link was closed. Start it again.'); return; }
  const t = s.tailscale;
  if (t.step === 'ready') row($('ts'), true, 'Private connection is on');
  else if (t.step === 'missing') row($('ts'), false, 'Install Tailscale on this laptop and sign in.', ['Get it', 'https://tailscale.com/download']);
  else if (t.step === 'https') row($('ts'), false, 'One click needed, once:', ['Turn on the secure link', t.link]);
  else if (t.step === 'error') row($('ts'), false, 'Tailscale said: ' + t.detail);
  else row($('ts'), false, 'Turn Tailscale on and sign in.');
  row($('ap'), s.running, s.running ? s.name + ' is running' : 'Waiting for ' + s.name + ' to start');
  $('pair').hidden = !s.pair;
  const ready = s.phones.length > 0;
  row($('ph'), ready, ready ? 'Phone connected' : 'Connect your phone');
  $('done').hidden = !ready || Boolean(s.pair);
  if (s.pair && shown !== s.pair.link) { shown = s.pair.link; $('qr').innerHTML = s.pair.svg; $('code').textContent = s.pair.code; $('addr').textContent = s.pair.address; }
  $('add').hidden = Boolean(s.pair) || t.step !== 'ready';
  const list = JSON.stringify(s.phones);
  if ($('phones').dataset.v !== list) {
    $('phones').dataset.v = list;
    $('phones').replaceChildren(...s.phones.map((p) => {
      const li = document.createElement('li'); li.className = 'ok';
      const dot = document.createElement('i'); dot.className = 'dot n';
      const name = document.createElement('span'); name.className = 't'; name.textContent = p.name + ' is connected';
      const no = document.createElement('button'); no.textContent = 'Remove'; no.onclick = () => call('/remove', { id: p.id }).then(refresh);
      li.append(dot, name, no); return li;
    }));
  }
}
$('add').onclick = () => call('/add', {}).then(refresh);
refresh(); setInterval(refresh, 2000);
</script>`);
