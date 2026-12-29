import { randomUUID } from 'node:crypto';

export function newId(prefix: string): string {
  return prefix + '_' + randomUUID().replace(/-/g, '').slice(0, 20);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function isoFromNow(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

export function isoAfter(iso: string, ms: number): string {
  return new Date(new Date(iso).getTime() + ms).toISOString();
}

export function msSince(iso: string | null | undefined): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  return Date.now() - new Date(iso).getTime();
}

export function hoursSince(iso: string | null | undefined): number {
  return msSince(iso) / 3_600_000;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + '…';
}

export function safeJsonParse<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** Pull the first JSON object/array out of a model reply that may add prose. */
export function extractJsonObject(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    const inner = fenced[1].trim();
    if (inner.startsWith('{') && inner.endsWith('}')) return inner;
  }
  const start = trimmed.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return trimmed.slice(start, i + 1);
    }
  }
  return null;
}

const REDACTIONS: Array<[RegExp, string]> = [
  [/(Bearer\s+)[A-Za-z0-9._\-+/=]{12,}/g, '$1[redacted]'],
  [/(sk-[A-Za-z0-9_\-]{8,})/g, '[redacted-key]'],
  [/(AIza[A-Za-z0-9_\-]{20,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,})/g, '[redacted-key]'],
  [/(ya29\.[A-Za-z0-9._\-]{10,})/g, '[redacted-google-token]'],
  [/(1\/\/[A-Za-z0-9_\-]{20,})/g, '[redacted-refresh-token]'],
  [/([A-Za-z0-9_]*(?:SECRET|TOKEN|API_KEY|PASSWORD)[A-Za-z0-9_]*\s*[=:]\s*)([^\s,;"'}]{6,})/gi, '$1[redacted]'],
  [/(client_secret=)([^&\s]+)/g, '$1[redacted]'],
  [/(code=)([A-Za-z0-9._\-]{10,})/g, '$1[redacted]'],
];

/** Best-effort scrubbing before anything reaches a log, event or the browser. */
export function redactSecrets(input: string): string {
  let out = input;
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
  return out;
}

export function redactValue<T>(value: T): T {
  if (typeof value === 'string') return redactSecrets(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (/secret|password|token|api[_-]?key/i.test(key) && typeof inner === 'string') {
        out[key] = '[redacted]';
      } else {
        out[key] = redactValue(inner);
      }
    }
    return out as unknown as T;
  }
  return value;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function stableHash(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash);
}

const NAME_PREFIXES = ['Bluepeak', 'Northwind', 'Juniper', 'Cobalt', 'Ironleaf', 'Harbor', 'Copperline', 'Sable'];
const NAME_SUFFIXES = ['Labs', 'Works', 'Studio', 'Systems'];

/** Deterministic placeholder name for the offline template provider. */
export function templateCompanyName(seed: string): string {
  const hash = stableHash(seed);
  return NAME_PREFIXES[hash % NAME_PREFIXES.length] + ' ' + NAME_SUFFIXES[(hash >> 8) % NAME_SUFFIXES.length];
}

export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'company';
}

export function percent(part: number, whole: number): number {
  if (!whole) return 0;
  return Math.round((part / whole) * 1000) / 10;
}

export class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];
  private readonly limitValue: number;

  constructor(limit: number) {
    this.limitValue = Math.max(1, limit);
  }

  get limit(): number {
    return this.limitValue;
  }

  get inUse(): number {
    return this.active;
  }

  async acquire(): Promise<void> {
    if (this.active < this.limitValue) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active++;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}
