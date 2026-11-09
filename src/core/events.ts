import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db.ts';
import type { AppPaths } from './config.ts';
import { nowIso, redactSecrets, redactValue, truncate } from './util.ts';

export type EventLevel = 'debug' | 'info' | 'warn' | 'error';

export interface EmitEvent {
  companyId?: string | null;
  level?: EventLevel;
  agent?: string | null;
  taskId?: string | null;
  type: string;
  message: string;
  data?: unknown;
}

export interface EventRow {
  id: number;
  company_id: string | null;
  at: string;
  level: EventLevel;
  agent: string | null;
  task_id: string | null;
  type: string;
  message: string;
  data_json: string | null;
}

const LEVEL_ORDER: Record<EventLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * The activity feed. Writes to SQLite (for the dashboard) and to a daily JSONL
 * file (for the operator's grep/archive convenience), redacting secrets first.
 */
export class EventLog {
  private readonly db: Db;
  private readonly paths: AppPaths;
  private readonly minLevel: EventLevel;
  private readonly maxLogBytes = 8 * 1024 * 1024;
  private warnedAboutSize = false;

  constructor(db: Db, paths: AppPaths, minLevel: EventLevel = 'info') {
    this.db = db;
    this.paths = paths;
    this.minLevel = minLevel;
  }

  emit(event: EmitEvent): void {
    const level = event.level ?? 'info';
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.minLevel]) return;

    const at = nowIso();
    const message = truncate(redactSecrets(event.message), 2000);
    const data = event.data === undefined ? null : JSON.stringify(redactValue(event.data));
    this.db
      .prepare(
        `INSERT INTO events (company_id, at, level, agent, task_id, type, message, data_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.companyId ?? null,
        at,
        level,
        event.agent ?? null,
        event.taskId ?? null,
        event.type,
        message,
        data,
      );

    this.appendToFile({ at, level, type: event.type, message, agent: event.agent, data });
  }

  private appendToFile(entry: Record<string, unknown>): void {
    try {
      fs.mkdirSync(this.paths.logsDir, { recursive: true });
      const file = path.join(this.paths.logsDir, 'app-' + nowIso().slice(0, 10) + '.log');
      if (!this.warnedAboutSize && fs.existsSync(file) && fs.statSync(file).size > this.maxLogBytes) {
        fs.renameSync(file, file + '.1');
        this.warnedAboutSize = true;
      }
      fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
    } catch {
      /* logging must never take the app down */
    }
  }

  recent(options: { companyId?: string | null; limit?: number; afterId?: number } = {}): EventRow[] {
    const limit = Math.min(500, Math.max(1, options.limit ?? 100));
    // A company feed also carries system-wide events (startup, watchdog,
    // quiet hours) so the operator can see why nothing is running.
    if (options.afterId !== undefined) {
      return this.db
        .prepare(
          `SELECT * FROM events
           WHERE id > ? AND (? IS NULL OR company_id = ? OR company_id IS NULL)
           ORDER BY id ASC LIMIT ?`,
        )
        .all(options.afterId, options.companyId ?? null, options.companyId ?? null, limit) as unknown as EventRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM events
         WHERE (? IS NULL OR company_id = ? OR company_id IS NULL)
         ORDER BY id DESC LIMIT ?`,
      )
      .all(options.companyId ?? null, options.companyId ?? null, limit) as unknown as EventRow[];
  }

  count(companyId?: string | null): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM events WHERE (? IS NULL OR company_id = ?)')
      .get(companyId ?? null, companyId ?? null) as { n: number };
    return row.n;
  }
}
