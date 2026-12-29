import { countStatus } from './count.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { ResourceBudget } from './config.ts';
import type { Runtime } from '../runtime.ts';
import type { TaskRow } from './queue.ts';
import { safeJsonParse } from './util.ts';

function taskView(task: TaskRow): Record<string, unknown> {
  return {
    id: task.id,
    agent: task.agent,
    kind: task.kind,
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    attempts: task.attempts,
    maxAttempts: task.max_attempts,
    goalId: task.goal_id,
    approvalId: task.approval_id,
    error: task.error,
    result: task.result_json ? safeJsonParse(task.result_json) : null,
    nextRunAt: task.next_run_at,
    leaseUntil: task.lease_until,
    createdAt: task.created_at,
    updatedAt: task.updated_at,
  };
}

/** Everything the dashboard needs, already redacted and shaped for the UI. */
export function buildState(runtime: Runtime): Record<string, unknown> {
  const company = runtime.store.active();
  const plan = company ? runtime.store.plan(company.id) : null;
  const document = plan ? safeJsonParse<Record<string, unknown>>(plan.document_json) : null;
  const goals = company ? runtime.store.goals(company.id) : [];
  const currentGoal = company ? runtime.store.currentGoal(company.id) : null;
  const tasks = runtime.queue.list({ companyId: company?.id, limit: 120 });
  const counts = runtime.queue.counts(company?.id);
  const runs = runtime.db
    .prepare('SELECT * FROM agent_runs ORDER BY started_at DESC LIMIT 20')
    .all();
  const approvals = runtime.approvals.list();
  const pendingApprovals = approvals.filter((approval) => approval.status === 'pending');
  const events = runtime.events.recent({ companyId: company?.id ?? null, limit: 80 });
  const latestSample = runtime.monitor.latest();
  const verdict = runtime.watchdog.last;
  const metrics = company ? runtime.store.latestMetrics(company.id) : [];
  const notes = company ? runtime.store.notes(company.id, 15) : [];

  const sitesDir = runtime.config.paths.sitesDir;
  const deployments = company
    ? (runtime.db
        .prepare('SELECT * FROM deployments WHERE company_id = ? ORDER BY created_at DESC')
        .all(company.id) as Array<Record<string, unknown>>)
    : [];
  const sites = fs.existsSync(sitesDir)
    ? fs
        .readdirSync(sitesDir)
        .filter((name) => {
          try {
            return fs.statSync(path.join(sitesDir, name)).isDirectory();
          } catch {
            return false;
          }
        })
        .map((slug) => {
          const dir = path.join(sitesDir, slug);
          const index = path.join(dir, 'index.html');
          const size = fs.existsSync(index) ? fs.statSync(index).size : 0;
          const latest = deployments.find((deployment) => deployment.slug === slug) ?? null;
          return {
            slug,
            url: 'http://' + runtime.config.server.host + ':' + runtime.config.server.port + '/sites/' + slug + '/',
            bytes: size,
            modifiedAt: fs.existsSync(index) ? fs.statSync(index).mtime.toISOString() : null,
            deployment: latest
              ? {
                  provider: latest.provider,
                  url: latest.url,
                  status: latest.status,
                  at: latest.created_at,
                }
              : null,
          };
        })
    : [];
  const contentDir = runtime.config.paths.contentDir;
  const content = fs.existsSync(contentDir)
    ? fs
        .readdirSync(contentDir)
        .filter((name) => name.endsWith('.md'))
        .sort()
        .slice(-12)
        .reverse()
        .map((name) => {
          const file = path.join(contentDir, name);
          return {
            name,
            bytes: fs.existsSync(file) ? fs.statSync(file).size : 0,
            modifiedAt: fs.existsSync(file) ? fs.statSync(file).mtime.toISOString() : null,
          };
        })
    : [];

  return {
    count: countStatus(runtime.store),
    app: {
      name: 'OpenPolsia',
      version: runtime.config.version,
      now: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      model: {
        mode: runtime.config.llm.mode,
        provider: runtime.provider.id,
        model: runtime.config.llm.mode === 'live' ? runtime.config.llm.model : '',
        label: runtime.provider.label,
        status: runtime.provider.status(),
        quietHours: {
          enabled: runtime.schedule.enabled,
          blocked: runtime.schedule.isBlocked(),
          resumesAt: runtime.schedule.isBlocked()
            ? runtime.schedule.nextAllowedAt().toISOString()
            : null,
          description: runtime.schedule.describe(),
        },
      },
    },
    company: company
      ? {
          id: company.id,
          name: company.name,
          idea: company.idea,
          mission: company.mission,
          status: company.status,
          createdAt: company.created_at,
        }
      : null,
    plan: plan
      ? {
          id: plan.id,
          version: plan.version,
          rationale: plan.rationale,
          document,
          createdAt: plan.created_at,
        }
      : null,
    goal: currentGoal
      ? {
          id: currentGoal.id,
          title: currentGoal.title,
          description: currentGoal.description,
          metric: currentGoal.metric,
          target: currentGoal.target_value,
          current: currentGoal.current_value,
          status: currentGoal.status,
          milestones: runtime.store.milestones(currentGoal.id),
        }
      : null,
    goals: goals.map((goal) => ({
      id: goal.id,
      seq: goal.seq,
      title: goal.title,
      status: goal.status,
      metric: goal.metric,
      target: goal.target_value,
      current: goal.current_value,
      metAt: goal.met_at,
    })),
    tasks: {
      counts,
      items: tasks.map(taskView),
    },
    agents: {
      inFlight: runtime.orchestrator.inFlightCount,
      concurrency: runtime.orchestrator.concurrency,
      runs,
    },
    approvals: {
      pendingCount: pendingApprovals.length,
      items: approvals.map((approval) => ({
        id: approval.id,
        kind: approval.kind,
        title: approval.title,
        description: approval.description,
        costAmount: approval.cost_amount,
        costCurrency: approval.cost_currency,
        recurring: approval.recurring === 1,
        alternatives: approval.alternatives,
        status: approval.status,
        agent: approval.agent,
        taskId: approval.task_id,
        requestedAt: approval.requested_at,
        decidedAt: approval.decided_at,
        decisionNote: approval.decision_note,
      })),
    },
    metrics,
    notes,
    sites,
    content,
    integrations: runtime.integrations.statuses(),
    events: events.map((event) => ({
      id: event.id,
      at: event.at,
      level: event.level,
      agent: event.agent,
      taskId: event.task_id,
      type: event.type,
      message: event.message,
      data: event.data_json ? safeJsonParse(event.data_json) : null,
    })),
    resources: {
      budget: runtime.budget as ResourceBudget,
      sample: latestSample,
      watchdog: {
        state: verdict?.state ?? 'ok',
        reasons: verdict?.reasons ?? [],
        canDispatch: verdict?.canDispatch ?? true,
      },
      history: runtime.monitor.recent(40),
    },
    settings: {
      maxConcurrentAgents: runtime.config.autonomy.maxConcurrentAgents,
      tickMs: runtime.config.autonomy.tickMs,
      reviewIntervalHours: runtime.config.autonomy.reviewIntervalHours,
      maxAgentSteps: runtime.config.autonomy.maxAgentSteps,
      allowSpend: runtime.config.guards.allowSpend,
      spendHardLimitUsd: runtime.config.guards.spendHardLimitUsd,
      dailyEmailSendCap: runtime.config.guards.dailyEmailSendCap,
      dailySocialPostCap: runtime.config.guards.dailySocialPostCap,
    },
  };
}
