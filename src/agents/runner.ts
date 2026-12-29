import type { AppConfig } from '../core/config.ts';
import type { Db } from '../core/db.ts';
import type { CompanyStore } from '../core/company.ts';
import type { TaskQueue, TaskRow } from '../core/queue.ts';
import type { EventLog } from '../core/events.ts';
import type { ApprovalStore, SpendGuard } from '../core/money.ts';
import type { IntegrationManager } from '../core/integrations.ts';
import type { ActionLedger } from '../core/actions.ts';
import type { RateGovernor } from '../core/rateLimit.ts';
import { LlmQuietHoursError, type ChatMessage, type LlmProvider } from '../core/llm.ts';
import type { ToolContext, ToolRegistry } from '../tools/registry.ts';
import { getRole, type RoleDefinition } from './roles.ts';
import { styleRules } from './style.ts';
import { extractJsonObject, newId, nowIso, safeJsonParse, truncate } from '../core/util.ts';

export interface RunnerDeps {
  config: AppConfig;
  db: Db;
  store: CompanyStore;
  queue: TaskQueue;
  events: EventLog;
  registry: ToolRegistry;
  provider: LlmProvider;
  approvals: ApprovalStore;
  guard: SpendGuard;
  integrations: IntegrationManager;
  ledger: ActionLedger;
  rate: RateGovernor;
  signal: AbortSignal;
  /** Injected for tests; defaults to global fetch. */
  http?: typeof fetch;
}

export interface TaskOutcome {
  status: 'done' | 'blocked' | 'needs_approval' | 'failed' | 'aborted' | 'deferred';
  summary: string;
}

const LEASE_SECONDS = 180;
const MAX_RUN_INPUT_TOKENS = 120_000;

interface FinalAnswer {
  status: 'done' | 'blocked' | 'needs_approval';
  summary: string;
  details?: string;
  next_actions?: Array<{ title?: string; agent?: string; kind?: string; why?: string }>;
  artifacts?: Array<{ kind?: string; path?: string }>;
}

const REPAIR_PROMPT =
  'Your previous reply was not the required JSON object. Reply again with ONLY the JSON object that matches the contract: ' +
  '{"status":"done|blocked|needs_approval","summary":"...","details":"..."}. No prose, no code fences.';

function parseFinal(content: string | null): FinalAnswer | null {
  if (!content) return null;
  const json = extractJsonObject(content);
  if (!json) return null;
  const parsed = safeJsonParse<FinalAnswer>(json);
  if (!parsed || typeof parsed !== 'object') return null;
  if (!['done', 'blocked', 'needs_approval'].includes(parsed.status)) return null;
  if (typeof parsed.summary !== 'string' || parsed.summary.trim() === '') return null;
  return parsed;
}

function contextBlock(
  task: TaskRow,
  role: RoleDefinition,
  deps: RunnerDeps,
): string {
  const company = deps.store.get(task.company_id);
  const plan = deps.store.plan(task.company_id);
  const goal = task.goal_id ? deps.store.goal(task.goal_id) : deps.store.currentGoal(task.company_id);
  const notes = deps.store.notes(task.company_id, 12);
  const metrics = deps.store.latestMetrics(task.company_id);

  const lines: string[] = [];
  lines.push('ROLE: ' + role.role);
  lines.push('TASK_KIND: ' + task.kind);
  lines.push('COMPANY: ' + (company?.name ?? 'unknown'));
  lines.push('IDEA: ' + (company?.idea ?? ''));
  lines.push('MISSION: ' + (company?.mission ?? ''));
  const allGoals = deps.store.goals(task.company_id);
  if (allGoals.length > 0) {
    lines.push(
      'GOALS_HISTORY: ' +
        allGoals
          .map((entry) => '#' + entry.seq + ' ' + entry.title + ' [' + entry.status + ']')
          .join(' | '),
    );
  }
  if (goal) {
    lines.push('GOAL_ID: ' + goal.id);
    lines.push('GOAL_TITLE: ' + goal.title);
    lines.push(
      'GOAL_METRIC: ' + (goal.metric ?? 'none') + ' target=' + (goal.target_value ?? 'n/a') +
        ' current=' + (goal.current_value ?? 0),
    );
    const milestones = deps.store.milestones(goal.id);
    if (milestones.length > 0) {
      lines.push('MILESTONES: ' + milestones.map((milestone) => milestone.title + ' [' + milestone.status + ']').join('; '));
    }
  } else {
    lines.push('GOAL: none open');
  }
  if (plan) {
    const document = safeJsonParse<Record<string, unknown>>(plan.document_json) ?? {};
    lines.push('PLAN_VERSION: ' + plan.version);
    if (document.positioning) lines.push('POSITIONING: ' + String(document.positioning));
    if (document.product) lines.push('PRODUCT: ' + String(document.product));
    if (document.market) lines.push('MARKET: ' + String(document.market));
  }
  if (metrics.length > 0) {
    lines.push(
      'METRICS: ' + metrics.map((metric) => metric.name + '=' + metric.value).join(', '),
    );
  }
  if (notes.length > 0) {
    lines.push('MEMORY:');
    for (const note of notes) lines.push('- [' + note.kind + '] ' + truncate(note.text, 300));
  }
  const approval = task.approval_id ? deps.approvals.get(task.approval_id) : null;
  if (approval?.status === 'approved' && !approval.token_used_at) {
    // Redemption requires these exact values, so the model has to be told them.
    lines.push(
      'APPROVED_SPEND (call spend.request with exactly these values): ' +
        JSON.stringify({
          kind: approval.kind,
          title: approval.title,
          description: approval.description,
          costAmount: approval.cost_amount,
          costCurrency: approval.cost_currency,
          recurring: approval.recurring === 1,
          alternatives: approval.alternatives,
        }),
    );
  }
  lines.push('NOW: ' + nowIso());
  return lines.join('\n');
}

/**
 * Runs one task to completion (or to a bounded stop). Every model turn renews
 * the task lease; every tool call goes through the registry, so the money gate
 * and role allowlists apply no matter what the model asks for.
 */
export async function runTask(task: TaskRow, deps: RunnerDeps): Promise<TaskOutcome> {
  const role = getRole(task.agent);
  if (!role) {
    deps.queue.fail(task.id, 'Unknown agent role: ' + task.agent, { retryable: false });
    return { status: 'failed', summary: 'Unknown agent role ' + task.agent };
  }

  const runId = newId('run');
  const startedAt = nowIso();
  deps.db
    .prepare(
      `INSERT INTO agent_runs (id, company_id, task_id, agent, model, status, started_at)
       VALUES (?, ?, ?, ?, ?, 'running', ?)`,
    )
    .run(
      runId,
      task.company_id,
      task.id,
      role.role,
      role.model === 'strategy' ? deps.config.llm.strategyModel : deps.config.llm.model,
      startedAt,
    );

  deps.events.emit({
    companyId: task.company_id,
    agent: role.role,
    taskId: task.id,
    type: 'agent.started',
    message: role.title + ' started: ' + task.title,
    data: { runId, kind: task.kind, attempt: task.attempts },
  });

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: [role.systemPrompt, styleRules(role.role, task.kind, deps.config.paths.voiceFile)].filter(Boolean).join('\n\n'),
    },
    { role: 'system', content: contextBlock(task, role, deps) },
    { role: 'user', content: 'TASK: ' + task.title + '\n\n' + task.description },
  ];

  const ctx: ToolContext = {
    config: deps.config,
    db: deps.db,
    store: deps.store,
    queue: deps.queue,
    events: deps.events,
    approvals: deps.approvals,
    guard: deps.guard,
    companyId: task.company_id,
    goalId: task.goal_id,
    taskId: task.id,
    agent: role.role,
    runId,
    approvalId: task.approval_id,
    integrations: deps.integrations,
    ledger: deps.ledger,
    rate: deps.rate,
    signal: deps.signal,
    http: deps.http ?? fetch,
  };

  let steps = 0;
  let tokensIn = 0;
  let tokensOut = 0;

  const finishRun = (status: string, error: string | null): void => {
    deps.db
      .prepare(
        `UPDATE agent_runs SET status = ?, steps = ?, tokens_in = ?, tokens_out = ?, ended_at = ?, error = ?
         WHERE id = ?`,
      )
      .run(status, steps, tokensIn, tokensOut, nowIso(), error, runId);
  };

  const completeTask = (answer: FinalAnswer): TaskOutcome => {
    const result = {
      status: answer.status,
      summary: truncate(answer.summary, 500),
      details: truncate(answer.details ?? '', 4000),
      artifacts: answer.artifacts ?? [],
    };
    deps.queue.complete(task.id, result);
    deps.events.emit({
      companyId: task.company_id,
      agent: role.role,
      taskId: task.id,
      level: answer.status === 'done' ? 'info' : 'warn',
      type: 'task.' + (answer.status === 'done' ? 'done' : answer.status),
      message: answer.summary,
      data: { runId, details: truncate(answer.details ?? '', 1200), artifacts: answer.artifacts ?? [] },
    });
    deps.store.addNote(task.company_id, 'outcome', role.title + ': ' + answer.summary);
    enqueueFollowUps(answer, task, role, deps);
    finishRun(answer.status, null);
    return { status: answer.status, summary: answer.summary };
  };

  // An interrupted run (watchdog or shutdown) is not the task's fault: no attempt is burned.
  const abortRun = (): TaskOutcome => {
    deps.queue.defer(task.id, nowIso());
    finishRun('aborted', 'watchdog abort');
    deps.events.emit({
      companyId: task.company_id,
      level: 'warn',
      agent: role.role,
      taskId: task.id,
      type: 'agent.aborted',
      message: role.title + ' paused by the resource watchdog; task requeued.',
    });
    return { status: 'aborted', summary: 'Aborted by resource watchdog' };
  };

  try {
    for (; steps < deps.config.autonomy.maxAgentSteps; steps++) {
      if (deps.signal.aborted) return abortRun();
      if (tokensIn > MAX_RUN_INPUT_TOKENS) {
        throw new Error('Token budget for this run exceeded (' + tokensIn + ' input tokens).');
      }

      deps.queue.heartbeat(task.id, LEASE_SECONDS);
      const response = await deps.provider.chat({
        messages,
        tools: deps.registry.schemasFor(role.role),
        temperature: role.temperature,
        model: role.model === 'strategy' ? deps.config.llm.strategyModel : undefined,
        signal: deps.signal,
      });
      tokensIn += response.usage.inputTokens;
      tokensOut += response.usage.outputTokens;

      if (response.toolCalls.length === 0) {
        let answer = parseFinal(response.content);
        if (!answer) {
          messages.push({ role: 'assistant', content: response.content ?? '', raw: response.raw });
          messages.push({ role: 'user', content: REPAIR_PROMPT });
          const repair = await deps.provider.chat({
            messages,
            tools: deps.registry.schemasFor(role.role),
            toolChoice: 'none',
            temperature: 0,
            model: role.model === 'strategy' ? deps.config.llm.strategyModel : undefined,
            signal: deps.signal,
          });
          steps += 1;
          tokensIn += repair.usage.inputTokens;
          tokensOut += repair.usage.outputTokens;
          answer = parseFinal(repair.content);
        }
        if (!answer) {
          throw new Error(
            'Model did not return the required JSON contract after one repair attempt. Raw: ' +
              truncate(response.content ?? '(empty)', 300),
          );
        }
        return completeTask(answer);
      }

      messages.push({
        role: 'assistant',
        raw: response.raw,
        content: response.content ?? null,
        tool_calls: response.toolCalls.map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      });

      for (const call of response.toolCalls) {
        const args = safeJsonParse<Record<string, unknown>>(call.arguments) ?? {};
        if (!safeJsonParse(call.arguments)) {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify({
              ok: false,
              summary: 'Arguments were not valid JSON. Call the tool again with a proper JSON object.',
            }),
          });
          continue;
        }
        const result = await deps.registry.invoke(call.name, args, ctx);
        if (result.awaitingApproval && result.approvalId) {
          deps.queue.markAwaitingApproval(task.id, result.approvalId);
          deps.events.emit({
            companyId: task.company_id,
            level: 'warn',
            agent: role.role,
            taskId: task.id,
            type: 'task.awaiting_approval',
            message: 'Task paused pending operator approval: ' + task.title,
            data: { approvalId: result.approvalId },
          });
          finishRun('awaiting_approval', null);
          return { status: 'needs_approval', summary: 'Awaiting operator approval' };
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(
            result.ok
              ? { ok: true, summary: result.summary, data: result.data ?? null }
              : { ok: false, summary: result.summary },
          ),
        });
      }
    }

    throw new Error('Step limit reached (' + deps.config.autonomy.maxAgentSteps + ') without a final report.');
  } catch (error) {
    if (deps.signal.aborted) return abortRun();
    if (error instanceof LlmQuietHoursError) {
      deps.queue.defer(task.id, error.resumesAt);
      deps.events.emit({
        companyId: task.company_id,
        agent: role.role,
        taskId: task.id,
        type: 'llm.quiet_hours',
        message: error.message + ' Task parked; it will resume automatically and does not count as a failed attempt.',
        data: { resumesAt: error.resumesAt },
      });
      finishRun('deferred', error.message);
      return { status: 'deferred', summary: error.message };
    }
    const message = error instanceof Error ? error.message : String(error);
    const failed = deps.queue.fail(task.id, message, { retryable: true });
    deps.events.emit({
      companyId: task.company_id,
      level: 'error',
      agent: role.role,
      taskId: task.id,
      type: failed === 'failed' ? 'task.failed' : 'task.retry',
      message: role.title + ': ' + message,
      data: { runId, attempts: task.attempts, taskStatus: failed },
    });
    finishRun('failed', message);
    return { status: 'failed', summary: message };
  }
}

function enqueueFollowUps(
  answer: FinalAnswer,
  task: TaskRow,
  role: RoleDefinition,
  deps: RunnerDeps,
): void {
  const actions = (answer.next_actions ?? []).slice(0, 3);
  if (actions.length === 0) return;
  const open = deps.queue.openCount(task.company_id);
  if (open >= 40) return;
  const allowed = ['ceo', 'engineer', 'marketer', 'ops', 'analyst'];
  let created = 0;
  for (const action of actions) {
    const title = (action.title ?? '').trim();
    const agent = (action.agent ?? '').trim().toLowerCase();
    const kind = (action.kind ?? '').trim().toLowerCase();
    if (!title || !allowed.includes(agent) || !/^[a-z][a-z0-9-]{1,39}$/.test(kind)) continue;
    const existing = deps.db
      .prepare(
        "SELECT id FROM tasks WHERE company_id = ? AND title = ? AND status IN ('queued','running','awaiting_approval','paused')",
      )
      .get(task.company_id, title) as { id: string } | undefined;
    if (existing) continue;
    deps.queue.enqueue({
      companyId: task.company_id,
      goalId: task.goal_id,
      agent,
      kind,
      title: title.slice(0, 160),
      description: (action.why ?? title).slice(0, 2000),
      priority: 30,
    });
    created += 1;
  }
  if (created > 0) {
    deps.events.emit({
      companyId: task.company_id,
      agent: role.role,
      taskId: task.id,
      type: 'tasks.followup',
      message: role.title + ' queued ' + created + ' follow-up task(s).',
    });
  }
}
