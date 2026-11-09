import type { ResourceSample } from './resources.ts';
import type { WatchdogConfig } from './config.ts';

export type WatchdogState = 'ok' | 'throttled' | 'critical';

export interface WatchdogTransition {
  from: WatchdogState;
  to: WatchdogState;
  reason: string;
  at: string;
}

export interface WatchdogVerdict {
  state: WatchdogState;
  transition: WatchdogTransition | null;
  reasons: string[];
  canDispatch: boolean;
  shouldAbort: boolean;
  headroomRatio: number;
}

interface Counters {
  above: number;
  below: number;
}

/**
 * Pure decision logic, separated from timers so it can be tested with
 * synthetic samples. Two consecutive bad samples throttle; three good ones
 * resume, so we do not flap on a single GC spike.
 */
export class Watchdog {
  readonly config: WatchdogConfig;
  private state: WatchdogState = 'ok';
  private counters: Counters = { above: 0, below: 0 };
  private lastVerdict: WatchdogVerdict | null = null;

  constructor(config: WatchdogConfig) {
    this.config = config;
  }

  get currentState(): WatchdogState {
    return this.state;
  }

  get last(): WatchdogVerdict | null {
    return this.lastVerdict;
  }

  evaluate(sample: ResourceSample): WatchdogVerdict {
    const budget = Math.max(1, sample.budgetBytes);
    const rssRatio = sample.rssBytes / budget;
    const free = sample.systemFreeBytes;
    const reserve = this.config.reserveBytes;
    const cpuHigh = sample.cpuPercent > this.config.cpuPausePercent;

    const reasons: string[] = [];
    if (rssRatio > 0.9) reasons.push('process RSS at ' + Math.round(rssRatio * 100) + '% of budget');
    if (free < reserve) reasons.push('system free RAM below reserve');
    if (cpuHigh) reasons.push('CPU at ' + sample.cpuPercent + '%');

    const over = reasons.length > 0;
    const criticalOver = rssRatio >= 1 || free < reserve / 2;

    const from = this.state;
    let next: WatchdogState = from;

    if (from === 'ok') {
      if (over) {
        this.counters.above += 1;
        this.counters.below = 0;
        if (criticalOver || this.counters.above >= this.config.triggerSamples) {
          next = criticalOver ? 'critical' : 'throttled';
        }
      } else {
        this.counters.above = 0;
      }
    } else {
      if (criticalOver) {
        next = 'critical';
        this.counters.below = 0;
      } else if (!over) {
        this.counters.below += 1;
        this.counters.above = 0;
        if (this.counters.below >= this.config.resumeSamples) {
          next = 'ok';
          this.counters.below = 0;
        } else if (from === 'critical') {
          // CPU/RSS pressure eased but not enough to fully resume.
          next = 'throttled';
        }
      } else {
        this.counters.below = 0;
        if (from === 'critical') next = 'throttled';
      }
    }

    let transition: WatchdogTransition | null = null;
    if (next !== from) {
      transition = {
        from,
        to: next,
        reason: reasons.length > 0 ? reasons.join('; ') : 'pressure cleared',
        at: sample.at,
      };
      this.state = next;
    }

    const verdict: WatchdogVerdict = {
      state: next,
      transition,
      reasons,
      canDispatch: next === 'ok',
      shouldAbort: next === 'critical',
      headroomRatio: Math.max(0, 1 - rssRatio),
    };
    this.lastVerdict = verdict;
    return verdict;
  }

  reset(): void {
    this.state = 'ok';
    this.counters = { above: 0, below: 0 };
  }
}
