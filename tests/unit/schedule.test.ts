import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.ts';
import {
  QuietHours,
  parseQuietHours,
  isQuietMinute,
  nextAllowedMinuteDate,
} from '../../src/core/schedule.ts';
import { DeepSeekProvider, LlmQuietHoursError } from '../../src/core/llm.ts';
import { runTask } from '../../src/agents/runner.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createRuntime } from '../../src/runtime.ts';

const WINDOWS = parseQuietHours('00:30-04:30,05:30-10:30');
const schedule = new QuietHours(WINDOWS);

function at(iso: string): Date {
  return new Date(iso);
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'polsia-quiet-'));
}

test('quiet hours: parses windows, formats labels, and can be disabled', () => {
  assert.equal(WINDOWS.enabled, true);
  assert.deepEqual(
    WINDOWS.windows.map((window) => window.label),
    ['00:30-04:30', '05:30-10:30'],
  );
  assert.equal(WINDOWS.windows[0].startMinute, 30);
  assert.equal(WINDOWS.windows[0].endMinute, 270);

  assert.deepEqual(parseQuietHours(''), { enabled: false, windows: [] });
  assert.deepEqual(parseQuietHours('off'), { enabled: false, windows: [] });
  assert.deepEqual(parseQuietHours('NONE'), { enabled: false, windows: [] });
  assert.throws(() => parseQuietHours('25:00-26:00'), /Invalid time/);
  assert.throws(() => parseQuietHours('00:30'), /expected HH:MM-HH:MM/);
  assert.throws(() => parseQuietHours('04:00-04:00'), /identical/);
  assert.throws(() => parseQuietHours('00:00-12:00,12:00-00:00'), /entire day/);
});

test('quiet hours: boundaries are start-inclusive and end-exclusive in UTC', () => {
  const cases: Array<[string, boolean]> = [
    ['2026-11-09T00:29:00Z', false],
    ['2026-11-09T00:30:00Z', true],
    ['2026-11-09T02:00:00Z', true],
    ['2026-11-09T04:29:59Z', true],
    ['2026-11-09T04:30:00Z', false],
    ['2026-11-09T05:29:00Z', false],
    ['2026-11-09T05:30:00Z', true],
    ['2026-11-09T10:29:00Z', true],
    ['2026-11-09T10:30:00Z', false],
    ['2026-11-09T12:00:00Z', false],
    ['2026-11-09T23:59:00Z', false],
  ];
  for (const [iso, expected] of cases) {
    assert.equal(schedule.isBlocked(at(iso)), expected, iso);
  }
});

test('quiet hours: next allowed time skips the window and handles the gap', () => {
  assert.equal(schedule.nextAllowedAt(at('2026-11-09T00:30:00Z')).toISOString(), '2026-11-09T04:30:00.000Z');
  assert.equal(schedule.nextAllowedAt(at('2026-11-09T02:15:00Z')).toISOString(), '2026-11-09T04:30:00.000Z');
  assert.equal(schedule.nextAllowedAt(at('2026-11-09T05:45:00Z')).toISOString(), '2026-11-09T10:30:00.000Z');
  assert.equal(schedule.nextAllowedAt(at('2026-11-09T04:45:00Z')).toISOString(), '2026-11-09T04:45:00.000Z');
  assert.equal(schedule.nextAllowedAt(at('2026-11-09T04:29:59Z')).toISOString(), '2026-11-09T04:30:00.000Z');
});

test('quiet hours: overnight windows wrap across midnight', () => {
  const overnight = parseQuietHours('22:00-02:00');
  const windows = overnight.windows;
  assert.equal(isQuietMinute(windows, at('2026-11-09T23:00:00Z')), true);
  assert.equal(isQuietMinute(windows, at('2026-11-09T01:30:00Z')), true);
  assert.equal(isQuietMinute(windows, at('2026-11-09T02:00:00Z')), false);
  assert.equal(
    nextAllowedMinuteDate(windows, at('2026-11-09T23:00:00Z')).toISOString(),
    '2026-11-10T02:00:00.000Z',
  );
  assert.equal(
    nextAllowedMinuteDate(windows, at('2026-11-09T01:00:00Z')).toISOString(),
    '2026-11-09T02:00:00.000Z',
  );
});

function testConfig(root: string) {
  const config = loadConfig(root);
  config.llm.mode = 'deepseek';
  config.llm.apiKey = 'test-key';
  config.llm.baseUrl = 'https://example.invalid';
  config.llm.quietHours = { ...parseQuietHours('00:30-04:30,05:30-10:30'), spec: '00:30-04:30,05:30-10:30' };
  return config;
}

test('model client: never issues a request inside the window, and does outside it', async () => {
  const dir = tempDir();
  const config = testConfig(dir);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        model: 'deepseek-flash',
        choices: [{ message: { content: '{"status":"done","summary":"ok"}' } }],
        usage: { prompt_tokens: 3, completion_tokens: 4 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  try {
    const blocked = new DeepSeekProvider(config.llm, { now: () => at('2026-11-09T02:00:00Z') });
    await assert.rejects(
      () => blocked.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (error: unknown) => {
        assert.ok(error instanceof LlmQuietHoursError);
        assert.equal(error.resumesAt, '2026-11-09T04:30:00.000Z');
        assert.match(error.message, /quiet hours/i);
        return true;
      },
    );
    assert.equal(calls, 0, 'no HTTP request may be made inside the window');

    const open = new DeepSeekProvider(config.llm, { now: () => at('2026-11-09T12:00:00Z') });
    const response = await open.chat({ messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(calls, 1);
    assert.equal(response.provider, 'deepseek');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runner: a quiet-hours block parks the task at the boundary without burning a retry', async () => {
  const dir = tempDir();
  const config = testConfig(dir);
  config.watchdog.reserveBytes = 1;
  config.watchdog.cpuPausePercent = 100;
  const runtime = createRuntime({ config, provider: runtimeMock() });
  const company = runtime.store.create({ idea: 'a tool for quiet-hour tests', name: 'Quiet Co', mission: 'm' });
  const task = runtime.queue.enqueue({
    companyId: company.id,
    agent: 'ceo',
    kind: 'plan',
    title: 'Plan inside the blocked window',
    description: 'must wait',
  });
  const claimed = runtime.queue.claim(60)!;
  assert.equal(claimed.attempts, 1);

  const blockedProvider = new DeepSeekProvider(config.llm, { now: () => at('2026-11-09T02:00:00Z') });
  const outcome = await runTask(claimed, {
    config: runtime.config,
    db: runtime.db,
    store: runtime.store,
    queue: runtime.queue,
    events: runtime.events,
    registry: runtime.registry,
    provider: blockedProvider,
    approvals: runtime.approvals,
    guard: runtime.guard,
    integrations: runtime.integrations,
    ledger: runtime.ledger,
    rate: runtime.rate,
    signal: new AbortController().signal,
  });

  assert.equal(outcome.status, 'deferred');
  const after = runtime.queue.get(task.id)!;
  assert.equal(after.status, 'queued');
  assert.equal(after.attempts, 0, 'the claim increment is reversed: waiting is not failing');
  assert.equal(after.next_run_at, '2026-11-09T04:30:00.000Z');
  assert.ok(
    runtime.events.recent({ companyId: company.id, limit: 50 }).some((event) => event.type === 'llm.quiet_hours'),
    'the deferral is recorded',
  );
  runtime.close();
});

function runtimeMock() {
  return {
    id: 'mock' as const,
    label: 'Mock',
    status: () => ({ ok: true, detail: 'test' }),
    async chat() {
      return {
        content: JSON.stringify({ status: 'done', summary: 'mock' }),
        toolCalls: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        model: 'mock',
        provider: 'mock',
      };
    },
  };
}

test('orchestrator: dispatches nothing while the schedule is blocked, and says so once', async () => {
  const dir = tempDir();
  const config = testConfig(dir);
  config.watchdog.reserveBytes = 1;
  config.watchdog.cpuPausePercent = 100;
  const runtime = createRuntime({ config, provider: runtimeMock() });
  const company = runtime.store.create({ idea: 'a tool for orchestrator tests', name: 'Pause Co', mission: 'm' });
  const task = runtime.queue.enqueue({
    companyId: company.id,
    agent: 'ceo',
    kind: 'plan',
    title: 'Should stay queued',
    description: 'd',
  });

  const blocked = {
    isBlocked: () => true,
    nextAllowedAt: () => at('2026-11-09T04:30:00Z'),
    describe: () => '00:30-04:30 UTC',
  };
  const orchestrator = new Orchestrator({
    config: runtime.config,
    budget: runtime.budget,
    monitor: runtime.monitor,
    watchdog: runtime.watchdog,
    queue: runtime.queue,
    store: runtime.store,
    events: runtime.events,
    runner: {
      config: runtime.config,
      db: runtime.db,
      store: runtime.store,
      queue: runtime.queue,
      events: runtime.events,
      registry: runtime.registry,
      provider: runtime.provider,
      approvals: runtime.approvals,
      guard: runtime.guard,
      integrations: runtime.integrations,
      ledger: runtime.ledger,
      rate: runtime.rate,
    },
    schedule: blocked,
  });

  await orchestrator.tick();
  await orchestrator.tick();

  assert.equal(runtime.queue.get(task.id)?.status, 'queued', 'no task may be claimed');
  assert.equal(orchestrator.inFlightCount, 0);
  const pauses = runtime.events
    .recent({ companyId: company.id, limit: 50 })
    .filter((event) => event.type === 'llm.quiet_hours');
  assert.equal(pauses.length, 1, 'one event per window, not one per tick');
  assert.match(pauses[0].message, /04:30|paused/i);
  runtime.close();
});
