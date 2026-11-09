import type { Db } from './db.ts';
import { transaction } from './db.ts';
import { newId, nowIso } from './util.ts';

export interface CompanyRow {
  id: string;
  idea: string;
  name: string;
  mission: string;
  status: string;
  created_at: string;
}

export interface PlanRow {
  id: string;
  company_id: string;
  version: number;
  document_json: string;
  rationale: string | null;
  created_at: string;
}

export interface PlanGoal {
  title: string;
  description: string;
  metric?: string | null;
  targetValue?: number | null;
  milestones?: Array<{ title: string; description?: string; dueAt?: string | null }>;
}

export interface PlanDocument {
  companyName?: string;
  positioning?: string;
  product?: string;
  market?: string;
  goals: PlanGoal[];
  summary?: string;
}

export interface GoalRow {
  id: string;
  company_id: string;
  plan_id: string | null;
  seq: number;
  title: string;
  description: string;
  metric: string | null;
  target_value: number | null;
  current_value: number | null;
  status: string;
  created_at: string;
  met_at: string | null;
}

export interface MilestoneRow {
  id: string;
  company_id: string;
  goal_id: string | null;
  title: string;
  description: string | null;
  status: string;
  due_at: string | null;
  created_at: string;
}

export interface MetricRow {
  id: string;
  company_id: string;
  at: string;
  name: string;
  value: number;
  source: string | null;
  meta_json: string | null;
}

export class CompanyStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  create(input: { idea: string; name: string; mission: string }): CompanyRow {
    const company: CompanyRow = {
      id: newId('co'),
      idea: input.idea,
      name: input.name,
      mission: input.mission,
      status: 'active',
      created_at: nowIso(),
    };
    this.db
      .prepare('INSERT INTO companies (id, idea, name, mission, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(company.id, company.idea, company.name, company.mission, company.status, company.created_at);
    return company;
  }

  active(): CompanyRow | null {
    const row = this.db
      .prepare("SELECT * FROM companies WHERE status = 'active' ORDER BY created_at DESC LIMIT 1")
      .get();
    return (row as unknown as CompanyRow) ?? null;
  }

  get(id: string): CompanyRow | null {
    const row = this.db.prepare('SELECT * FROM companies WHERE id = ?').get(id);
    return (row as unknown as CompanyRow) ?? null;
  }

  setStatus(id: string, status: string): void {
    this.db.prepare('UPDATE companies SET status = ? WHERE id = ?').run(status, id);
  }

  plan(companyId: string): PlanRow | null {
    const row = this.db
      .prepare('SELECT * FROM plans WHERE company_id = ? ORDER BY version DESC LIMIT 1')
      .get(companyId);
    return (row as unknown as PlanRow) ?? null;
  }

  plans(companyId: string): PlanRow[] {
    return this.db
      .prepare('SELECT * FROM plans WHERE company_id = ? ORDER BY version ASC')
      .all(companyId) as unknown as PlanRow[];
  }

  /**
   * Store a new plan version. Goals from the previous plan that are still open
   * are marked superseded so the company always has one coherent direction.
   */
  savePlan(companyId: string, document: PlanDocument, rationale: string): PlanRow {
    const now = nowIso();
    return transaction(this.db, () => {
      const row = this.db
        .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM plans WHERE company_id = ?')
        .get(companyId) as { v: number };
      const version = row.v + 1;
      const plan: PlanRow = {
        id: newId('plan'),
        company_id: companyId,
        version,
        document_json: JSON.stringify(document),
        rationale,
        created_at: now,
      };
      this.db
        .prepare(
          'INSERT INTO plans (id, company_id, version, document_json, rationale, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(plan.id, plan.company_id, plan.version, plan.document_json, plan.rationale, plan.created_at);

      this.db
        .prepare("UPDATE goals SET status = 'superseded' WHERE company_id = ? AND status = 'open'")
        .run(companyId);

      const maxSeq = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM goals WHERE company_id = ?')
        .get(companyId) as { s: number };
      let seq = maxSeq.s;
      for (const goal of document.goals ?? []) {
        seq += 1;
        const goalId = newId('goal');
        this.db
          .prepare(
            `INSERT INTO goals (id, company_id, plan_id, seq, title, description, metric,
               target_value, current_value, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'open', ?)`,
          )
          .run(
            goalId,
            companyId,
            plan.id,
            seq,
            goal.title,
            goal.description,
            goal.metric ?? null,
            goal.targetValue ?? null,
            now,
          );
        for (const milestone of goal.milestones ?? []) {
          this.addMilestone(companyId, goalId, milestone);
        }
      }
      return plan;
    });
  }

  addGoal(companyId: string, goal: PlanGoal, planId: string | null): GoalRow {
    const now = nowIso();
    const maxSeq = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM goals WHERE company_id = ?')
      .get(companyId) as { s: number };
    const row: GoalRow = {
      id: newId('goal'),
      company_id: companyId,
      plan_id: planId,
      seq: maxSeq.s + 1,
      title: goal.title,
      description: goal.description,
      metric: goal.metric ?? null,
      target_value: goal.targetValue ?? null,
      current_value: 0,
      status: 'open',
      created_at: now,
      met_at: null,
    };
    this.db
      .prepare(
        `INSERT INTO goals (id, company_id, plan_id, seq, title, description, metric,
           target_value, current_value, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'open', ?)`,
      )
      .run(
        row.id,
        row.company_id,
        row.plan_id,
        row.seq,
        row.title,
        row.description,
        row.metric,
        row.target_value,
        row.created_at,
      );
    for (const milestone of goal.milestones ?? []) {
      this.addMilestone(companyId, row.id, milestone);
    }
    return row;
  }

  goals(companyId: string): GoalRow[] {
    return this.db
      .prepare('SELECT * FROM goals WHERE company_id = ? ORDER BY seq ASC')
      .all(companyId) as unknown as GoalRow[];
  }

  currentGoal(companyId: string): GoalRow | null {
    const row = this.db
      .prepare("SELECT * FROM goals WHERE company_id = ? AND status = 'open' ORDER BY seq ASC LIMIT 1")
      .get(companyId);
    return (row as unknown as GoalRow) ?? null;
  }

  goal(id: string): GoalRow | null {
    const row = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
    return (row as unknown as GoalRow) ?? null;
  }

  completeGoal(goalId: string, currentValue?: number | null): GoalRow | null {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE goals SET status = 'met', met_at = ?, current_value = COALESCE(?, current_value)
         WHERE id = ? AND status = 'open'`,
      )
      .run(now, currentValue ?? null, goalId);
    return this.goal(goalId);
  }

  setGoalProgress(goalId: string, value: number): void {
    this.db.prepare('UPDATE goals SET current_value = ? WHERE id = ?').run(value, goalId);
  }

  addMilestone(
    companyId: string,
    goalId: string | null,
    milestone: { title: string; description?: string; dueAt?: string | null },
  ): MilestoneRow {
    const row: MilestoneRow = {
      id: newId('ms'),
      company_id: companyId,
      goal_id: goalId,
      title: milestone.title,
      description: milestone.description ?? null,
      status: 'pending',
      due_at: milestone.dueAt ?? null,
      created_at: nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO milestones (id, company_id, goal_id, title, description, status, due_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.company_id, row.goal_id, row.title, row.description, row.status, row.due_at, row.created_at);
    return row;
  }

  milestones(goalId: string): MilestoneRow[] {
    return this.db
      .prepare('SELECT * FROM milestones WHERE goal_id = ? ORDER BY created_at ASC')
      .all(goalId) as unknown as MilestoneRow[];
  }

  completeMilestone(id: string): void {
    this.db.prepare("UPDATE milestones SET status = 'done' WHERE id = ?").run(id);
  }

  recordMetric(companyId: string, name: string, value: number, source = 'agent', meta?: unknown): void {
    this.db
      .prepare('INSERT INTO metrics (id, company_id, at, name, value, source, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        newId('metric'),
        companyId,
        nowIso(),
        name,
        value,
        source,
        meta === undefined ? null : JSON.stringify(meta),
      );
  }

  metricSeries(companyId: string, name: string, limit = 50): MetricRow[] {
    return this.db
      .prepare('SELECT * FROM metrics WHERE company_id = ? AND name = ? ORDER BY rowid DESC LIMIT ?')
      .all(companyId, name, limit) as unknown as MetricRow[];
  }

  /**
   * Latest value per metric name. Ordering must use rowid: metric ids are
   * random strings, so MAX(id) would return an arbitrary row, not the newest.
   */
  latestMetrics(companyId: string): Array<{ name: string; value: number; at: string }> {
    return this.db
      .prepare(
        `SELECT m.name AS name, m.value AS value, m.at AS at FROM metrics m
         JOIN (
           SELECT name, MAX(rowid) AS max_rowid FROM metrics WHERE company_id = ? GROUP BY name
         ) latest ON m.rowid = latest.max_rowid`,
      )
      .all(companyId) as unknown as Array<{ name: string; value: number; at: string }>;
  }

  addNote(companyId: string, kind: string, text: string): void {
    this.db
      .prepare('INSERT INTO notes (id, company_id, kind, text, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(newId('note'), companyId, kind, text, nowIso());
  }

  notes(companyId: string, limit = 20): Array<{ id: string; kind: string; text: string; created_at: string }> {
    return this.db
      .prepare('SELECT id, kind, text, created_at FROM notes WHERE company_id = ? ORDER BY id DESC LIMIT ?')
      .all(companyId, limit) as unknown as Array<{
      id: string;
      kind: string;
      text: string;
      created_at: string;
    }>;
  }

  getSetting<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), nowIso());
  }
}
