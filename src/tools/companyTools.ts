import type { ToolContext, ToolRegistry, ToolResult } from './registry.ts';
import type { PlanDocument, PlanGoal } from '../core/company.ts';
import type { SpendIntent, SpendKind } from '../core/money.ts';
import {
  asObjectArray,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requireArray,
  requireNumber,
  requireObject,
  requireString,
  ToolInputError,
} from './validate.ts';

const AGENTS = ['ceo', 'engineer', 'marketer', 'ops', 'analyst'] as const;
const SPEND_KINDS: SpendKind[] = [
  'subscription',
  'paid_api_tier',
  'domain',
  'ad_spend',
  'hosting_paid_feature',
  'purchase',
  'other',
];
const MAX_OPEN_TASKS = 40;

function parseGoal(raw: Record<string, unknown>, index: number): PlanGoal {
  const title = requireString(raw, 'title', { max: 140, min: 3 });
  const description = optionalString(raw, 'description', 1200) ?? title;
  const metric = optionalString(raw, 'metric', 80) ?? null;
  const targetValue =
    raw.targetValue === undefined || raw.targetValue === null
      ? null
      : requireNumber(raw, 'targetValue', { min: 0 });
  const milestonesRaw = raw.milestones === undefined ? [] : requireArray(raw, 'milestones', { max: 6 });
  const milestones = asObjectArray(milestonesRaw, 'milestones').map((milestone) => ({
    title: requireString(milestone, 'title', { max: 140, min: 2 }),
    description: optionalString(milestone, 'description', 400) ?? null,
    dueAt: optionalString(milestone, 'dueAt', 40) ?? null,
  }));
  return { title, description, metric, targetValue, milestones };
}

export function registerCompanyTools(registry: ToolRegistry): void {
  registry.register({
    name: 'company.set_plan',
    description:
      'Record the company plan: product, market, positioning and 1-6 goals with milestones. ' +
      'Calling this supersedes the previous open goals, so use it for a full (re)plan, not for one new goal.',
    roles: ['ceo'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        document: {
          type: 'object',
          description: 'The plan: companyName, positioning, product, market, goals[].',
          properties: {
            companyName: { type: 'string' },
            positioning: { type: 'string' },
            product: { type: 'string' },
            market: { type: 'string' },
            summary: { type: 'string' },
            goals: {
              type: 'array',
              minItems: 1,
              maxItems: 6,
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  description: { type: 'string' },
                  metric: { type: 'string' },
                  targetValue: { type: 'number' },
                  milestones: {
                    type: 'array',
                    maxItems: 6,
                    items: {
                      type: 'object',
                      properties: { title: { type: 'string' }, description: { type: 'string' } },
                      required: ['title'],
                    },
                  },
                },
                required: ['title', 'description'],
              },
            },
          },
          required: ['goals'],
        },
        rationale: { type: 'string', description: 'Why this plan, in one or two sentences.' },
      },
      required: ['document', 'rationale'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const documentArgs = requireObject(rawArgs, 'document');
      const rationale = requireString(rawArgs, 'rationale', { max: 1200, min: 3 });
      const goalsRaw = requireArray(documentArgs, 'goals', { min: 1, max: 6 });
      const goals = asObjectArray(goalsRaw, 'goals').map((goal, index) => parseGoal(goal, index));

      const document: PlanDocument = {
        companyName: optionalString(documentArgs, 'companyName', 120),
        positioning: optionalString(documentArgs, 'positioning', 800),
        product: optionalString(documentArgs, 'product', 1200),
        market: optionalString(documentArgs, 'market', 1200),
        summary: optionalString(documentArgs, 'summary', 800),
        goals,
      };

      if (document.companyName) {
        ctx.db
          .prepare('UPDATE companies SET name = ? WHERE id = ?')
          .run(document.companyName, ctx.companyId);
      }
      const plan = ctx.store.savePlan(ctx.companyId, document, rationale);
      ctx.events.emit({
        companyId: ctx.companyId,
        agent: 'ceo',
        taskId: ctx.taskId,
        type: 'plan.created',
        message:
          'Plan v' + plan.version + ' recorded with ' + goals.length + ' goal(s): ' +
          goals.map((goal) => goal.title).join('; '),
        data: { planId: plan.id, version: plan.version, goals: goals.length },
      });
      return {
        ok: true,
        summary: 'Plan v' + plan.version + ' saved with ' + goals.length + ' goal(s).',
        data: { planId: plan.id, version: plan.version },
      };
    },
  });

  registry.register({
    name: 'company.add_goal',
    description: 'Add the next goal after a review (does not discard existing goals).',
    roles: ['ceo'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        goal: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            description: { type: 'string' },
            metric: { type: 'string' },
            targetValue: { type: 'number' },
          },
          required: ['title', 'description'],
        },
        rationale: { type: 'string' },
      },
      required: ['goal', 'rationale'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const goalArgs = requireObject(rawArgs, 'goal');
      const rationale = requireString(rawArgs, 'rationale', { max: 1200, min: 3 });
      const existing = ctx.store.goals(ctx.companyId);
      if (existing.length >= 24) {
        throw new ToolInputError(
          'Refusing to add goal #' + (existing.length + 1) + ': the company already has 24 goals. ' +
            'A human should review the strategy before more goals are created.',
        );
      }
      const goal = parseGoal(goalArgs, 0);
      const plan = ctx.store.plan(ctx.companyId);
      const row = ctx.store.addGoal(ctx.companyId, goal, plan?.id ?? null);
      ctx.events.emit({
        companyId: ctx.companyId,
        agent: 'ceo',
        taskId: ctx.taskId,
        type: 'goal.created',
        message: 'Next goal set: ' + row.title,
        data: { goalId: row.id, rationale },
      });
      return { ok: true, summary: 'Goal added: ' + row.title, data: { goalId: row.id } };
    },
  });

  registry.register({
    name: 'tasks.create',
    description:
      'Queue concrete work for specialists. Each task is picked up automatically; you do not run it yourself.',
    roles: ['ceo', 'analyst'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        goalId: { type: 'string', description: 'Defaults to the current open goal.' },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              agent: { type: 'string', enum: [...AGENTS] },
              kind: { type: 'string', description: 'build-site, write-content, review, poll-inbox, ...' },
              description: { type: 'string' },
              priority: { type: 'number', description: '0-100, higher runs first' },
            },
            required: ['title', 'agent', 'kind'],
          },
        },
      },
      required: ['tasks'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const open = ctx.queue.openCount(ctx.companyId);
      if (open >= MAX_OPEN_TASKS) {
        throw new ToolInputError(
          'Refusing to create more work: ' + open + ' open tasks already queued (ceiling ' + MAX_OPEN_TASKS + '). ' +
            'Let the queue drain, or finish the current goal first.',
        );
      }
      const tasksRaw = requireArray(rawArgs, 'tasks', { min: 1, max: 6 });
      const rawGoalId = optionalString(rawArgs, 'goalId', 64);
      const currentGoal = ctx.store.currentGoal(ctx.companyId);
      const goalId = rawGoalId ?? ctx.goalId ?? currentGoal?.id ?? null;
      if (goalId && !ctx.store.goal(goalId)) {
        throw new ToolInputError('Unknown goalId "' + goalId + '".');
      }

      const created: Array<{ id: string; title: string; agent: string }> = [];
      const skipped: string[] = [];
      for (const [index, entry] of asObjectArray(tasksRaw, 'tasks').entries()) {
        const title = requireString(entry, 'title', { max: 160, min: 3 });
        const agent = requireString(entry, 'agent', { max: 20 }).toLowerCase();
        if (!AGENTS.includes(agent as (typeof AGENTS)[number])) {
          throw new ToolInputError('tasks[' + index + '].agent must be one of ' + AGENTS.join(', ') + '.');
        }
        const kind = requireString(entry, 'kind', { max: 40 }).toLowerCase();
        if (!/^[a-z][a-z0-9-]{1,39}$/.test(kind)) {
          throw new ToolInputError('tasks[' + index + '].kind must be kebab-case, e.g. build-site.');
        }
        const description = optionalString(entry, 'description', 2000) ?? title;
        const priority = Math.round(optionalNumber(entry, 'priority', 0));
        const existing = ctx.db
          .prepare(
            "SELECT id FROM tasks WHERE company_id = ? AND title = ? AND status IN ('queued','running','awaiting_approval','paused')",
          )
          .get(ctx.companyId, title) as { id: string } | undefined;
        if (existing) {
          skipped.push(title);
          continue;
        }
        const task = ctx.queue.enqueue({
          companyId: ctx.companyId,
          goalId,
          agent,
          kind,
          title,
          description,
          priority: Math.max(0, Math.min(100, priority)),
        });
        created.push({ id: task.id, title: task.title, agent: task.agent });
      }

      if (created.length > 0) {
        ctx.events.emit({
          companyId: ctx.companyId,
          agent: ctx.agent,
          taskId: ctx.taskId,
          type: 'tasks.created',
          message:
            'Queued ' + created.length + ' task(s): ' + created.map((task) => task.title).join('; ') +
            (skipped.length > 0 ? ' (skipped duplicates: ' + skipped.join('; ') + ')' : ''),
          data: { created, skipped },
        });
      }
      return {
        ok: true,
        summary:
          'Queued ' + created.length + ' task(s).' +
          (skipped.length > 0 ? ' Skipped already-open: ' + skipped.join('; ') + '.' : ''),
        data: { created, skipped },
      };
    },
  });

  registry.register({
    name: 'goal.complete',
    description:
      'Mark the current goal as met, with evidence (a metric value or a concrete, checkable fact). ' +
      'Only do this when the evidence actually supports it.',
    roles: ['ceo', 'analyst'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        goalId: { type: 'string' },
        evidence: { type: 'string' },
        currentValue: { type: 'number' },
      },
      required: ['evidence'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const evidence = requireString(rawArgs, 'evidence', { max: 1200, min: 5 });
      const goalId = optionalString(rawArgs, 'goalId', 64) ?? ctx.store.currentGoal(ctx.companyId)?.id;
      if (!goalId) throw new ToolInputError('There is no open goal to complete.');
      const goal = ctx.store.goal(goalId);
      if (!goal || goal.company_id !== ctx.companyId) throw new ToolInputError('Unknown goal "' + goalId + '".');
      const currentValue =
        rawArgs.currentValue === undefined ? null : requireNumber(rawArgs, 'currentValue');
      const updated = ctx.store.completeGoal(goalId, currentValue);
      ctx.store.addNote(ctx.companyId, 'goal', 'Goal met: ' + goal.title + ' — ' + evidence);
      ctx.events.emit({
        companyId: ctx.companyId,
        agent: ctx.agent,
        taskId: ctx.taskId,
        type: 'goal.met',
        message: 'Goal met: ' + goal.title,
        data: { goalId, evidence, currentValue },
      });
      return { ok: true, summary: 'Goal marked met: ' + (updated?.title ?? goal.title), data: { goalId } };
    },
  });

  registry.register({
    name: 'memory.remember',
    description:
      'Persist a durable fact or decision for this company so later agents know it. ' +
      'Use for constraints, chosen positioning, operator preferences, and outcomes — not chatter.',
    roles: 'all',
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string' },
        kind: { type: 'string', description: 'fact, decision, preference, outcome' },
      },
      required: ['note'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const note = requireString(rawArgs, 'note', { max: 1500, min: 5 });
      const kind = optionalString(rawArgs, 'kind', 30) ?? 'note';
      ctx.store.addNote(ctx.companyId, kind, note);
      return { ok: true, summary: 'Remembered (' + kind + ').' };
    },
  });

  registry.register({
    name: 'metrics.record',
    description: 'Record a measured number for the company (site_live, posts_published, replies_sent, ...).',
    roles: 'all',
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        value: { type: 'number' },
        source: { type: 'string' },
      },
      required: ['name', 'value'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const name = requireString(rawArgs, 'name', { max: 60, min: 2 });
      if (!/^[a-z][a-z0-9_]{1,59}$/.test(name)) {
        throw new ToolInputError('metric name must be snake_case, e.g. site_live.');
      }
      const value = requireNumber(rawArgs, 'value');
      const source = optionalString(rawArgs, 'source', 40) ?? ctx.agent;
      ctx.store.recordMetric(ctx.companyId, name, value, source);
      ctx.events.emit({
        companyId: ctx.companyId,
        agent: ctx.agent,
        taskId: ctx.taskId,
        type: 'metric.recorded',
        message: 'Metric ' + name + ' = ' + value,
        data: { name, value, source },
      });
      return { ok: true, summary: 'Recorded ' + name + ' = ' + value + '.' };
    },
  });

  registry.register({
    name: 'spend.request',
    description:
      'Ask the operator to approve spending money (a paid plan, domain, ad, subscription or API tier). ' +
      'This never executes a purchase by itself: it creates an approval request with cost, reason and alternatives, ' +
      'and blocks only this task while everything else keeps running.',
    roles: 'all',
    cost: 'money',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: SPEND_KINDS },
        title: { type: 'string' },
        description: { type: 'string' },
        costAmount: { type: 'number' },
        costCurrency: { type: 'string', description: 'ISO code, default USD' },
        recurring: { type: 'boolean' },
        reason: { type: 'string' },
        alternatives: { type: 'string', description: 'Free or cheaper options already considered' },
      },
      required: ['kind', 'title', 'costAmount', 'reason', 'alternatives'],
    },
    spend: (rawArgs): Omit<SpendIntent, 'companyId' | 'taskId' | 'agent'> => {
      const kind = requireString(rawArgs, 'kind', { max: 40 }) as SpendKind;
      if (!SPEND_KINDS.includes(kind)) throw new ToolInputError('kind must be one of ' + SPEND_KINDS.join(', ') + '.');
      return {
        kind,
        title: requireString(rawArgs, 'title', { max: 160 }),
        description: optionalString(rawArgs, 'description', 2000) ?? requireString(rawArgs, 'title', { max: 160 }),
        costAmount: requireNumber(rawArgs, 'costAmount', { min: 0 }),
        costCurrency: (optionalString(rawArgs, 'costCurrency', 8) ?? 'USD').toUpperCase(),
        recurring: optionalBoolean(rawArgs, 'recurring', false),
        reason: requireString(rawArgs, 'reason', { max: 1200, min: 3 }),
        alternatives: requireString(rawArgs, 'alternatives', { max: 1200, min: 3 }),
      };
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const title = requireString(rawArgs, 'title', { max: 160 });
      const amount = requireNumber(rawArgs, 'costAmount', { min: 0 });
      ctx.store.addNote(
        ctx.companyId,
        'spend-approved',
        'Operator approved: ' + title + ' (' + amount + ' ' + (optionalString(rawArgs, 'costCurrency', 8) ?? 'USD') + ')',
      );
      ctx.events.emit({
        companyId: ctx.companyId,
        agent: ctx.agent,
        taskId: ctx.taskId,
        type: 'money.approved',
        message: 'Executing approved spend: ' + title,
        data: { approvalId: ctx.approvalId, amount },
      });
      return {
        ok: true,
        summary: 'Approved spend recorded: ' + title + '. Record what was actually bought in memory.remember.',
      };
    },
  });
}
