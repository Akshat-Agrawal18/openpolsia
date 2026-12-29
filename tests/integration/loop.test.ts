import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.ts';
import { createRuntime, type Runtime } from '../../src/runtime.ts';
import { MockProvider, ScriptedProvider, type ChatResponse } from '../../src/core/llm.ts';
import { runTask } from '../../src/agents/runner.ts';
import { startApp } from '../../src/app.ts';

function makeRuntime(provider = new MockProvider()): { runtime: Runtime; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'polsia-it-'));
  const config = loadConfig(root);
  config.llm.mode = 'mock';
  config.llm.quietHours.enabled = false; // results must not depend on the time of day
  config.autonomy.tickMs = 20;
  config.watchdog.sampleMs = 20;
  config.autonomy.maxConcurrentAgents = 2;
  config.watchdog.reserveBytes = 1; // tests must not be throttled by the host's free RAM
  config.watchdog.cpuPausePercent = 100; // nor by a busy CI machine
  const runtime = createRuntime({ config, provider });
  return { runtime, root };
}

async function drain(runtime: Runtime, maxTicks = 300): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    await runtime.orchestrator.tick();
    if (runtime.orchestrator.inFlightCount > 0) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      continue;
    }
    const counts = runtime.queue.counts();
    if (counts.queued === 0 && counts.running === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

// Longer than a site section allows, so the demo copy has to trim it.
const IDEA = 'A service that turns cardboard boxes into flat-pack furniture kits for students' + ' and their flatmates'.repeat(60);

test('loop: one idea becomes a plan, goals and specialist tasks', async () => {
  const { runtime } = makeRuntime();
  const company = runtime.store.create({ idea: IDEA, name: 'Cardboard Kit Co', mission: IDEA });
  await drain(runtime);

  const plan = runtime.store.plan(company.id);
  assert.ok(plan, 'CEO must persist a plan');
  assert.ok(plan.version >= 1);
  const goals = runtime.store.goals(company.id);
  assert.ok(goals.length >= 1, 'plan must create goals');
  assert.ok(goals[0].target_value !== null, 'goals must carry a measurable target');

  const tasks = runtime.queue.list({ companyId: company.id });
  const titles = tasks.map((task) => task.title);
  assert.ok(titles.some((title) => /site/i.test(title)), 'engineer work should be queued: ' + titles.join(', '));

  const events = runtime.events.recent({ companyId: company.id, limit: 200 });
  assert.ok(events.some((event) => event.type === 'plan.created'));
  assert.ok(events.some((event) => event.type === 'tasks.created'));

  // The Engineer really wrote a site, and the Marketer really wrote copy.
  // The CEO renames the company during planning, so discover the slug from disk.
  const siteDirs = fs
    .readdirSync(runtime.config.paths.sitesDir)
    .filter((name) => fs.statSync(path.join(runtime.config.paths.sitesDir, name)).isDirectory());
  assert.equal(siteDirs.length, 1, 'exactly one site directory: ' + siteDirs.join(', '));
  const slug = siteDirs[0];
  assert.match(slug, /^[a-z0-9-]+$/);
  const html = fs.readFileSync(path.join(runtime.config.paths.sitesDir, slug, 'index.html'), 'utf8');
  const currentName = runtime.store.active()!.name;
  assert.ok(html.includes(currentName), 'site mentions the current company name: ' + currentName);
  assert.match(html, /<title>/);
  assert.ok(html.includes(IDEA.slice(0, 80)), 'demo site reflects the typed idea');

  const deployments = runtime.db.prepare('SELECT * FROM deployments').all() as Array<{ url: string }>;
  assert.ok(deployments.length >= 1, 'engineer must record a deployment');
  assert.ok(deployments[0].url.includes('/sites/' + slug + '/'));
  const contentFiles = fs.readdirSync(runtime.config.paths.contentDir);
  assert.ok(contentFiles.length >= 1, 'marketer must write a content draft');

  // The mock agent never asks to spend money, so nothing may appear in the queue.
  assert.equal(runtime.approvals.pendingCount(), 0);
  runtime.close();
});

test('self-scaling: a met goal is verified, then the next goal is set and decomposed', async () => {
  const { runtime } = makeRuntime();
  const company = runtime.store.create({ idea: IDEA, name: 'Scale Co', mission: IDEA });
  await drain(runtime);

  // Simulate the Engineer's HTTP verification succeeding once the server runs.
  runtime.store.recordMetric(company.id, 'site_live', 1, 'engineer');

  for (let cycle = 0; cycle < 12; cycle++) {
    await drain(runtime, 120);
    const goals = runtime.store.goals(company.id);
    if (goals.some((goal) => goal.status === 'met') && goals.some((goal) => goal.status === 'open' && goal.seq > 1)) break;
  }

  const goals = runtime.store.goals(company.id);
  const met = goals.filter((goal) => goal.status === 'met');
  const open = goals.filter((goal) => goal.status === 'open');

  assert.ok(met.length >= 1, 'the first goal must be marked met: ' + JSON.stringify(goals.map((g) => [g.title, g.status])));
  assert.ok(open.length >= 1, 'the CEO must set the next goal');
  assert.ok(open[0].seq > met[0].seq, 'the new goal follows the met one');
  assert.ok(goals.length < 10, 'goal creation stays bounded');

  const events = runtime.events.recent({ companyId: company.id, limit: 400 });
  assert.ok(events.some((event) => event.type === 'goal.met'), 'the completion is recorded');
  assert.ok(
    events.some((event) => event.type === 'goal.created') || events.some((event) => event.type === 'plan.created'),
    'a next goal or a re-plan is recorded',
  );
  runtime.close();
});

test('recovery: a task whose lease expired is picked up again after a restart', async () => {
  const { runtime } = makeRuntime();
  const company = runtime.store.create({ idea: IDEA, name: 'Recovery Co', mission: IDEA });
  const task = runtime.queue.enqueue({
    companyId: company.id,
    agent: 'ceo',
    kind: 'plan',
    title: 'Create the company plan from the idea',
    description: 'Plan it',
  });
  const claimed = runtime.queue.claim(-1);
  assert.equal(claimed?.id, task.id, 'simulated worker grabbed the task then died');

  await runtime.orchestrator.tick();
  const after = runtime.queue.get(task.id);
  assert.ok(after);
  assert.notEqual(after.status, 'running', 'a stale lease must never stay running');
  assert.equal(after.attempts, 1);
  assert.ok(new Date(after.next_run_at).getTime() > Date.now(), 'requeued with a backoff');
  runtime.close();
});

function toolCall(name: string, args: Record<string, unknown>): ChatResponse {
  return {
    content: null,
    toolCalls: [{ id: 'call_' + name, name, arguments: JSON.stringify(args) }],
    usage: { inputTokens: 20, outputTokens: 10 },
    model: 'scripted',
    provider: 'mock',
  };
}

function final(status: 'done' | 'blocked' | 'needs_approval', summary: string): ChatResponse {
  return {
    content: JSON.stringify({ status, summary, details: 'scripted' }),
    toolCalls: [],
    usage: { inputTokens: 5, outputTokens: 5 },
    model: 'scripted',
    provider: 'mock',
  };
}

function runnerDeps(runtime: Runtime, provider: ScriptedProvider) {
  return {
    config: runtime.config,
    db: runtime.db,
    store: runtime.store,
    queue: runtime.queue,
    events: runtime.events,
    registry: runtime.registry,
    provider,
    approvals: runtime.approvals,
    guard: runtime.guard,
    signal: new AbortController().signal,
  };
}

const SPEND_ARGS = {
  kind: 'domain',
  title: 'Register a .com domain',
  description: 'A short memorable domain',
  costAmount: 12,
  costCurrency: 'USD',
  recurring: true,
  reason: 'Trust and memorability for the launch',
  alternatives: 'Free subdomain on the local host, or a free-tier Pages URL',
};

test('money gate: a spending tool pauses only its own task and files an approval', async () => {
  const { runtime } = makeRuntime();
  const company = runtime.store.create({ idea: IDEA, name: 'Spend Co', mission: IDEA });

  const other = runtime.queue.enqueue({
    companyId: company.id,
    agent: 'analyst',
    kind: 'review',
    title: 'Keep working',
    description: 'Unrelated work',
    priority: 10,
  });

  const task = runtime.queue.enqueue({
    companyId: company.id,
    agent: 'engineer',
    kind: 'buy-domain',
    title: 'Buy a domain',
    description: 'Needs money',
    priority: 50,
  });
  const claimed = runtime.queue.claim(60);
  assert.equal(claimed?.id, task.id);

  const provider = new ScriptedProvider([toolCall('spend.request', SPEND_ARGS)]);
  const outcome = await runTask(claimed!, runnerDeps(runtime, provider));
  assert.equal(outcome.status, 'needs_approval');

  const stored = runtime.queue.get(task.id);
  assert.equal(stored?.status, 'awaiting_approval');
  assert.ok(stored?.approval_id);
  assert.equal(runtime.approvals.pendingCount(), 1);

  const pending = runtime.approvals.list('pending')[0];
  assert.equal(pending.cost_amount, 12);
  assert.match(pending.alternatives ?? '', /Free subdomain/);

  // Everything else keeps running.
  assert.equal(runtime.queue.get(other.id)?.status, 'queued');
  runtime.close();
});

test('money gate: an operator approval unblocks exactly one execution', async () => {
  const { runtime } = makeRuntime();
  const company = runtime.store.create({ idea: IDEA, name: 'Approve Co', mission: IDEA });
  const task = runtime.queue.enqueue({
    companyId: company.id,
    agent: 'engineer',
    kind: 'buy-domain',
    title: 'Buy a domain',
    description: 'Needs money',
  });
  const first = runtime.queue.claim(60)!;
  await runTask(first, runnerDeps(runtime, new ScriptedProvider([toolCall('spend.request', SPEND_ARGS)])));

  const approval = runtime.approvals.list('pending')[0];
  runtime.approvals.decide(approval.id, 'approved', 'go ahead');
  runtime.queue.requeueNow(task.id, { resetAttempts: true });
  const second = runtime.queue.claim(60)!;
  assert.equal(second.approval_id, approval.id);

  const provider = new ScriptedProvider([toolCall('spend.request', SPEND_ARGS), final('done', 'Domain approved and recorded')]);
  const outcome = await runTask(second, runnerDeps(runtime, provider));
  assert.match(JSON.stringify(provider.calls[0].messages), /APPROVED_SPEND/, 'the model is told what to redeem');
  assert.equal(outcome.status, 'done');
  assert.equal(runtime.queue.get(task.id)?.status, 'done');

  const after = runtime.approvals.get(approval.id);
  assert.ok(after?.token_used_at, 'the approval must be consumed exactly once');

  // A retry cannot reuse the approval; a new request is required.
  const third = runtime.queue.enqueue({
    companyId: company.id,
    agent: 'engineer',
    kind: 'buy-domain-2',
    title: 'Buy another domain',
    description: 'Needs money again',
  });
  const claimed = runtime.queue.claim(60)!;
  assert.equal(claimed.id, third.id);
  const reused = await runTask(
    claimed,
    runnerDeps(runtime, new ScriptedProvider([toolCall('spend.request', SPEND_ARGS)])),
  );
  assert.equal(reused.status, 'needs_approval');
  assert.equal(runtime.approvals.pendingCount(), 1);
  runtime.close();
});

test('http: dashboard state, CSRF enforcement and company creation', async () => {
  const { runtime } = makeRuntime();
  const app = await startApp(runtime, { port: 0 });
  try {
    let response = await fetch(app.url + '/api/state');
    assert.equal(response.status, 200);
    const initial = (await response.json()) as { company: unknown; app: { name: string } };
    assert.equal(initial.company, null);
    assert.equal(initial.app.name, 'OpenPolsia');

    response = await fetch(app.url + '/api/company', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idea: 'A subscription box for beginner plant owners' }),
    });
    assert.equal(response.status, 403, 'mutations without a CSRF token are rejected');

    response = await fetch(app.url + '/api/company', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': app.token },
      body: JSON.stringify({ idea: 'A subscription box for beginner plant owners' }),
    });
    assert.equal(response.status, 201);

    response = await fetch(app.url + '/api/state');
    const state = (await response.json()) as { company: { idea: string } };
    assert.match(state.company.idea, /subscription box/);

    response = await fetch(app.url + '/');
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /OpenPolsia/);
    assert.match(html, /csrf-token/);
  } finally {
    await app.close();
    runtime.close();
  }
});

test('http: decisions are final, running tasks cannot be re-run, sites cannot script', async () => {
  const { runtime } = makeRuntime();
  const company = runtime.store.create({ idea: IDEA, name: 'Http Co', mission: IDEA });
  const app = await startApp(runtime, { port: 0 });
  try {
    const port = new URL(app.url).port;
    const post = (route: string, origin = 'http://localhost:' + port) =>
      fetch(app.url + route, { method: 'POST', headers: { 'x-csrf-token': app.token, origin } });

    const approval = runtime.approvals.request({ companyId: company.id, taskId: null, agent: 'ceo', ...SPEND_ARGS } as never);
    const route = '/api/approvals/' + approval.id;
    assert.equal((await post(route + '/reject', 'http://127.0.0.1:1')).status, 403, 'other local apps are cross-origin');
    assert.equal((await post(route + '/reject')).status, 200, 'the localhost dashboard is same-origin');
    assert.equal((await post(route + '/approve')).status, 409);

    runtime.queue.enqueue({ companyId: company.id, agent: 'ceo', kind: 'plan', title: 'Plan it', description: 'd' });
    const running = runtime.queue.claim(60)!;
    assert.equal((await post('/api/tasks/' + running.id + '/run-now')).status, 409);

    for (const slug of ['aa', 'aabb']) {
      fs.mkdirSync(path.join(runtime.config.paths.sitesDir, slug), { recursive: true });
      fs.writeFileSync(path.join(runtime.config.paths.sitesDir, slug, 'index.html'), slug);
    }
    const site = await fetch(app.url + '/sites/aa/');
    assert.match(site.headers.get('content-security-policy') ?? '', /script-src 'none'/);
    // The dashboard previews the site in a frame of its own, so it may frame it; nobody else may.
    assert.match(site.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/);
    assert.equal((await fetch(app.url + '/sites/aa/..%2faabb/index.html')).status, 403);
  } finally {
    await app.close();
    runtime.close();
  }
});

test('http: a written draft can be read, and nothing outside the drafts folder', async () => {
  const { runtime } = makeRuntime();
  const app = await startApp(runtime, { port: 0 });
  try {
    fs.writeFileSync(path.join(runtime.config.paths.contentDir, 'launch-post.md'), '# Hello\n');
    fs.writeFileSync(path.join(runtime.config.paths.workspaceDir, 'private.md'), 'not a draft\n');
    let response = await fetch(app.url + '/api/content/launch-post.md');
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { text: string }).text, '# Hello\n');
    for (const name of ['missing.md', '..%2Fprivate.md', '.env', '..%5Cprivate.md']) {
      response = await fetch(app.url + '/api/content/' + name);
      assert.equal(response.status, 404, name);
    }
  } finally {
    await app.close();
    runtime.close();
  }
});

test('abort: an interrupted model call requeues the task without burning an attempt', async () => {
  const { runtime } = makeRuntime();
  const company = runtime.store.create({ idea: IDEA, name: 'Abort Co', mission: IDEA });
  runtime.queue.enqueue({ companyId: company.id, agent: 'ceo', kind: 'plan', title: 'Plan it', description: 'd' });
  const task = runtime.queue.claim(60)!;
  const abort = new AbortController();
  const provider = new ScriptedProvider([
    () => {
      abort.abort();
      throw new Error('Model call aborted');
    },
  ]);
  const outcome = await runTask(task, { ...runnerDeps(runtime, provider), signal: abort.signal });
  assert.equal(outcome.status, 'aborted');
  assert.equal(runtime.queue.get(task.id)?.status, 'queued');
  assert.equal(runtime.queue.get(task.id)?.attempts, 0);
  runtime.close();
});

test('recovery: work still in flight is not requeued when a slow call outlives its lease', async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  class SlowProvider extends MockProvider {
    async chat(): Promise<ChatResponse> {
      await gate;
      return final('done', 'Finished slowly');
    }
  }
  const { runtime } = makeRuntime(new SlowProvider());
  runtime.store.create({ idea: IDEA, name: 'Slow Co', mission: IDEA });
  await runtime.orchestrator.tick();
  const [task] = runtime.queue.list({ status: 'running' });
  runtime.db.prepare('UPDATE tasks SET lease_until = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', task.id);
  await runtime.orchestrator.tick();
  assert.equal(runtime.queue.get(task.id)?.status, 'running');
  release();
  await runtime.orchestrator.stop();
  runtime.close();
});

test('money gate: malformed spend arguments are a tool error, not a task crash', async () => {
  const { runtime } = makeRuntime();
  const result = await runtime.registry.invoke('spend.request', { ...SPEND_ARGS, costAmount: '12' }, { agent: 'ceo' } as never);
  assert.equal(result.ok, false);
  assert.match(result.summary, /finite number/);
  runtime.close();
});

test('http: a paused task whose run has not finished cannot be started a second time', async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  class SlowProvider extends MockProvider {
    async chat(): Promise<ChatResponse> {
      await gate;
      return final('done', 'Finished slowly');
    }
  }
  const { runtime } = makeRuntime(new SlowProvider());
  runtime.store.create({ idea: IDEA, name: 'Twice Co', mission: IDEA });
  const app = await startApp(runtime, { port: 0 });
  try {
    await runtime.orchestrator.tick();
    const [task] = runtime.queue.list({ status: 'running' });
    const post = (action: string) =>
      fetch(app.url + '/api/tasks/' + task.id + '/' + action, { method: 'POST', headers: { 'x-csrf-token': app.token } });
    assert.equal((await post('pause')).status, 200);
    assert.equal((await post('run-now')).status, 409);
    assert.equal(runtime.queue.get(task.id)?.status, 'paused');
  } finally {
    release();
    await runtime.orchestrator.stop();
    await app.close();
    runtime.close();
  }
});

test('http: the address a provider sends the browser back to connects the account', async () => {
  const realFetch = globalThis.fetch;
  // Stands in for Google. The runtime takes this reference when it is built.
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      return Response.json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
    }
    if (url.includes('/userinfo')) return Response.json({ email: 'me@example.com', sub: '1' });
    return realFetch(input, init);
  }) as typeof fetch;
  const { runtime } = makeRuntime();
  runtime.config.integrations.google = { clientId: 'id', clientSecret: 'secret' };
  const app = await startApp(runtime, { port: 0 });
  try {
    const sent = new URL(runtime.integrations.start('google').url).searchParams;
    const back = sent.get('redirect_uri') + '?code=abc&state=' + sent.get('state');
    const response = await realFetch(back);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /me@example\.com/);
    assert.equal(runtime.integrations.status('google').connected, true);
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
    runtime.close();
  }
});
