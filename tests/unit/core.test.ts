import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GIB, computeBudget, freeMemory, loadConfig } from '../../src/core/config.ts';
import { openDatabase, closeDatabase, transaction } from '../../src/core/db.ts';
import { TaskQueue } from '../../src/core/queue.ts';
import { CompanyStore } from '../../src/core/company.ts';
import { ApprovalStore, SpendGuard } from '../../src/core/money.ts';
import { Watchdog } from '../../src/core/watchdog.ts';
import { extractJsonObject, redactSecrets, slugify, Semaphore } from '../../src/core/util.ts';
import type { ResourceSample } from '../../src/core/resources.ts';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'polsia-unit-'));
}

function baseConfig() {
  const dir = tempDir();
  const config = loadConfig(dir);
  config.watchdog.ramCapPercent = 40;
  config.watchdog.reserveBytes = 4 * GIB;
  config.autonomy.maxConcurrentAgents = 2;
  config.guards.spendHardLimitUsd = 100;
  return config;
}

test('budget: 40% cap and 4 GB reserve on a loaded 16 GB laptop', () => {
  const config = baseConfig();
  const budget = computeBudget(config, { totalBytes: 15.65 * GIB, freeBytes: 2.84 * GIB });

  assert.ok(Math.abs(budget.capBytes - 6.26 * GIB) < 0.01 * GIB);
  // cap wins over total-reserve here
  assert.ok(Math.abs(budget.budgetBytes - 6.26 * GIB) < 0.01 * GIB);
  // but the machine only has 2.84 GB free, so effective shrinks to free - 768 MB
  assert.ok(budget.effectiveBytes <= 2.84 * GIB - 700 * 1024 * 1024);
  assert.ok(budget.effectiveBytes >= 1.9 * GIB);
  assert.equal(budget.conservative, true);
  assert.equal(budget.concurrency, 1);
  assert.ok(budget.heapLimitMb > 256);
});

test('budget: reserve dominates when the cap exceeds total minus reserve', () => {
  const config = baseConfig();
  config.watchdog.ramCapPercent = 90;
  const budget = computeBudget(config, { totalBytes: 8 * GIB, freeBytes: 7 * GIB });
  assert.ok(Math.abs(budget.budgetBytes - 4 * GIB) < 1); // total - reserve
  assert.equal(budget.conservative, false);
  assert.ok(budget.concurrency >= 1);
});

test('budget: never drops below a usable floor', () => {
  const config = baseConfig();
  const budget = computeBudget(config, { totalBytes: 4 * GIB, freeBytes: 200 * 1024 * 1024 });
  assert.ok(budget.effectiveBytes >= 256 * 1024 * 1024);
  assert.ok(budget.heapLimitMb >= 256);
});

function sample(overrides: Partial<ResourceSample>): ResourceSample {
  const budget = 1 * GIB;
  return {
    at: new Date().toISOString(),
    rssBytes: 200 * 1024 * 1024,
    heapUsedBytes: 100 * 1024 * 1024,
    externalBytes: 10 * 1024 * 1024,
    systemFreeBytes: 8 * GIB,
    systemTotalBytes: 16 * GIB,
    cpuPercent: 5,
    budgetBytes: budget,
    ...overrides,
  };
}

test('watchdog: throttles after two bad samples and resumes after three good ones', () => {
  const watchdog = new Watchdog({
    ramCapPercent: 40,
    reserveBytes: 4 * GIB,
    cpuPausePercent: 75,
    triggerSamples: 2,
    resumeSamples: 3,
    sampleMs: 5000,
  });

  const first = watchdog.evaluate(sample({ rssBytes: 0.95 * GIB }));
  assert.equal(first.state, 'ok', 'one bad sample is not enough');
  const second = watchdog.evaluate(sample({ rssBytes: 0.95 * GIB }));
  assert.equal(second.state, 'throttled');
  assert.equal(second.canDispatch, false);
  assert.equal(second.transition?.from, 'ok');

  assert.equal(watchdog.evaluate(sample({})).state, 'throttled');
  assert.equal(watchdog.evaluate(sample({})).state, 'throttled');
  const resumed = watchdog.evaluate(sample({}));
  assert.equal(resumed.state, 'ok');
  assert.equal(resumed.transition?.to, 'ok');
});

test('watchdog: entering critical aborts immediately; CPU pressure throttles', () => {
  const watchdog = new Watchdog({
    ramCapPercent: 40,
    reserveBytes: 4 * GIB,
    cpuPausePercent: 75,
    triggerSamples: 2,
    resumeSamples: 2,
    sampleMs: 5000,
  });

  const critical = watchdog.evaluate(sample({ rssBytes: 1.2 * GIB }));
  assert.equal(critical.state, 'critical');
  assert.equal(critical.shouldAbort, true);
  assert.equal(critical.canDispatch, false);

  watchdog.reset();
  watchdog.evaluate(sample({ cpuPercent: 95 }));
  const throttled = watchdog.evaluate(sample({ cpuPercent: 95 }));
  assert.equal(throttled.state, 'throttled');
  assert.equal(throttled.shouldAbort, false);
});

test('watchdog: low system RAM below the reserve throttles', () => {
  const watchdog = new Watchdog({
    ramCapPercent: 40,
    reserveBytes: 4 * GIB,
    cpuPausePercent: 75,
    triggerSamples: 1,
    resumeSamples: 1,
    sampleMs: 5000,
  });
  const verdict = watchdog.evaluate(sample({ systemFreeBytes: 2 * GIB }));
  assert.equal(verdict.state, 'throttled');
  assert.ok(verdict.reasons.some((reason) => reason.includes('free RAM')));
});

test('queue: claims highest priority first, atomically and once', () => {
  const dir = tempDir();
  const db = openDatabase(path.join(dir, 'q.db'));
  const queue = new TaskQueue(db);
  const company = new CompanyStore(db).create({ idea: 'test idea here', name: 'Q Co', mission: 't' }).id;

  const low = queue.enqueue({
    companyId: company,
    agent: 'analyst',
    kind: 'review',
    title: 'low',
    description: 'low',
    priority: 1,
  });
  const high = queue.enqueue({
    companyId: company,
    agent: 'ceo',
    kind: 'plan',
    title: 'high',
    description: 'high',
    priority: 90,
  });

  const first = queue.claim(60);
  assert.equal(first?.id, high.id);
  const second = queue.claim(60);
  assert.equal(second?.id, low.id);
  assert.equal(queue.claim(60), null);

  queue.complete(high.id, { status: 'done' });
  assert.equal(queue.get(high.id)?.status, 'done');
  assert.equal(queue.counts(company).done, 1);

  db.close();
});

test('queue: an expired lease is requeued with a backoff and attempts recorded', () => {
  const dir = tempDir();
  const db = openDatabase(path.join(dir, 'lease.db'));
  const queue = new TaskQueue(db);
  const companyId = new CompanyStore(db).create({ idea: 'lease idea test', name: 'Lease Co', mission: 't' }).id;

  const task = queue.enqueue({
    companyId,
    agent: 'engineer',
    kind: 'build-site',
    title: 'build',
    description: 'build',
  });
  const claimed = queue.claim(-1);
  assert.equal(claimed?.id, task.id);
  assert.equal(queue.get(task.id)?.attempts, 1);

  const released = queue.releaseExpiredLeases();
  assert.equal(released.length, 1);
  const after = queue.get(task.id);
  assert.equal(after?.status, 'queued');
  assert.equal(after?.attempts, 1);
  assert.ok(new Date(after!.next_run_at).getTime() > Date.now());

  db.close();
});

test('queue: fails permanently once attempts are exhausted', () => {
  const dir = tempDir();
  const db = openDatabase(path.join(dir, 'fail.db'));
  const queue = new TaskQueue(db);
  const companyId = new CompanyStore(db).create({ idea: 'fail idea test', name: 'Fail Co', mission: 't' }).id;
  const task = queue.enqueue({
    companyId,
    agent: 'ceo',
    kind: 'plan',
    title: 't',
    description: 'd',
    maxAttempts: 1,
  });
  queue.claim(60);
  const status = queue.fail(task.id, 'model exploded');
  assert.equal(status, 'failed');
  assert.equal(queue.get(task.id)?.status, 'failed');
  db.close();
});

test('queue: sees only its own kind as pending', () => {
  const dir = tempDir();
  const db = openDatabase(path.join(dir, 'pending.db'));
  const queue = new TaskQueue(db);
  const store = new CompanyStore(db);
  const company = store.create({ idea: 'an idea for testing', name: 'Pending Co', mission: 't' });
  queue.enqueue({ companyId: company.id, agent: 'ceo', kind: 'plan', title: 'p', description: 'p' });
  assert.equal(queue.hasPending(company.id, ['plan']), true);
  assert.equal(queue.hasPending(company.id, ['review']), false);
  assert.equal(queue.hasPending('missing', ['plan']), false);
  db.close();
});

test('money: a spending action is refused, recorded and consumes exactly one approval', () => {
  const dir = tempDir();
  const db = openDatabase(path.join(dir, 'money.db'));
  const store = new ApprovalStore(db);
  const guard = new SpendGuard(store, {
    allowSpend: false,
    dailyEmailSendCap: 20,
    dailySocialPostCap: 5,
    emailReplyOnlyInThreads: true,
    spendHardLimitUsd: 100,
  });

  const intent = {
    companyId: 'co',
    taskId: 'task_1',
    agent: 'engineer',
    kind: 'domain' as const,
    title: 'Buy example.com',
    description: 'A short domain',
    costAmount: 12,
    costCurrency: 'USD',
    recurring: false,
    reason: 'A .com helps trust',
    alternatives: 'Use a free subdomain on the local host',
  };

  const refused = guard.authorize({ companyId: 'co', taskId: 'task_1', agent: 'engineer' }, intent);
  assert.equal(refused.allowed, false);
  assert.equal(store.pendingCount(), 1);

  const pending = store.list('pending')[0];
  store.decide(pending.id, 'approved', 'ok');
  const allowed = guard.authorize(
    { companyId: 'co', taskId: 'task_1', agent: 'engineer', approvalId: pending.id },
    intent,
  );
  assert.equal(allowed.allowed, true);

  const second = guard.authorize(
    { companyId: 'co', taskId: 'task_1', agent: 'engineer', approvalId: pending.id },
    intent,
  );
  assert.equal(second.allowed, false, 'approvals are single use');
  assert.equal(store.pendingCount(), 1, 'the reuse attempt files a fresh request');

  db.close();
});

test('money: approvals are bound to the task and the exact kind', () => {
  const dir = tempDir();
  const db = openDatabase(path.join(dir, 'money2.db'));
  const store = new ApprovalStore(db);
  const guard = new SpendGuard(store, {
    allowSpend: true,
    dailyEmailSendCap: 20,
    dailySocialPostCap: 5,
    emailReplyOnlyInThreads: true,
    spendHardLimitUsd: 100,
  });
  const base = {
    companyId: 'co',
    taskId: 'task_a',
    agent: 'marketer',
    kind: 'ad_spend' as const,
    title: 'Boost a post',
    description: 'Ad test',
    costAmount: 20,
    costCurrency: 'USD',
    recurring: false,
    reason: 'Reach',
    alternatives: 'Organic posting',
  };
  const first = guard.authorize({ companyId: 'co', taskId: 'task_a', agent: 'marketer' }, base);
  assert.equal(first.allowed, false, 'ALLOW_SPEND never bypasses the approval queue');
  const approval = store.list('pending')[0];
  store.decide(approval.id, 'approved', null);

  const wrongTask = guard.authorize(
    { companyId: 'co', taskId: 'task_b', agent: 'marketer', approvalId: approval.id },
    base,
  );
  assert.equal(wrongTask.allowed, false);

  const wrongKind = guard.authorize(
    { companyId: 'co', taskId: 'task_a', agent: 'marketer', approvalId: approval.id },
    { ...base, kind: 'subscription' },
  );
  assert.equal(wrongKind.allowed, false);

  const tooExpensive = guard.authorize(
    { companyId: 'co', taskId: 'task_a', agent: 'marketer', approvalId: approval.id },
    { ...base, costAmount: 50 },
  );
  assert.equal(tooExpensive.allowed, false);

  db.close();
});

test('money: out-of-policy amounts are refused without being queued', () => {
  const dir = tempDir();
  const db = openDatabase(path.join(dir, 'money3.db'));
  const store = new ApprovalStore(db);
  const guard = new SpendGuard(store, {
    allowSpend: false,
    dailyEmailSendCap: 20,
    dailySocialPostCap: 5,
    emailReplyOnlyInThreads: true,
    spendHardLimitUsd: 100,
  });
  const decision = guard.authorize(
    { companyId: 'co', taskId: null, agent: 'ceo' },
    {
      companyId: 'co',
      taskId: null,
      agent: 'ceo',
      kind: 'purchase',
      title: 'Buy a company',
      description: 'too much',
      costAmount: 5000,
      costCurrency: 'USD',
      recurring: false,
      reason: 'growth',
      alternatives: 'none',
    },
  );
  assert.equal(decision.allowed, false);
  assert.equal(store.pendingCount(), 0);
  db.close();
});

test('util: extracts JSON through prose and fences, redacts secrets, slugs safely', () => {
  assert.equal(extractJsonObject('{"a":1}'), '{"a":1}');
  assert.equal(extractJsonObject('Sure! {"a":{"b":2}} done'), '{"a":{"b":2}}');
  assert.equal(extractJsonObject('text \u0060\u0060\u0060json\n{"x":true}\n\u0060\u0060\u0060'), '{"x":true}');
  assert.equal(extractJsonObject('no json here'), null);
  assert.ok(!redactSecrets('Authorization: Bearer abcdefghijklmnop123456').includes('abcdefghijklmnop123456'));
  assert.ok(!redactSecrets('DEEPSEEK_API_KEY=sk-1234567890abcdef').includes('sk-1234567890abcdef'));
  assert.equal(slugify('Hello, World! 2'), 'hello-world-2');
});

test('semaphore: never exceeds its limit', async () => {
  const semaphore = new Semaphore(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      await semaphore.acquire();
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      semaphore.release();
    }),
  );
  assert.ok(peak <= 2, 'peak concurrency ' + peak);
});

test('db: transaction() rolls back when the callback throws', () => {
  const dir = tempDir();
  const db = openDatabase(path.join(dir, 'tx.db'));
  db.exec('CREATE TABLE t (a INTEGER)');
  assert.throws(() =>
    transaction(db, () => {
      db.prepare('INSERT INTO t VALUES (1)').run();
      throw new Error('nope');
    }),
  );
  const row = db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number };
  assert.equal(row.n, 0);
  closeDatabase(db);
});

test('free memory: stays within the machine total', (t) => {
  const free = freeMemory();
  t.diagnostic('freeMemory ' + Math.round(free / 1048576) + ' MB, os.freemem ' + Math.round(os.freemem() / 1048576) + ' MB');
  assert.ok(free > 0 && free <= os.totalmem());
});

test('money: an approval does not cover another currency or a recurring charge', () => {
  const db = openDatabase(path.join(tempDir(), 'money4.db'));
  const store = new ApprovalStore(db);
  const guard = new SpendGuard(store, baseConfig().guards);
  const intent = {
    companyId: 'co', taskId: 't', agent: 'ceo', kind: 'domain' as const, title: 'Domain', description: 'd',
    costAmount: 10, costCurrency: 'JPY', recurring: false, reason: 'why', alternatives: 'none',
  };
  const approval = store.request(intent);
  store.decide(approval.id, 'approved', null);
  const ctx = { companyId: 'co', taskId: 't', agent: 'ceo', approvalId: approval.id };
  assert.equal(guard.authorize(ctx, { ...intent, costCurrency: 'USD' }).allowed, false);
  assert.equal(guard.authorize(ctx, { ...intent, recurring: true }).allowed, false);
  assert.equal(guard.authorize(ctx, intent).allowed, true);
  db.close();
});

test('queue: a run that fails or defers cannot undo an operator pause', () => {
  const db = openDatabase(path.join(tempDir(), 'pause.db'));
  const company = new CompanyStore(db).create({ idea: 'idea', name: 'n', mission: 'm' });
  const queue = new TaskQueue(db);
  const task = queue.enqueue({ companyId: company.id, agent: 'ceo', kind: 'plan', title: 't', description: 'd' });
  queue.claim(60);
  queue.setStatus(task.id, 'paused');
  queue.fail(task.id, 'boom');
  queue.defer(task.id, new Date().toISOString());
  assert.equal(queue.get(task.id)?.status, 'paused');
  db.close();
});

test('money: an approval is bound to the title and description it was given for', () => {
  const db = openDatabase(path.join(tempDir(), 'money5.db'));
  const store = new ApprovalStore(db);
  const guard = new SpendGuard(store, baseConfig().guards);
  const intent = {
    companyId: 'co', taskId: 't', agent: 'ceo', kind: 'domain' as const, title: 'Buy a.com', description: 'one year',
    costAmount: 10, costCurrency: 'USD', recurring: false, reason: 'why', alternatives: 'none',
  };
  const approval = store.request(intent);
  store.decide(approval.id, 'approved', null);
  const ctx = { companyId: 'co', taskId: 't', agent: 'ceo', approvalId: approval.id };
  assert.equal(guard.authorize(ctx, { ...intent, title: 'Buy b.com' }).allowed, false);
  assert.equal(guard.authorize(ctx, { ...intent, description: 'ten years' }).allowed, false);
  assert.equal(guard.authorize(ctx, { ...intent, reason: 'reworded' }).allowed, true, 'a normal retry redeems');
  db.close();
});

test('dashboard: never claims spending is pre-approved', () => {
  const script = fs.readFileSync(new URL('../../src/dashboard/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(script, /pre-approved/);
});
