import os from 'node:os';
import { freeMemory, type ResourceBudget, type WatchdogConfig } from './config.ts';
import { nowIso } from './util.ts';

export interface ResourceSample {
  at: string;
  rssBytes: number;
  heapUsedBytes: number;
  externalBytes: number;
  systemFreeBytes: number;
  systemTotalBytes: number;
  cpuPercent: number;
  budgetBytes: number;
}

function readCpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
  }
  return { idle, total };
}

/** CPU percentage from deltas, so we never report a lifetime average. */
export class CpuSampler {
  private previous = readCpuTimes();

  percent(): number {
    const current = readCpuTimes();
    const idleDelta = current.idle - this.previous.idle;
    const totalDelta = current.total - this.previous.total;
    this.previous = current;
    if (totalDelta <= 0) return 0;
    const busy = Math.max(0, totalDelta - idleDelta);
    return Math.round((busy / totalDelta) * 1000) / 10;
  }
}

export function sampleResources(budgetBytes: number, cpu: CpuSampler): ResourceSample {
  const usage = process.memoryUsage();
  return {
    at: nowIso(),
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    externalBytes: usage.external,
    systemFreeBytes: freeMemory(),
    systemTotalBytes: os.totalmem(),
    cpuPercent: cpu.percent(),
    budgetBytes,
  };
}

export interface ResourceMonitorOptions {
  budget: ResourceBudget;
  watchdog: WatchdogConfig;
  onSample?: (sample: ResourceSample) => void;
}

/**
 * Samples the process and the machine on a timer and keeps a short history for
 * the dashboard. It never kills work itself: the watchdog decides, the
 * orchestrator acts.
 */
export class ResourceMonitor {
  readonly budget: ResourceBudget;
  readonly config: WatchdogConfig;
  private readonly cpu = new CpuSampler();
  private readonly onSample: ((sample: ResourceSample) => void) | undefined;
  private timer: NodeJS.Timeout | null = null;
  private history: ResourceSample[] = [];
  private latestSample: ResourceSample | null = null;

  constructor(options: ResourceMonitorOptions) {
    this.budget = options.budget;
    this.config = options.watchdog;
    this.onSample = options.onSample;
  }

  sampleNow(): ResourceSample {
    const sample = sampleResources(this.budget.effectiveBytes, this.cpu);
    this.latestSample = sample;
    this.history.push(sample);
    if (this.history.length > 120) this.history.shift();
    this.onSample?.(sample);
    return sample;
  }

  latest(): ResourceSample | null {
    return this.latestSample;
  }

  recent(limit = 60): ResourceSample[] {
    return this.history.slice(-limit);
  }

  start(): void {
    if (this.timer) return;
    this.sampleNow();
    this.timer = setInterval(() => this.sampleNow(), this.config.sampleMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
