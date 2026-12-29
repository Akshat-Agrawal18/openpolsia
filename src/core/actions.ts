import { transaction, type Db } from './db.ts';
import type { RateDecision } from './rateLimit.ts';
import { newId, nowIso } from './util.ts';

export interface ActionRow {
  id: string;
  company_id: string;
  kind: string;
  dedupe_key: string;
  status: string;
  external_id: string | null;
  created_at: string;
}

/**
 * Ledger of externally visible side effects. The unique dedupe_key is what
 * makes a retried task idempotent: a second run finds the first result instead
 * of publishing or sending twice.
 */
export class ActionLedger {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  find(dedupeKey: string): ActionRow | null {
    const row = this.db.prepare('SELECT * FROM actions WHERE dedupe_key = ?').get(dedupeKey);
    return (row as unknown as ActionRow) ?? null;
  }

  /**
   * Claim a side effect before performing it: dedupe first, then the rate check,
   * then a 'pending' row that counts against caps. Atomic, so concurrent agents
   * cannot both pass. A row left by a crash stays and blocks a blind resend.
   */
  reserve(
    input: { companyId: string; kind: string; dedupeKey: string },
    check: () => RateDecision,
  ): { existing: ActionRow } | { existing: null; rate: RateDecision } {
    return transaction(this.db, () => {
      const existing = this.find(input.dedupeKey);
      if (existing) return { existing };
      const rate = check();
      if (rate.allowed) this.record({ ...input, status: 'pending' });
      return { existing: null, rate };
    });
  }

  /** Give a claim back after a failed attempt. Completed actions are never removed. */
  release(dedupeKey: string): void {
    this.db.prepare("DELETE FROM actions WHERE dedupe_key = ? AND status = 'pending'").run(dedupeKey);
  }

  record(input: {
    companyId: string;
    kind: string;
    dedupeKey: string;
    status: string;
    externalId?: string | null;
  }): ActionRow {
    const existing = this.find(input.dedupeKey);
    if (existing) {
      this.db
        .prepare('UPDATE actions SET status = ?, external_id = COALESCE(?, external_id) WHERE id = ?')
        .run(input.status, input.externalId ?? null, existing.id);
      return this.find(input.dedupeKey) as ActionRow;
    }
    const id = newId('act');
    this.db
      .prepare(
        'INSERT INTO actions (id, company_id, kind, dedupe_key, status, external_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, input.companyId, input.kind, input.dedupeKey, input.status, input.externalId ?? null, nowIso());
    return this.find(input.dedupeKey) as ActionRow;
  }

  latest(companyId: string, kind: string): ActionRow | null {
    const row = this.db
      .prepare('SELECT * FROM actions WHERE company_id = ? AND kind = ? ORDER BY created_at DESC LIMIT 1')
      .get(companyId, kind);
    return (row as unknown as ActionRow) ?? null;
  }

  countToday(companyId: string, kind: string): number {
    const since = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z';
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS n FROM actions WHERE company_id = ? AND kind = ? AND created_at >= ?',
      )
      .get(companyId, kind, since) as { n: number };
    return row.n;
  }
}
