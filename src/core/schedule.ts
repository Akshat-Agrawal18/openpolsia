/**
 * Quiet hours: windows (UTC) in which OpenPolsia must not start a model
 * request. Times are minute-granular and start-inclusive / end-exclusive.
 */

export interface QuietWindow {
  startMinute: number;
  endMinute: number;
  label: string;
}

export interface ParsedQuietHours {
  enabled: boolean;
  windows: QuietWindow[];
}

export interface ModelSchedule {
  isBlocked(at?: Date): boolean;
  nextAllowedAt(at?: Date): Date;
  describe(): string;
}

const TIME_PATTERN = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const DISABLED_PATTERN = /^(off|none|disabled|false)$/i;

export function parseClock(label: string): number {
  const match = TIME_PATTERN.exec(label.trim());
  if (!match) throw new Error('Invalid time "' + label + '": expected HH:MM (UTC, 24h).');
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatMinute(minute: number): string {
  const hours = Math.floor(minute / 60) % 24;
  const minutes = minute % 60;
  return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0');
}

/**
 * Parse "00:30-04:30,05:30-10:30". An empty value (or off/none/disabled)
 * disables the constraint. A malformed value throws: silently dropping a
 * cost-safety window would be worse than refusing to start.
 */
export function parseQuietHours(spec: string): ParsedQuietHours {
  const trimmed = (spec ?? '').trim();
  if (trimmed === '' || DISABLED_PATTERN.test(trimmed)) return { enabled: false, windows: [] };

  const windows: QuietWindow[] = [];
  for (const rawEntry of trimmed.split(',')) {
    const entry = rawEntry.trim();
    if (entry === '') continue;
    const dash = entry.indexOf('-');
    if (dash <= 0) {
      throw new Error('Invalid LLM_QUIET_HOURS entry "' + entry + '": expected HH:MM-HH:MM (UTC).');
    }
    const startLabel = entry.slice(0, dash).trim();
    const endLabel = entry.slice(dash + 1).trim();
    const startMinute = parseClock(startLabel);
    const endMinute = parseClock(endLabel);
    if (startMinute === endMinute) {
      throw new Error('Invalid LLM_QUIET_HOURS entry "' + entry + '": start and end are identical.');
    }
    windows.push({
      startMinute,
      endMinute,
      label: formatMinute(startMinute) + '-' + formatMinute(endMinute),
    });
  }
  if (windows.length === 0) return { enabled: false, windows: [] };

  // A schedule that never opens would make the company permanently silent:
  // refuse it at parse time instead of discovering it at request time.
  let hasOpenMinute = false;
  for (let minute = 0; minute < 24 * 60; minute++) {
    if (!contains(windows, minute)) {
      hasOpenMinute = true;
      break;
    }
  }
  if (!hasOpenMinute) {
    throw new Error('LLM_QUIET_HOURS covers the entire day; leave at least one open UTC minute.');
  }
  return { enabled: true, windows };
}

function contains(windows: QuietWindow[], minute: number): boolean {
  for (const window of windows) {
    if (window.startMinute < window.endMinute) {
      if (minute >= window.startMinute && minute < window.endMinute) return true;
    } else {
      if (minute >= window.startMinute || minute < window.endMinute) return true;
    }
  }
  return false;
}

export function isQuietMinute(windows: QuietWindow[], at: Date): boolean {
  return contains(windows, at.getUTCHours() * 60 + at.getUTCMinutes());
}

export function nextAllowedMinuteDate(windows: QuietWindow[], at: Date): Date {
  if (!isQuietMinute(windows, at)) return new Date(at);
  const start = new Date(at.getTime());
  start.setUTCSeconds(0, 0);
  if (start.getTime() < at.getTime()) start.setUTCMinutes(start.getUTCMinutes() + 1);
  for (let i = 0; i <= 24 * 60; i++) {
    const candidate = new Date(start.getTime() + i * 60_000);
    if (!isQuietMinute(windows, candidate)) return candidate;
  }
  throw new Error('LLM_QUIET_HOURS covers the entire day; no allowed minute exists.');
}

export class QuietHours implements ModelSchedule {
  enabled = false;
  windows: QuietWindow[] = [];
  spec = '';

  constructor(parsed: ParsedQuietHours & { spec?: string }) {
    this.update(parsed);
  }

  /** Switching model provider can change the windows while the app runs. */
  update(parsed: ParsedQuietHours & { spec?: string }): void {
    this.enabled = parsed.enabled;
    this.windows = parsed.windows;
    this.spec = parsed.spec ?? parsed.windows.map((window) => window.label).join(',');
  }

  isBlocked(at: Date = new Date()): boolean {
    return this.enabled && isQuietMinute(this.windows, at);
  }

  nextAllowedAt(at: Date = new Date()): Date {
    if (!this.enabled) return new Date(at);
    return nextAllowedMinuteDate(this.windows, at);
  }

  describe(): string {
    if (!this.enabled) return 'disabled';
    return this.windows.map((window) => window.label).join(' and ') + ' UTC';
  }
}

export function describeBlock(now: Date, schedule: ModelSchedule): string {
  const resumes = schedule.nextAllowedAt(now);
  return 'Model calls paused until ' + resumes.toISOString() + ' (quiet hours ' + schedule.describe() + ').';
}
