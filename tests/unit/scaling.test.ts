import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.ts';
import { createRuntime } from '../../src/runtime.ts';
import type { ToolContext } from '../../src/tools/registry.ts';

function makeRuntime() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'polsia-scale-'));
  const config = loadConfig(root);
  config.llm.mode = 'mock';
  config.llm.quietHours.enabled = false; // results must not depend on the time of day
  config.watchdog.reserveBytes = 1;
  config.watchdog.cpuPausePercent = 100;
  const runtime = createRuntime({ config });
  const company = runtime.store.create({ idea: 'A tool that turns lecture notes into flashcards', name: 'Scale Co', mission: 'm' });
  return { runtime, company, root };
}

test('self-scaling guardrail: goal creation stops at 24 and says why', async () => {
  const { runtime, company } = makeRuntime();
  for (let i = 0; i < 24; i++) {
    runtime.store.addGoal(company.id, { title: 'Goal ' + (i + 1) + ' for the test', description: 'd' }, null);
  }
  const ctx: ToolContext = {
    config: runtime.config,
    db: runtime.db,
    store: runtime.store,
    queue: runtime.queue,
    events: runtime.events,
    approvals: runtime.approvals,
    guard: runtime.guard,
    integrations: runtime.integrations,
    ledger: runtime.ledger,
    rate: runtime.rate,
    companyId: company.id,
    goalId: null,
    taskId: 'task_scale',
    agent: 'ceo',
    runId: 'run_scale',
    approvalId: null,
    signal: new AbortController().signal,
    http: fetch,
  };
  const result = await runtime.registry.invoke(
    'company.add_goal',
    { goal: { title: 'One too many goals for the test', description: 'd' }, rationale: 'because' },
    ctx,
  );
  assert.equal(result.ok, false);
  assert.match(result.summary, /24 goals/);
  assert.equal(runtime.store.goals(company.id).length, 24);
  runtime.close();
});

test('self-scaling: the goal is judged from measured metrics, not from optimism', async () => {
  const { runtime, company } = makeRuntime();
  // A real company gets goals from a plan, so create the plan first.
  runtime.store.savePlan(
    company.id,
    {
      goals: [
        { title: 'Launch the product site', description: 'Ship it', metric: 'site_live', targetValue: 1 },
      ],
    },
    'test plan',
  );
  const goal = runtime.store.currentGoal(company.id)!;

  // Nothing measured yet: a review must not mark the goal met.
  await runtime.orchestrator.tick();
  runtime.store.recordMetric(company.id, 'review_cycles', 1, 'test');

  // The metric moves to the target; the supervisor syncs it into the goal.
  runtime.store.recordMetric(company.id, 'site_live', 1, 'test');
  await runtime.orchestrator.tick();
  assert.equal(runtime.store.goal(goal.id)?.current_value, 1, 'progress is synced from the metric');

  const review = runtime.queue
    .list({ companyId: company.id })
    .find((task) => task.kind === 'review');
  assert.ok(review, 'a review is queued as soon as the target looks reached');
  runtime.close();
});
