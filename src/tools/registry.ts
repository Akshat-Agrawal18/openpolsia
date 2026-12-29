import type { ToolSchema } from '../core/llm.ts';
import type { AppConfig } from '../core/config.ts';
import type { Db } from '../core/db.ts';
import type { CompanyStore } from '../core/company.ts';
import type { TaskQueue } from '../core/queue.ts';
import type { EventLog } from '../core/events.ts';
import type { ApprovalStore, SpendGuard, SpendIntent } from '../core/money.ts';
import type { IntegrationManager } from '../core/integrations.ts';
import type { ActionLedger } from '../core/actions.ts';
import type { RateGovernor } from '../core/rateLimit.ts';
import { ToolInputError } from './validate.ts';

export type ToolRole = 'ceo' | 'engineer' | 'marketer' | 'ops' | 'analyst';

export interface ToolContext {
  config: AppConfig;
  db: Db;
  store: CompanyStore;
  queue: TaskQueue;
  events: EventLog;
  approvals: ApprovalStore;
  guard: SpendGuard;
  companyId: string;
  goalId: string | null;
  taskId: string;
  agent: string;
  runId: string;
  approvalId: string | null;
  integrations: IntegrationManager;
  ledger: ActionLedger;
  rate: RateGovernor;
  signal: AbortSignal;
  http: typeof fetch;
}

export interface ToolResult {
  ok: boolean;
  summary: string;
  data?: unknown;
  /** Set when a money action was refused and queued for the operator. */
  awaitingApproval?: boolean;
  approvalId?: string;
}

export type SpendSpec = Omit<SpendIntent, 'companyId' | 'taskId' | 'agent'>;

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  roles: ToolRole[] | 'all';
  cost: 'free' | 'money';
  /** Required when cost is 'money': describe exactly what would be bought. */
  spend?: (args: Record<string, unknown>, ctx: ToolContext) => SpendSpec;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(definition: ToolDefinition): void {
    if (this.tools.has(definition.name)) throw new Error('Duplicate tool: ' + definition.name);
    if (definition.cost === 'money' && !definition.spend) {
      throw new Error('Money tool ' + definition.name + ' must declare a spend() descriptor');
    }
    this.tools.set(definition.name, definition);
  }

  get(name: string): ToolDefinition | null {
    return this.tools.get(name) ?? null;
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  schemasFor(agent: string): ToolSchema[] {
    return [...this.tools.values()]
      .filter((tool) => tool.roles === 'all' || tool.roles.includes(agent as ToolRole))
      .map((tool) => ({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
  }

  /**
   * The single dispatch path. Role checks, then the money gate, then the
   * handler. A refused money action never reaches the handler.
   */
  async invoke(
    name: string,
    rawArgs: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) return { ok: false, summary: 'Unknown tool "' + name + '". Available: ' + this.names().join(', ') };
    if (tool.roles !== 'all' && !tool.roles.includes(ctx.agent as ToolRole)) {
      return {
        ok: false,
        summary:
          'Tool "' + name + '" is not available to the ' + ctx.agent + ' agent. Available: ' +
          this.schemasFor(ctx.agent).map((schema) => schema.function.name).join(', '),
      };
    }

    if (tool.cost === 'money') {
      let spec: SpendSpec;
      try {
        spec = tool.spend!(rawArgs, ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, summary: 'Tool ' + name + ' failed: ' + message };
      }
      const decision = ctx.guard.authorize(
        {
          companyId: ctx.companyId,
          taskId: ctx.taskId,
          agent: ctx.agent,
          approvalId: ctx.approvalId,
        },
        { ...spec, companyId: ctx.companyId, taskId: ctx.taskId, agent: ctx.agent },
      );
      if (!decision.allowed) {
        const approvalId = decision.approvalId;
        ctx.events.emit({
          companyId: ctx.companyId,
          level: 'warn',
          agent: ctx.agent,
          taskId: ctx.taskId,
          type: 'money.gated',
          message: 'Blocked spending action via ' + name + '; approval requested.',
          data: { tool: name, approvalId, reason: decision.reason, cost: spec.costAmount, currency: spec.costCurrency },
        });
        return {
          ok: false,
          awaitingApproval: true,
          approvalId: approvalId || undefined,
          summary: decision.reason + ' ' + decision.guidance,
        };
      }
    }

    try {
      return await tool.handler(rawArgs, ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!(error instanceof ToolInputError)) {
        ctx.events.emit({
          companyId: ctx.companyId,
          level: 'warn',
          agent: ctx.agent,
          taskId: ctx.taskId,
          type: 'tool.error',
          message: 'Tool ' + name + ' failed: ' + message,
        });
      }
      return { ok: false, summary: 'Tool ' + name + ' failed: ' + message };
    }
  }
}
