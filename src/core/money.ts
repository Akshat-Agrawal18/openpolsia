import type { Db } from './db.ts';
import type { GuardConfig } from './config.ts';
import { newId, nowIso } from './util.ts';

export type SpendKind =
  | 'subscription'
  | 'paid_api_tier'
  | 'domain'
  | 'ad_spend'
  | 'hosting_paid_feature'
  | 'purchase'
  | 'other';

export interface SpendIntent {
  companyId: string;
  taskId: string | null;
  agent: string;
  kind: SpendKind;
  title: string;
  description: string;
  costAmount: number;
  costCurrency: string;
  recurring: boolean;
  reason: string;
  alternatives: string;
}

export interface ApprovalRow {
  id: string;
  company_id: string;
  task_id: string | null;
  agent: string;
  kind: string;
  title: string;
  description: string;
  cost_amount: number;
  cost_currency: string;
  recurring: number;
  alternatives: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  requested_at: string;
  decided_at: string | null;
  decision_note: string | null;
  token: string | null;
  token_used_at: string | null;
}

export class ApprovalStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  request(intent: SpendIntent): ApprovalRow {
    const id = newId('appr');
    this.db
      .prepare(
        `INSERT INTO approvals (id, company_id, task_id, agent, kind, title, description,
           cost_amount, cost_currency, recurring, alternatives, status, requested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        intent.companyId,
        intent.taskId,
        intent.agent,
        intent.kind,
        intent.title,
        intent.description,
        intent.costAmount,
        intent.costCurrency || 'USD',
        intent.recurring ? 1 : 0,
        intent.alternatives,
        nowIso(),
      );
    return this.get(id) as ApprovalRow;
  }

  get(id: string): ApprovalRow | null {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
    return (row as unknown as ApprovalRow) ?? null;
  }

  list(status?: string): ApprovalRow[] {
    if (status) {
      return this.db
        .prepare('SELECT * FROM approvals WHERE status = ? ORDER BY requested_at DESC')
        .all(status) as unknown as ApprovalRow[];
    }
    return this.db
      .prepare('SELECT * FROM approvals ORDER BY requested_at DESC LIMIT 200')
      .all() as unknown as ApprovalRow[];
  }

  pendingCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get() as {
      n: number;
    };
    return row.n;
  }

  decide(id: string, decision: 'approved' | 'rejected', note: string | null): ApprovalRow | null {
    const approval = this.get(id);
    if (!approval || approval.status !== 'pending') return approval;
    this.db
      .prepare(
        "UPDATE approvals SET status = ?, decided_at = ?, decision_note = ?, token = ? WHERE id = ? AND status = 'pending'",
      )
      .run(decision, nowIso(), note, decision === 'approved' ? newId('tok') : null, id);
    return this.get(id);
  }

  /**
   * Consume an approved request exactly once. This is the only thing that
   * turns a human "yes" into permission for one spending action.
   */
  consume(id: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE approvals SET token_used_at = ?
         WHERE id = ? AND status = 'approved' AND token_used_at IS NULL`,
      )
      .run(nowIso(), id);
    return Number(result.changes) === 1;
  }
}

export interface SpendContext {
  companyId: string;
  taskId: string | null;
  agent: string;
  /** Set when an approved approval is being redeemed for this exact action. */
  approvalId?: string | null;
}

export type GuardDecision =
  | { allowed: true; reason: string }
  | { allowed: false; approvalId: string; reason: string; guidance: string };

/**
 * The single chokepoint for money. Every tool declared cost: 'money' passes
 * through here before it can execute. Without a consumed, matching approval it
 * refuses, records an approval request and tells the agent what to do next.
 */
export class SpendGuard {
  private readonly store: ApprovalStore;
  private readonly config: GuardConfig;

  constructor(store: ApprovalStore, config: GuardConfig) {
    this.store = store;
    this.config = config;
  }

  requestApproval(intent: SpendIntent): ApprovalRow {
    return this.store.request(intent);
  }

  authorize(ctx: SpendContext, intent: SpendIntent): GuardDecision {
    // NaN, text or a negative number would slip past every comparison below, and is never queued.
    if (!Number.isFinite(intent.costAmount) || intent.costAmount < 0) {
      return { allowed: false, approvalId: '', reason: 'Cost must be a number of zero or more.', guidance: 'State the real cost of this action.' };
    }

    if (intent.costAmount > this.config.spendHardLimitUsd) {
      return {
        allowed: false,
        approvalId: '',
        reason:
          'Proposed cost ' +
          intent.costAmount +
          ' ' +
          intent.costCurrency +
          ' exceeds the policy ceiling of ' +
          this.config.spendHardLimitUsd +
          ' USD; this action is out of policy and is not even queued for approval.',
        guidance:
          'Find a free alternative or a materially cheaper approach. Do not retry this exact purchase.',
      };
    }

    if (ctx.approvalId) {
      const approval = this.store.get(ctx.approvalId);
      if (!approval) {
        return this.refuse(intent, 'Approval not found; a new request is required.');
      }
      if (approval.status !== 'approved') {
        return this.refuse(intent, 'Approval is ' + approval.status + ', not approved.');
      }
      if (approval.company_id !== ctx.companyId) {
        return this.refuse(intent, 'Approval belongs to a different company.');
      }
      if (approval.task_id && ctx.taskId && approval.task_id !== ctx.taskId) {
        return this.refuse(intent, 'Approval belongs to a different task.');
      }
      if (approval.kind !== intent.kind) {
        return this.refuse(
          intent,
          'Approval is for "' + approval.kind + '", not "' + intent.kind + '"; a new request is required.',
        );
      }
      // What the operator read is what gets bought: any rewording fails closed.
      if (intent.title !== approval.title || intent.description !== approval.description) {
        return this.refuse(intent, 'Approval is for "' + approval.title + '" with a different title or description; a new request is required.');
      }
      if ((intent.costCurrency || 'USD') !== approval.cost_currency || (intent.recurring && !approval.recurring)) {
        return this.refuse(intent, 'Approval does not cover this currency or a recurring charge; a new request is required.');
      }
      if (intent.costAmount > approval.cost_amount + 0.001) {
        return this.refuse(
          intent,
          'Approval covers at most ' + approval.cost_amount + ' ' + approval.cost_currency +
            ', but this action costs ' + intent.costAmount + '.',
        );
      }
      if (!this.store.consume(approval.id)) {
        return this.refuse(intent, 'Approval was already used; spending needs a fresh approval.');
      }
      return { allowed: true, reason: 'Redeemed approval ' + approval.id + ' (single use).' };
    }

    return this.refuse(intent, 'No approval token for this spending action.');
  }

  private refuse(intent: SpendIntent, reason: string): GuardDecision {
    const approval = this.store.request(intent);
    return {
      allowed: false,
      approvalId: approval.id,
      reason,
      guidance:
        'Do not attempt this action again. It has been queued as approval ' +
        approval.id +
        ' with the cost, the reason and free alternatives. Continue with work that does not spend money.',
    };
  }
}
