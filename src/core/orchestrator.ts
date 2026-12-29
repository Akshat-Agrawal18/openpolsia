import fs from 'node:fs';
import type { ResourceBudget, AppConfig } from './config.ts';
import { ResourceMonitor } from './resources.ts';
import { Watchdog, type WatchdogVerdict } from './watchdog.ts';
import { describeBlock, type ModelSchedule } from './schedule.ts';
import type { TaskQueue, TaskRow } from './queue.ts';
import type { CompanyStore, CompanyRow } from './company.ts';
import type { EventLog } from './events.ts';
import type { RunnerDeps } from '../agents/runner.ts';
import { runTask } from '../agents/runner.ts';
import { isoFromNow, nowIso, truncate } from './util.ts';

export type RunnerBase = Omit<RunnerDeps, 'signal'>;

export interface IntegrationProbe {
  isConnected(provider: 'google' | 'linkedin' | 'meta'): boolean;
}

export interface OrchestratorOptions {
  config: AppConfig;
  budget: ResourceBudget;
  monitor: ResourceMonitor;
  watchdog: Watchdog;
  queue: TaskQueue;
  store: CompanyStore;
  events: EventLog;
  runner: RunnerBase;
  integrations?: IntegrationProbe;
  /** UTC windows in which no model request may start. */
  schedule?: ModelSchedule;
}

/**
 * The supervisor. One timer, one process, no per-agent daemons. Each tick:
 * sample resources, recover expired leases, do cadence work when healthy, then
 * dispatch up to the concurrency ceiling.
 */
export class Orchestrator {
  private readonly options: OrchestratorOptions;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = new Map<string, Promise<unknown>>();
  private abort = new AbortController();
  private ticking = false;
  private stopping = false;
  private quietActive = false;
  private lastSampleAt = 0;
  private verdict: WatchdogVerdict | null = null;
  private readonly dispatchCeiling: number;

  constructor(options: OrchestratorOptions) {
    this.options = options;
    this.dispatchCeiling = Math.max(
      1,
      Math.min(options.config.autonomy.maxConcurrentAgents, options.budget.concurrency),
    );
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  get concurrency(): number {
    return this.dispatchCeiling;
  }

  /** True while a run for this task is still going, whatever its row says. */
  isRunning(taskId: string): boolean {
    return this.inFlight.has(taskId);
  }

  state(): {
    state: string;
    canDispatch: boolean;
    reasons: string[];
    inFlight: number;
    quietHours: { blocked: boolean; resumesAt: string | null };
  } {
    const schedule = this.options.schedule;
    const blocked = schedule ? schedule.isBlocked() : false;
    return {
      state: this.verdict?.state ?? 'ok',
      canDispatch: this.verdict?.canDispatch ?? true,
      reasons: this.verdict?.reasons ?? [],
      inFlight: this.inFlight.size,
      quietHours: {
        blocked,
        resumesAt: blocked && schedule ? schedule.nextAllowedAt().toISOString() : null,
      },
    };
  }

  start(): void {
    if (this.timer) return;
    this.options.events.emit({
      type: 'system.started',
      message:
        'OpenPolsia started. Concurrency ' + this.dispatchCeiling + ', model ' +
        this.options.config.llm.mode + ', budget ' +
        Math.round(this.options.budget.effectiveBytes / 1048576) + ' MB.',
      data: {
        budget: this.options.budget,
        conservative: this.options.budget.conservative,
        mode: this.options.config.llm.mode,
      },
    });
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.config.autonomy.tickMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.abort.abort();
    await Promise.allSettled([...this.inFlight.values()]);
  }

  /** One supervisor pass. Exposed for tests and for the tick CLI command. */
  async tick(): Promise<void> {
    if (this.stopping || this.ticking) return;
    this.ticking = true;
    try {
      this.sampleIfDue();
      this.recoverLeases();

      // Cost-quiet hours: keep recovering leases and sampling resources, but
      // start no model work and do no cadence that would imply it.
      const schedule = this.options.schedule;
      if (schedule && schedule.isBlocked()) {
        if (!this.quietActive) {
          this.quietActive = true;
          this.options.events.emit({
            type: 'llm.quiet_hours',
            message:
              describeBlock(new Date(), schedule) +
              ' Queued work stays queued and will resume automatically; no model request is started.',
            data: { resumesAt: schedule.nextAllowedAt().toISOString(), windows: schedule.describe() },
          });
        }
        return;
      }
      if (this.quietActive) {
        this.quietActive = false;
        this.options.events.emit({
          type: 'llm.quiet_resumed',
          message: 'Quiet hours ended; model work is resuming.',
          data: { windows: schedule ? schedule.describe() : 'disabled' },
        });
      }

      if (!this.canDispatch()) return;
      const company = this.options.store.active();
      if (!company) return;
      this.cadence(company);
      await this.dispatch();
    } finally {
      this.ticking = false;
    }
  }

  private sampleIfDue(): void {
    const interval = this.options.config.watchdog.sampleMs;
    if (Date.now() - this.lastSampleAt < interval && this.verdict) return;
    this.lastSampleAt = Date.now();
    const sample = this.options.monitor.sampleNow();
    const verdict = this.options.watchdog.evaluate(sample);
    this.verdict = verdict;
    const transition = verdict.transition;
    if (transition) {
      this.options.events.emit({
        level: transition.to === 'ok' ? 'info' : 'warn',
        type: 'watchdog.state',
        message:
          'Resource watchdog ' + transition.from + ' -> ' + transition.to + ' (' + transition.reason + ')',
        data: {
          state: transition.to,
          reason: transition.reason,
          rssMb: Math.round(sample.rssBytes / 1048576),
          freeMb: Math.round(sample.systemFreeBytes / 1048576),
          cpu: sample.cpuPercent,
          budgetMb: Math.round(sample.budgetBytes / 1048576),
        },
      });
    }
    if (verdict.shouldAbort) {
      // Abort in-flight model calls, then immediately arm a fresh controller so
      // work can resume as soon as the watchdog clears us.
      this.abort.abort();
      this.abort = new AbortController();
    }
  }

  private canDispatch(): boolean {
    return this.verdict?.canDispatch ?? true;
  }

  private recoverLeases(): void {
    // A slow model call can outlive its lease; work still running here is not stale.
    for (const id of this.inFlight.keys()) this.options.queue.heartbeat(id, 180);
    const expired = this.options.queue.releaseExpiredLeases();
    for (const task of expired) {
      this.options.events.emit({
        companyId: task.company_id,
        level: 'warn',
        agent: task.agent,
        taskId: task.id,
        type: task.attempts >= task.max_attempts ? 'task.failed' : 'task.recovered',
        message:
          task.attempts >= task.max_attempts
            ? 'Task failed after lease expiry: ' + task.title
            : 'Recovered task after a restart or stall: ' + task.title,
      });
    }
  }

  private cadence(company: CompanyRow): void {
    const store = this.options.store;
    const queue = this.options.queue;
    const plan = store.plan(company.id);

    if (!plan) {
      if (!queue.hasPending(company.id, ['plan'])) {
        queue.enqueue({
          companyId: company.id,
          agent: 'ceo',
          kind: 'plan',
          title: 'Create the company plan from the idea',
          description:
            'Read the operator idea and produce the initial company plan: positioning, product, market, and 1-3 measurable goals.',
          priority: 100,
        });
        this.options.events.emit({
          companyId: company.id,
          agent: 'ceo',
          type: 'cadence.plan',
          message: 'Queued the initial CEO planning task.',
        });
      }
      return;
    }

    const goal = store.currentGoal(company.id);
    if (goal) {
      this.syncGoalProgress(company.id, goal);
      const target = goal.target_value;
      const current = goal.current_value ?? 0;
      if (
        target !== null &&
        target > 0 &&
        current >= target &&
        !queue.hasPending(company.id, ['review'])
      ) {
        queue.enqueue({
          companyId: company.id,
          goalId: goal.id,
          agent: 'analyst',
          kind: 'review',
          title: 'Judge the completed goal',
          description:
            'The target for "' + goal.title + '" looks met (' + current + '/' + target +
            '). Verify the evidence and mark it met only if the evidence supports it.',
          priority: 75,
        });
        this.options.events.emit({
          companyId: company.id,
          agent: 'analyst',
          type: 'cadence.goal_met',
          message: 'Goal target reached; queued the Analyst to verify it: ' + goal.title,
        });
      }
      this.verifySiteCadence(company);
    }
    if (!goal) {
      if (!queue.hasPending(company.id, ['next-goal', 'plan'])) {
        queue.enqueue({
          companyId: company.id,
          agent: 'ceo',
          kind: 'next-goal',
          title: 'Set the next goal',
          description:
            'All previous goals are closed. Review what the company achieved and set one next goal that compounds on it.',
          priority: 90,
        });
        this.options.events.emit({
          companyId: company.id,
          agent: 'ceo',
          type: 'cadence.next_goal',
          message: 'No open goal; queued the CEO to set the next one.',
        });
      }
      return;
    }

    if (queue.countForGoal(goal.id) === 0 && !queue.hasPending(company.id, ['decompose'])) {
      queue.enqueue({
        companyId: company.id,
        goalId: goal.id,
        agent: 'ceo',
        kind: 'decompose',
        title: 'Break the current goal into tasks',
        description:
          'Goal: ' + goal.title + '. Queue 1-3 concrete tasks for specialists that move this goal forward.',
        priority: 80,
      });
      this.options.events.emit({
        companyId: company.id,
        agent: 'ceo',
        type: 'cadence.decompose',
        message: 'Queued goal decomposition for: ' + goal.title,
      });
    }

    const reviewAt = store.getSetting<string | null>('next_review_at', null);
    if (!reviewAt) {
      store.setSetting(
        'next_review_at',
        isoFromNow(this.options.config.autonomy.reviewIntervalHours * 3600000),
      );
    } else if (new Date(reviewAt).getTime() <= Date.now()) {
      if (!queue.hasPending(company.id, ['review'])) {
        queue.enqueue({
          companyId: company.id,
          goalId: goal.id,
          agent: 'analyst',
          kind: 'review',
          title: 'Review progress and metrics',
          description:
            'Snapshot metrics, judge whether the current goal is met, and recommend the next smallest experiment.',
          priority: 70,
        });
        this.options.events.emit({
          companyId: company.id,
          agent: 'analyst',
          type: 'cadence.review',
          message: 'Periodic review due; queued the Analyst.',
        });
      }
      store.setSetting(
        'next_review_at',
        isoFromNow(this.options.config.autonomy.reviewIntervalHours * 3600000),
      );
    }

    this.inboxCadence(company);
  }

  /** Keep goal progress driven by measured metrics, not by agent optimism. */
  private syncGoalProgress(companyId: string, goal: { id: string; metric: string | null; current_value: number | null }): void {
    if (!goal.metric) return;
    const latest = this.options.store
      .latestMetrics(companyId)
      .find((metric) => metric.name === goal.metric);
    if (!latest) return;
    if (latest.value === (goal.current_value ?? 0)) return;
    this.options.store.setGoalProgress(goal.id, latest.value);
    this.options.events.emit({
      companyId,
      type: 'goal.progress',
      message: 'Goal progress from metric ' + goal.metric + ': ' + latest.value,
      data: { goalId: goal.id, metric: goal.metric, value: latest.value },
    });
  }

  /**
   * If a site has been built but never successfully verified (for example it
   * was built from the CLI before the server started), ask the Engineer to
   * check it again, at most every two minutes.
   */
  private verifySiteCadence(company: CompanyRow): void {
    const sitesDir = this.options.config.paths.sitesDir;
    if (!fs.existsSync(sitesDir)) return;
    const hasSite = fs
      .readdirSync(sitesDir)
      .some((name) => fs.statSync(sitesDir + '/' + name).isDirectory());
    if (!hasSite) return;
    const served = this.options.store
      .latestMetrics(company.id)
      .find((metric) => metric.name === 'site_live');
    if (served && served.value >= 1) return;
    const last = this.options.store.getSetting<string | null>('last_site_verify_at', null);
    if (last && Date.now() - new Date(last).getTime() < 120_000) return;
    if (this.options.queue.hasPending(company.id, ['verify-site'])) return;
    this.options.queue.enqueue({
      companyId: company.id,
      agent: 'engineer',
      kind: 'verify-site',
      title: 'Verify the built site over HTTP',
      description: 'Check that the product site is reachable and report the real result.',
      priority: 65,
    });
    this.options.store.setSetting('last_site_verify_at', nowIso());
    this.options.events.emit({
      companyId: company.id,
      agent: 'engineer',
      type: 'cadence.verify_site',
      message: 'Site has not been verified over HTTP yet; queued the Engineer.',
    });
  }

  private inboxCadence(company: CompanyRow): void {
    const minutes = this.options.config.autonomy.inboxPollMinutes;
    if (minutes <= 0 || !this.options.integrations?.isConnected('google')) return;
    const lastPoll = this.options.store.getSetting<string | null>('last_inbox_poll_at', null);
    const due = !lastPoll || Date.now() - new Date(lastPoll).getTime() >= minutes * 60000;
    if (!due) return;
    if (this.options.queue.hasPending(company.id, ['poll-inbox'])) return;
    this.options.queue.enqueue({
      companyId: company.id,
      agent: 'ops',
      kind: 'poll-inbox',
      title: 'Check the company inbox',
      description:
        'Read new mail, triage it, and reply inside existing threads when a reply is warranted.',
      priority: 60,
    });
    this.options.store.setSetting('last_inbox_poll_at', nowIso());
  }

  private async dispatch(): Promise<void> {
    const queue = this.options.queue;
    let started = 0;
    while (!this.stopping && this.inFlight.size < this.dispatchCeiling && this.canDispatch()) {
      const task = queue.claim(180);
      if (!task) break;
      started += 1;
      const promise = this.runOne(task);
      this.inFlight.set(task.id, promise);
      void promise.finally(() => this.inFlight.delete(task.id));
    }
    if (started > 0) {
      this.options.events.emit({
        type: 'agents.dispatched',
        message: 'Dispatched ' + started + ' task(s); ' + this.inFlight.size + ' in flight.',
      });
    }
  }

  private async runOne(task: TaskRow): Promise<void> {
    try {
      const outcome = await runTask(task, { ...this.options.runner, signal: this.abort.signal });
      if (outcome.status === 'failed') {
        this.options.events.emit({
          companyId: task.company_id,
          level: 'warn',
          agent: task.agent,
          taskId: task.id,
          type: 'agent.outcome',
          message: 'Task failed: ' + truncate(outcome.summary, 200),
        });
      }
    } catch (error) {
      if (this.stopping) return; // shutdown race: the DB may already be closed
      const message = error instanceof Error ? error.message : String(error);
      this.options.queue.fail(task.id, message, { retryable: true });
      this.options.events.emit({
        companyId: task.company_id,
        level: 'error',
        agent: task.agent,
        taskId: task.id,
        type: 'agent.crash',
        message: 'Supervisor caught an agent crash: ' + message,
      });
    }
  }
}
