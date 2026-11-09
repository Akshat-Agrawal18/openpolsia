import type { Db } from './db.ts';
import { transaction } from './db.ts';
import { isoFromNow, newId, nowIso } from './util.ts';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'paused'
  | 'done'
  | 'failed'
  | 'cancelled';

export const OPEN_STATUSES: TaskStatus[] = ['queued', 'running', 'awaiting_approval', 'paused'];

export interface TaskRow {
  id: string;
  company_id: string;
  goal_id: string | null;
  agent: string;
  kind: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: number;
  attempts: number;
  max_attempts: number;
  next_run_at: string;
  lease_until: string | null;
  approval_id: string | null;
  result_json: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface EnqueueTask {
  companyId: string;
  goalId?: string | null;
  agent: string;
  kind: string;
  title: string;
  description: string;
  priority?: number;
  maxAttempts?: number;
  delayMs?: number;
}

export interface TaskCounts {
  queued: number;
  running: number;
  awaiting_approval: number;
  paused: number;
  done: number;
  failed: number;
  cancelled: number;
  open: number;
}

const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 30 * 60_000;

/**
 * Durable task queue. Claims are made inside BEGIN IMMEDIATE so a second tick
 * (or a second process) can never take the same task. Leases make recovery
 * from a crash a matter of time, not of signal handlers.
 */
export class TaskQueue {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  enqueue(task: EnqueueTask): TaskRow {
    const now = nowIso();
    const id = newId('task');
    this.db
      .prepare(
        `INSERT INTO tasks (id, company_id, goal_id, agent, kind, title, description, status,
           priority, attempts, max_attempts, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        task.companyId,
        task.goalId ?? null,
        task.agent,
        task.kind,
        task.title,
        task.description,
        task.priority ?? 0,
        task.maxAttempts ?? 3,
        isoFromNow(task.delayMs ?? 0),
        now,
        now,
      );
    return this.get(id) as TaskRow;
  }

  get(id: string): TaskRow | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return (row as unknown as TaskRow) ?? null;
  }

  list(options: { companyId?: string; status?: TaskStatus; limit?: number } = {}): TaskRow[] {
    const limit = Math.min(500, Math.max(1, options.limit ?? 200));
    if (options.status) {
      return this.db
        .prepare('SELECT * FROM tasks WHERE status = ? ORDER BY priority DESC, created_at DESC LIMIT ?')
        .all(options.status, limit) as unknown as TaskRow[];
    }
    if (options.companyId) {
      return this.db
        .prepare('SELECT * FROM tasks WHERE company_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(options.companyId, limit) as unknown as TaskRow[];
    }
    return this.db
      .prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as TaskRow[];
  }

  /** Atomically take the best ready task and lease it. */
  claim(leaseSeconds: number): TaskRow | null {
    const now = nowIso();
    const leaseUntil = isoFromNow(leaseSeconds * 1000);
    return transaction(this.db, () => {
      const candidate = this.db
        .prepare(
          `SELECT id FROM tasks
           WHERE status = 'queued' AND next_run_at <= ?
           ORDER BY priority DESC, next_run_at ASC, created_at ASC
           LIMIT 1`,
        )
        .get(now) as { id: string } | undefined;
      if (!candidate) return null;
      const updated = this.db
        .prepare(
          `UPDATE tasks
           SET status = 'running', attempts = attempts + 1, lease_until = ?, updated_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(leaseUntil, now, candidate.id);
      if (Number(updated.changes) === 0) return null;
      return this.get(candidate.id);
    });
  }

  heartbeat(taskId: string, leaseSeconds: number): void {
    this.db
      .prepare("UPDATE tasks SET lease_until = ?, updated_at = ? WHERE id = ? AND status = 'running'")
      .run(isoFromNow(leaseSeconds * 1000), nowIso(), taskId);
  }

  complete(taskId: string, result: unknown): void {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE tasks SET status = 'done', result_json = ?, error = NULL, lease_until = NULL,
           updated_at = ?, finished_at = ? WHERE id = ?`,
      )
      .run(result === undefined ? null : JSON.stringify(result), now, now, taskId);
  }

  /** Retry with exponential backoff, or give up after max_attempts. */
  fail(taskId: string, error: string, options: { retryable?: boolean } = {}): TaskStatus {
    const task = this.get(taskId);
    if (!task) return 'failed';
    const retryable = options.retryable ?? true;
    const now = nowIso();
    if (retryable && task.attempts < task.max_attempts) {
      const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, task.attempts - 1));
      this.db
        .prepare(
          `UPDATE tasks SET status = 'queued', error = ?, next_run_at = ?, lease_until = NULL,
             updated_at = ? WHERE id = ?`,
        )
        .run(error.slice(0, 4000), isoFromNow(delay), now, taskId);
      return 'queued';
    }
    this.db
      .prepare(
        `UPDATE tasks SET status = 'failed', error = ?, lease_until = NULL, updated_at = ?,
           finished_at = ? WHERE id = ?`,
      )
      .run(error.slice(0, 4000), now, now, taskId);
    return 'failed';
  }

  setStatus(taskId: string, status: TaskStatus, extra: { error?: string } = {}): void {
    const now = nowIso();
    const finished = ['done', 'failed', 'cancelled'].includes(status) ? now : null;
    this.db
      .prepare(
        `UPDATE tasks SET status = ?, error = COALESCE(?, error), lease_until = NULL,
           updated_at = ?, finished_at = COALESCE(?, finished_at) WHERE id = ?`,
      )
      .run(status, extra.error ?? null, now, finished, taskId);
  }

  /**
   * Park a task until a specific time without treating it as a failure. The
   * claim incremented attempts, so the increment is reversed here: waiting for
   * the cost-quiet window to close must never burn retries.
   */
  defer(taskId: string, untilIso: string): void {
    this.db
      .prepare(
        `UPDATE tasks
         SET status = 'queued', next_run_at = ?, lease_until = NULL,
             attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(untilIso, nowIso(), taskId);
  }

  /** Requeue immediately (operator "run now" / approval granted). */
  requeueNow(taskId: string, options: { clearApproval?: boolean; resetAttempts?: boolean } = {}): void {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE tasks SET status = 'queued', next_run_at = ?, lease_until = NULL,
           approval_id = CASE WHEN ? THEN NULL ELSE approval_id END,
           attempts = CASE WHEN ? THEN 0 ELSE attempts END,
           updated_at = ? WHERE id = ?`,
      )
      .run(now, options.clearApproval ? 1 : 0, options.resetAttempts ? 1 : 0, now, taskId);
  }

  markAwaitingApproval(taskId: string, approvalId: string): void {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE tasks SET status = 'awaiting_approval', approval_id = ?, lease_until = NULL,
           updated_at = ? WHERE id = ?`,
      )
      .run(approvalId, now, taskId);
  }

  /**
   * Crash recovery: running tasks whose lease expired are requeued or failed.
   * Returns the rows touched so the caller can emit events.
   */
  releaseExpiredLeases(): TaskRow[] {
    const now = nowIso();
    const expired = this.db
      .prepare("SELECT * FROM tasks WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ?")
      .all(now) as unknown as TaskRow[];
    for (const task of expired) {
      if (task.attempts >= task.max_attempts) {
        this.db
          .prepare(
            `UPDATE tasks SET status = 'failed', lease_until = NULL, updated_at = ?, finished_at = ?,
               error = 'lease expired; attempts exhausted' WHERE id = ?`,
          )
          .run(now, now, task.id);
      } else {
        const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, task.attempts - 1));
        this.db
          .prepare(
            `UPDATE tasks SET status = 'queued', lease_until = NULL, next_run_at = ?, updated_at = ?,
               error = 'lease expired; requeued' WHERE id = ?`,
          )
          .run(isoFromNow(delay), now, task.id);
      }
    }
    return expired;
  }

  counts(companyId?: string): TaskCounts {
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS n FROM tasks WHERE (? IS NULL OR company_id = ?) GROUP BY status`,
      )
      .all(companyId ?? null, companyId ?? null) as unknown as Array<{ status: TaskStatus; n: number }>;
    const counts: TaskCounts = {
      queued: 0,
      running: 0,
      awaiting_approval: 0,
      paused: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
      open: 0,
    };
    for (const row of rows) counts[row.status] = row.n;
    counts.open =
      counts.queued + counts.running + counts.awaiting_approval + counts.paused;
    return counts;
  }

  hasPending(companyId: string, kinds: string[]): boolean {
    if (kinds.length === 0) return false;
    const placeholders = kinds.map(() => '?').join(',');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM tasks
         WHERE company_id = ? AND kind IN (${placeholders})
           AND status IN ('queued','running','awaiting_approval')`,
      )
      .get(companyId, ...kinds) as { n: number };
    return row.n > 0;
  }

  openCount(companyId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM tasks WHERE company_id = ?
         AND status IN ('queued','running','awaiting_approval','paused')`,
      )
      .get(companyId) as { n: number };
    return row.n;
  }

  pendingByTask(taskId: string): TaskRow | null {
    return this.get(taskId);
  }

  /** How many tasks (of any state) reference this goal. */
  countForGoal(goalId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE goal_id = ?').get(goalId) as {
      n: number;
    };
    return row.n;
  }

  openForGoal(goalId: string): number {
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS n FROM tasks WHERE goal_id = ? AND status IN (\'queued\',\'running\',\'awaiting_approval\',\'paused\')',
      )
      .get(goalId) as { n: number };
    return row.n;
  }
}
