export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

type Args = Record<string, unknown>;

function isRecord(value: unknown): value is Args {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asArgs(value: unknown): Args {
  return isRecord(value) ? value : {};
}

export function requireString(args: Args, key: string, options: { max?: number; min?: number } = {}): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolInputError('"' + key + '" must be a non-empty string.');
  }
  const trimmed = value.trim();
  if (options.min !== undefined && trimmed.length < options.min) {
    throw new ToolInputError('"' + key + '" must be at least ' + options.min + ' characters.');
  }
  if (options.max !== undefined && trimmed.length > options.max) {
    throw new ToolInputError('"' + key + '" must be at most ' + options.max + ' characters.');
  }
  return trimmed;
}

export function optionalString(args: Args, key: string, max = 4000): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ToolInputError('"' + key + '" must be a string.');
  return value.trim().slice(0, max);
}

export function requireNumber(args: Args, key: string, options: { min?: number; max?: number } = {}): number {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolInputError('"' + key + '" must be a finite number.');
  }
  if (options.min !== undefined && value < options.min) {
    throw new ToolInputError('"' + key + '" must be >= ' + options.min + '.');
  }
  if (options.max !== undefined && value > options.max) {
    throw new ToolInputError('"' + key + '" must be <= ' + options.max + '.');
  }
  return value;
}

export function optionalNumber(args: Args, key: string, fallback: number): number {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolInputError('"' + key + '" must be a finite number.');
  }
  return value;
}

export function optionalBoolean(args: Args, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new ToolInputError('"' + key + '" must be a boolean.');
  return value;
}

export function requireArray(args: Args, key: string, options: { min?: number; max?: number } = {}): unknown[] {
  const value = args[key];
  if (!Array.isArray(value)) throw new ToolInputError('"' + key + '" must be an array.');
  if (options.min !== undefined && value.length < options.min) {
    throw new ToolInputError('"' + key + '" needs at least ' + options.min + ' item(s).');
  }
  if (options.max !== undefined && value.length > options.max) {
    throw new ToolInputError('"' + key + '" allows at most ' + options.max + ' items.');
  }
  return value;
}

export function requireObject(args: Args, key: string): Args {
  const value = args[key];
  if (!isRecord(value)) throw new ToolInputError('"' + key + '" must be an object.');
  return value;
}

export function asObjectArray(items: unknown[], label: string): Args[] {
  return items.map((item, index) => {
    if (!isRecord(item)) throw new ToolInputError(label + '[' + index + '] must be an object.');
    return item;
  });
}
