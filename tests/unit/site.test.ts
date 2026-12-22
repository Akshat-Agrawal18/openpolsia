import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { loadConfig } from '../../src/core/config.ts';
import { createRuntime, type Runtime } from '../../src/runtime.ts';
import { startApp } from '../../src/app.ts';
import { createZip } from '../../src/integrations/zip.ts';
import { createNetlifyDeployer } from '../../src/integrations/deploy.ts';
import type { ToolContext } from '../../src/tools/registry.ts';

function makeRuntime(): Runtime {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'polsia-site-'));
  const config = loadConfig(root);
  config.llm.mode = 'mock';
  config.server.port = 4319;
  const runtime = createRuntime({ config });
  runtime.store.create({ idea: 'A tool for students who take handwritten notes', name: 'Cardboard Kit Co', mission: 'm' });
  return runtime;
}

function context(runtime: Runtime, agent: string): ToolContext {
  const company = runtime.store.active();
  if (!company) throw new Error('no company');
  return {
    config: runtime.config,
    db: runtime.db,
    store: runtime.store,
    queue: runtime.queue,
    events: runtime.events,
    approvals: runtime.approvals,
    guard: runtime.guard,
    companyId: company.id,
    goalId: null,
    taskId: 'task_site_test',
    agent,
    runId: 'run_site_test',
    approvalId: null,
    integrations: runtime.integrations,
    ledger: runtime.ledger,
    rate: runtime.rate,
    signal: new AbortController().signal,
    http: fetch,
  };
}

const BUILD_ARGS = {
  headline: 'Turn handwritten notes into a study plan that sticks',
  subheadline: 'Paste your notes and get spaced-repetition cards scheduled for the right days.',
  sections: [
    { heading: 'The problem', body: 'Re-reading notes feels productive and is one of the weakest ways to remember.' },
    { heading: 'What it does', body: 'It turns notes into atomic questions and schedules each one on a forgetting curve.' },
  ],
  cta: 'Get early access',
};

test('site.build writes a self-contained page and refuses to escape the sites dir', async () => {
  const runtime = makeRuntime();
  const ctx = context(runtime, 'engineer');

  const result = await runtime.registry.invoke('site.build', { ...BUILD_ARGS, slug: '../evil' }, ctx);
  assert.equal(result.ok, true);
  const slug = (result.data as { slug: string }).slug;
  assert.equal(slug, 'evil', 'slugify neutralises traversal');

  const dir = path.join(runtime.config.paths.sitesDir, slug);
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(dir, 'styles.css'), 'utf8');
  assert.match(html, /Turn handwritten notes into a study plan that sticks/);
  assert.match(html, /Get early access/);
  assert.match(css, /--accent/);
  assert.ok(!fs.existsSync(path.join(runtime.config.paths.sitesDir, '..', 'evil')));
  runtime.close();
});

test('site.verify reports failure honestly when nothing is serving, then success with the server', async () => {
  const runtime = makeRuntime();
  const ctx = context(runtime, 'engineer');
  await runtime.registry.invoke('site.build', BUILD_ARGS, ctx);

  const offline = await runtime.registry.invoke('site.verify', {}, ctx);
  assert.equal(offline.ok, false, 'no server -> not verified');
  const offlineData = offline.data as { checks: Array<{ name: string; ok: boolean }> };
  assert.ok(offlineData.checks.some((check) => check.name === 'index.html exists' && check.ok));
  assert.ok(offlineData.checks.some((check) => check.name === 'served over HTTP' && !check.ok));

  const app = await startApp(runtime, { port: 0 });
  try {
    const online = await runtime.registry.invoke('site.verify', {}, ctx);
    assert.equal(online.ok, true, JSON.stringify(online.data));
    const data = online.data as { served: boolean; url: string };
    assert.equal(data.served, true);
    assert.match(data.url, /^http:\/\/127\.0\.0\.1:\d+\/sites\/cardboard-kit-co\//);
  } finally {
    await app.close();
    runtime.close();
  }
});

test('site.deploy: local deployment is recorded once per identical build', async () => {
  const runtime = makeRuntime();
  const ctx = context(runtime, 'engineer');
  await runtime.registry.invoke('site.build', BUILD_ARGS, ctx);

  const first = await runtime.registry.invoke('site.deploy', { provider: 'local' }, ctx);
  assert.equal(first.ok, true);
  const second = await runtime.registry.invoke('site.deploy', { provider: 'local' }, ctx);
  assert.equal(second.ok, true);
  assert.equal((second.data as { reused?: boolean }).reused, true);

  const rows = runtime.db.prepare('SELECT * FROM deployments').all() as Array<{ url: string; provider: string }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, 'local');
  assert.match(rows[0].url, /\/sites\/cardboard-kit-co\//);
  runtime.close();
});

test('site.deploy: netlify without a token is refused with the exact missing setting', async () => {
  const runtime = makeRuntime();
  const ctx = context(runtime, 'engineer');
  await runtime.registry.invoke('site.build', BUILD_ARGS, ctx);
  const result = await runtime.registry.invoke('site.deploy', { provider: 'netlify' }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.summary, /NETLIFY_AUTH_TOKEN/);
  const rows = runtime.db.prepare('SELECT * FROM deployments').all();
  assert.equal(rows.length, 0, 'nothing is recorded as deployed');
  runtime.close();
});

test('content.draft writes markdown to workspace/content', async () => {
  const runtime = makeRuntime();
  const ctx = context(runtime, 'marketer');
  const result = await runtime.registry.invoke(
    'content.draft',
    { kind: 'launch-post', title: 'Launch note', body: 'A concrete, honest paragraph about the launch and who it is for.' },
    ctx,
  );
  assert.equal(result.ok, true);
  const file = (result.data as { file: string }).file;
  assert.ok(fs.existsSync(file));
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /title: "Launch note"/);
  assert.match(text, /kind: launch-post/);
  runtime.close();
});

test('zip: a store-only archive has a valid signature and entries', () => {
  const zip = createZip([
    { path: 'index.html', data: Buffer.from('<h1>hi</h1>') },
    { path: 'styles.css', data: Buffer.from('body{}') },
  ]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const eocdOffset = zip.length - 22;
  assert.equal(zip.readUInt32LE(eocdOffset), 0x06054b50);
  const entryCount = zip.readUInt16LE(eocdOffset + 10);
  assert.equal(entryCount, 2);
  const centralOffset = zip.readUInt32LE(eocdOffset + 16);
  assert.equal(zip.readUInt32LE(centralOffset), 0x02014b50);
});

test('netlify deployer sends the documented create-site then zip-deploy flow', async () => {
  const requests: Array<{ method: string; url: string; body: Buffer; contentType: string }> = [];
  const fake = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body: Buffer.concat(chunks),
        contentType: String(req.headers['content-type'] ?? ''),
      });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/v1/sites') {
        res.end(JSON.stringify({ id: 'site_1', name: 'openpolsia-cardboard-kit-co', ssl_url: 'https://cardboard.netlify.app' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/sites/site_1/deploys') {
        res.end(JSON.stringify({ id: 'dep_1', state: 'uploaded', deploy_ssl_url: 'https://dep1--cardboard.netlify.app' }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', () => resolve()));
  const address = fake.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    const deployer = createNetlifyDeployer({
      token: 'test-token',
      http: fetch,
      baseUrl: 'http://127.0.0.1:' + port + '/api/v1',
    });
    const result = await deployer.deploy({
      slug: 'cardboard-kit-co',
      companyName: 'Cardboard Kit Co',
      files: [{ path: 'index.html', data: Buffer.from('<h1>hi</h1>') }],
    });
    assert.equal(result.url, 'https://dep1--cardboard.netlify.app');
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, '/api/v1/sites');
    assert.equal(requests[1].contentType, 'application/zip');
    assert.equal(requests[1].body.readUInt32LE(0), 0x04034b50, 'body is a zip');
    assert.match(requests[0].body.toString('utf8'), /openpolsia-cardboard-kit-co/);
  } finally {
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  }
});

test('site.build neutralises a hostile ctaHref', async () => {
  const runtime = makeRuntime();
  for (const ctaHref of ['"><script>alert(1)</script>', 'javascript:alert(1)']) {
    const result = await runtime.registry.invoke('site.build', { ...BUILD_ARGS, ctaHref }, context(runtime, 'engineer'));
    assert.equal(result.ok, true);
    const html = fs.readFileSync(path.join((result.data as { path: string }).path, 'index.html'), 'utf8');
    assert.doesNotMatch(html, /<script|href="javascript:/);
  }
  runtime.close();
});
