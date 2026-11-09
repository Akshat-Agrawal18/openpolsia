import type { AppConfig, ResourceBudget } from './core/config.ts';
import { computeBudget, ensureDirectories, loadConfig } from './core/config.ts';
import { openDatabase, closeDatabase, type Db } from './core/db.ts';
import { CompanyStore } from './core/company.ts';
import { TaskQueue } from './core/queue.ts';
import { EventLog } from './core/events.ts';
import { ApprovalStore, SpendGuard } from './core/money.ts';
import { ResourceMonitor } from './core/resources.ts';
import { Watchdog } from './core/watchdog.ts';
import { Orchestrator } from './core/orchestrator.ts';
import { createProvider, type LlmProvider } from './core/llm.ts';
import { ToolRegistry } from './tools/registry.ts';
import { registerCompanyTools } from './tools/companyTools.ts';
import { registerSiteTools } from './tools/siteTools.ts';

export interface RuntimeOptions {
  root?: string;
  config?: AppConfig;
  provider?: LlmProvider;
}

export interface Runtime {
  config: AppConfig;
  db: Db;
  store: CompanyStore;
  queue: TaskQueue;
  events: EventLog;
  approvals: ApprovalStore;
  guard: SpendGuard;
  registry: ToolRegistry;
  provider: LlmProvider;
  budget: ResourceBudget;
  monitor: ResourceMonitor;
  watchdog: Watchdog;
  orchestrator: Orchestrator;
  close(): void;
}

/**
 * Composition root. Everything the app or a test needs is built here so the
 * HTTP layer, the CLI and the tests share exactly one wiring.
 */
export function createRuntime(options: RuntimeOptions = {}): Runtime {
  const config = options.config ?? loadConfig(options.root ?? process.cwd());
  ensureDirectories(config.paths);

  const db = openDatabase(config.paths.dbPath);
  const store = new CompanyStore(db);
  const queue = new TaskQueue(db);
  const events = new EventLog(db, config.paths, config.logLevel);
  const approvals = new ApprovalStore(db);
  const guard = new SpendGuard(approvals, config.guards);
  const budget = computeBudget(config);
  const monitor = new ResourceMonitor({ budget, watchdog: config.watchdog });
  // The watchdog never demands more headroom than the laptop had when we
  // started: if other apps already hold RAM, that is not our usage to police.
  const watchdog = new Watchdog({
    ...config.watchdog,
    reserveBytes: budget.effectiveReserveBytes,
  });

  const registry = new ToolRegistry();
  registerCompanyTools(registry);
  registerSiteTools(registry);

  const provider = options.provider ?? createProvider(config.llm);

  const orchestrator = new Orchestrator({
    config,
    budget,
    monitor,
    watchdog,
    queue,
    store,
    events,
    runner: { config, db, store, queue, events, registry, provider, approvals, guard },
  });

  return {
    config,
    db,
    store,
    queue,
    events,
    approvals,
    guard,
    registry,
    provider,
    budget,
    monitor,
    watchdog,
    orchestrator,
    close(): void {
      orchestrator.stop().catch(() => undefined);
      closeDatabase(db);
    },
  };
}
