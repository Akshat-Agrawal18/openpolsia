import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseQuietHours, type QuietWindow } from './schedule.ts';
import { belongsToAnother, findProvider, PROVIDERS, trimUrl } from './providers.ts';

export const MIB = 1024 * 1024;
export const GIB = 1024 * MIB;

/** Paths the app owns. Everything mutable lives under data/ and workspace/. */
export interface AppPaths {
  root: string;
  dataDir: string;
  dbPath: string;
  secretsDir: string;
  tokenStorePath: string;
  keyPath: string;
  workspaceDir: string;
  sitesDir: string;
  logsDir: string;
  contentDir: string;
  dashboardDir: string;
  /** Optional, gitignored: the operator's own writing voice for emails and posts. */
  voiceFile: string;
}

export interface LlmConfig {
  mode: 'live' | 'mock';
  /** A preset id from providers.ts. */
  provider: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  strategyModel: string;
  maxOutputTokens: number;
  timeoutMs: number;
  /** UTC windows in which no model request may start. */
  quietHours: { enabled: boolean; windows: QuietWindow[]; spec: string };
  /** Max input+output tokens per UTC day across all agents. 0 disables the cap. */
  dailyTokenBudget: number;
  /** Where today's token count is persisted so restarts cannot reset the budget. */
  usageFile: string;
}

export interface WatchdogConfig {
  ramCapPercent: number;
  reserveBytes: number;
  cpuPausePercent: number;
  triggerSamples: number;
  resumeSamples: number;
  sampleMs: number;
}

export interface AutonomyConfig {
  maxConcurrentAgents: number;
  maxConcurrentBuilds: number;
  tickMs: number;
  reviewIntervalHours: number;
  inboxPollMinutes: number;
  maxAgentSteps: number;
}

export interface GuardConfig {
  allowSpend: boolean;
  dailyEmailSendCap: number;
  dailySocialPostCap: number;
  emailReplyOnlyInThreads: boolean;
  /** Anything above this is refused outright instead of being queued for approval. */
  spendHardLimitUsd: number;
}

export interface IntegrationsConfig {
  google: { clientId: string; clientSecret: string };
  bluesky: { handle: string; appPassword: string };
  telegram: { botToken: string; chatId: string };
  linkedin: { clientId: string; clientSecret: string; version: string };
  meta: { appId: string; appSecret: string; graphVersion: string };
  netlifyToken: string;
  cloudflareApiToken: string;
  cloudflareAccountId: string;
  githubToken: string;
}

export interface AppConfig {
  paths: AppPaths;
  llm: LlmConfig;
  server: { host: string; port: number };
  watchdog: WatchdogConfig;
  autonomy: AutonomyConfig;
  guards: GuardConfig;
  integrations: IntegrationsConfig;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  version: string;
}

/** Result of the startup resource audit. Never grows during the process. */
export interface ResourceBudget {
  totalBytes: number;
  freeAtStartupBytes: number;
  reserveBytes: number;
  capBytes: number;
  /** min(cap, total - reserve) */
  budgetBytes: number;
  /** budget adjusted down when the machine is already busy right now */
  effectiveBytes: number;
  /** reserve actually enforced: never more than the free RAM we started with */
  effectiveReserveBytes: number;
  heapLimitMb: number;
  conservative: boolean;
  concurrency: number;
  at: string;
}

const DEFAULT_ENV: Record<string, string> = {
  LLM_MAX_OUTPUT_TOKENS: '2048',
  LLM_DAILY_TOKEN_BUDGET: '1500000',
  LLM_TIMEOUT_MS: '120000',
  HOST: '127.0.0.1',
  PORT: '4319',
  RAM_CAP_PERCENT: '40',
  FREE_RAM_RESERVE_GB: '4',
  CPU_PAUSE_PERCENT: '75',
  WATCHDOG_TRIGGER_SAMPLES: '2',
  WATCHDOG_RESUME_SAMPLES: '3',
  WATCHDOG_SAMPLE_MS: '5000',
  MAX_CONCURRENT_AGENTS: '1',
  MAX_CONCURRENT_BUILDS: '1',
  TICK_MS: '3000',
  REVIEW_INTERVAL_HOURS: '12',
  INBOX_POLL_MINUTES: '15',
  MAX_AGENT_STEPS: '8',
  SPEND_HARD_LIMIT_USD: '20',
  ALLOW_SPEND: 'false',
  DAILY_EMAIL_SEND_CAP: '20',
  DAILY_SOCIAL_POST_CAP: '5',
  EMAIL_REPLY_ONLY_IN_THREADS: 'true',
  LOG_LEVEL: 'info',
};

function parseEnvFile(contents: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Minimal .env loader: real environment always wins, and the file never
 * overrides an explicitly exported value. Keeps the app dependency-free.
 */
export function loadEnvFile(root: string): void {
  for (const name of ['.env', '.env.local']) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    const parsed = parseEnvFile(fs.readFileSync(file, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}

function envStr(key: string, fallback = ''): string {
  const value = process.env[key];
  return value === undefined || value === '' ? fallback : value;
}

function envNum(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function envBool(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function resolvePaths(root: string): AppPaths {
  const dataDir = path.join(root, 'data');
  const workspaceDir = path.join(root, 'workspace');
  return {
    root,
    dataDir,
    dbPath: path.join(dataDir, 'polsia.db'),
    secretsDir: path.join(dataDir, 'secrets'),
    tokenStorePath: path.join(dataDir, 'secrets', 'oauth.enc.json'),
    keyPath: path.join(dataDir, 'secrets', 'master.key'),
    workspaceDir,
    sitesDir: path.join(workspaceDir, 'sites'),
    logsDir: path.join(root, 'logs'),
    contentDir: path.join(workspaceDir, 'content'),
    // Resolved from this module, so a test can use a temp root and still serve
    // the real dashboard assets.
    dashboardDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard'),
    voiceFile: path.join(root, 'voice.md'),
  };
}

export function ensureDirectories(paths: AppPaths): void {
  for (const dir of [
    paths.dataDir,
    paths.secretsDir,
    paths.workspaceDir,
    paths.sitesDir,
    paths.logsDir,
    paths.contentDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** DeepSeek's peak-price hours. They only make sense for DeepSeek. */
const DEEPSEEK_QUIET_HOURS = '00:30-04:30,05:30-10:30';

export interface LlmChoice {
  provider: string;
  model?: string;
  strategyModel?: string;
  baseUrl?: string;
}

/** The provider named in .env. LLM_API_KEY, LLM_MODEL and LLM_BASE_URL belong to it alone. */
export function envProvider(): string {
  return envStr('LLM_PROVIDER', 'deepseek').toLowerCase();
}

/**
 * Turn "which provider and model" into everything a call needs. A choice made
 * in the dashboard wins over .env; .env only fills in for its own provider, so
 * one provider's key or address is never sent to another.
 */
export function resolveLlm(
  choice: LlmChoice,
  savedKey = '',
): Pick<LlmConfig, 'provider' | 'apiKey' | 'baseUrl' | 'model' | 'strategyModel' | 'quietHours'> {
  const preset = findProvider(choice.provider);
  if (!preset) {
    throw new Error(
      'Unknown model provider "' + choice.provider + '". Use one of: ' + PROVIDERS.map((p) => p.id).join(', ') + ', mock.',
    );
  }
  const fromEnv = preset.id === envProvider();
  const apiKey =
    savedKey ||
    (preset.keyEnv ? envStr(preset.keyEnv) : '') ||
    (fromEnv ? envStr('LLM_API_KEY') : '');
  const envUrl = fromEnv ? envStr('LLM_BASE_URL') : '';
  const baseUrl = trimUrl(
    (preset.editableBaseUrl ? choice.baseUrl : '') ||
      (envUrl && !belongsToAnother(envUrl, preset.id) ? envUrl : '') ||
      preset.baseUrl,
  );
  const model = choice.model || (fromEnv ? envStr('LLM_MODEL') : '') || preset.defaultModel;
  const strategyModel = choice.strategyModel || (fromEnv ? envStr('LLM_MODEL_STRATEGY') : '') || model;

  const custom = envStr('LLM_QUIET_HOURS');
  const spec =
    custom && custom !== DEEPSEEK_QUIET_HOURS ? custom : preset.id === 'deepseek' ? DEEPSEEK_QUIET_HOURS : '';
  return {
    provider: preset.id,
    apiKey,
    baseUrl,
    model,
    strategyModel,
    quietHours: { ...parseQuietHours(spec), spec },
  };
}

export function loadConfig(root = process.cwd()): AppConfig {
  loadEnvFile(root);
  for (const [key, value] of Object.entries(DEFAULT_ENV)) {
    if (process.env[key] === undefined || process.env[key] === '') process.env[key] = value;
  }

  const provider = envProvider();
  const mode = envStr('LLM_MODE').toLowerCase() === 'mock' || provider === 'mock' ? 'mock' : 'live';
  const logLevel = envStr('LOG_LEVEL', 'info').toLowerCase();
  const paths = resolvePaths(root);
  const voice = envStr('WRITING_VOICE_FILE');
  if (voice) paths.voiceFile = path.resolve(root, voice);

  return {
    paths,
    llm: {
      mode,
      ...resolveLlm({ provider: provider === 'mock' ? 'deepseek' : provider }),
      maxOutputTokens: Math.max(256, envNum('LLM_MAX_OUTPUT_TOKENS', 2048)),
      timeoutMs: Math.max(5000, envNum('LLM_TIMEOUT_MS', 120000)),
      dailyTokenBudget: Math.max(0, Math.round(envNum('LLM_DAILY_TOKEN_BUDGET', 1_500_000))),
      usageFile: path.join(paths.dataDir, 'llm-usage.json'),
    },
    server: {
      host: envStr('HOST', '127.0.0.1'),
      port: clamp(envNum('PORT', 4319), 1, 65535),
    },
    watchdog: {
      ramCapPercent: clamp(envNum('RAM_CAP_PERCENT', 40), 5, 90),
      reserveBytes: Math.max(1, envNum('FREE_RAM_RESERVE_GB', 4)) * GIB,
      cpuPausePercent: clamp(envNum('CPU_PAUSE_PERCENT', 75), 10, 100),
      triggerSamples: clamp(Math.round(envNum('WATCHDOG_TRIGGER_SAMPLES', 2)), 1, 60),
      resumeSamples: clamp(Math.round(envNum('WATCHDOG_RESUME_SAMPLES', 3)), 1, 60),
      sampleMs: clamp(envNum('WATCHDOG_SAMPLE_MS', 5000), 1000, 60000),
    },
    autonomy: {
      maxConcurrentAgents: clamp(Math.round(envNum('MAX_CONCURRENT_AGENTS', 1)), 1, 8),
      maxConcurrentBuilds: clamp(Math.round(envNum('MAX_CONCURRENT_BUILDS', 1)), 1, 4),
      tickMs: clamp(envNum('TICK_MS', 3000), 500, 60000),
      reviewIntervalHours: clamp(envNum('REVIEW_INTERVAL_HOURS', 12), 0.1, 720),
      inboxPollMinutes: clamp(envNum('INBOX_POLL_MINUTES', 15), 0, 1440),
      maxAgentSteps: clamp(Math.round(envNum('MAX_AGENT_STEPS', 8)), 1, 30),
    },
    guards: {
      allowSpend: envBool('ALLOW_SPEND', false),
      dailyEmailSendCap: clamp(Math.round(envNum('DAILY_EMAIL_SEND_CAP', 20)), 0, 500),
      dailySocialPostCap: clamp(Math.round(envNum('DAILY_SOCIAL_POST_CAP', 5)), 0, 100),
      emailReplyOnlyInThreads: envBool('EMAIL_REPLY_ONLY_IN_THREADS', true),
      spendHardLimitUsd: Math.max(0, envNum('SPEND_HARD_LIMIT_USD', 20)),
    },
    integrations: {
      google: {
        clientId: envStr('GOOGLE_CLIENT_ID'),
        clientSecret: envStr('GOOGLE_CLIENT_SECRET'),
      },
      linkedin: {
        clientId: envStr('LINKEDIN_CLIENT_ID'),
        clientSecret: envStr('LINKEDIN_CLIENT_SECRET'),
        version: envStr('LINKEDIN_VERSION', '202610'),
      },
      meta: {
        appId: envStr('META_APP_ID'),
        appSecret: envStr('META_APP_SECRET'),
        graphVersion: envStr('META_GRAPH_VERSION', 'v27.0'),
      },
      bluesky: { handle: envStr('BLUESKY_HANDLE'), appPassword: envStr('BLUESKY_APP_PASSWORD') },
      telegram: { botToken: envStr('TELEGRAM_BOT_TOKEN'), chatId: envStr('TELEGRAM_CHAT_ID') },
      netlifyToken: envStr('NETLIFY_AUTH_TOKEN'),
      cloudflareApiToken: envStr('CLOUDFLARE_API_TOKEN'),
      cloudflareAccountId: envStr('CLOUDFLARE_ACCOUNT_ID'),
      githubToken: envStr('GITHUB_TOKEN'),
    },
    logLevel: (['debug', 'info', 'warn', 'error'] as const).includes(logLevel as never)
      ? (logLevel as AppConfig['logLevel'])
      : 'info',
    version: '0.7.0',
  };
}

/** macOS counts reclaimable cache as used in os.freemem(), so ask the kernel for its own free percentage. */
export function freeMemory(): number {
  if (process.platform !== 'darwin') return os.freemem();
  try {
    const level = Number(
      execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level'], { encoding: 'utf8', timeout: 1000 }),
    );
    if (level > 0 && level <= 100) return (os.totalmem() * level) / 100;
  } catch {
    /* fall back to the pessimistic figure */
  }
  return os.freemem();
}

/**
 * Startup resource audit. The cap is the smaller of the configured percentage
 * of total RAM and "total minus the reserve the operator asked us to leave".
 * If the machine is already loaded, we shrink further instead of pretending.
 */
export function computeBudget(
  config: AppConfig,
  machine: { totalBytes: number; freeBytes: number } = { totalBytes: os.totalmem(), freeBytes: freeMemory() },
): ResourceBudget {
  const total = machine.totalBytes;
  const free = machine.freeBytes;
  const reserve = config.watchdog.reserveBytes;
  const cap = (total * config.watchdog.ramCapPercent) / 100;
  const budget = Math.max(256 * MIB, Math.min(cap, total - reserve));
  const headroom = Math.max(256 * MIB, free - 768 * MIB);
  const effective = Math.max(256 * MIB, Math.min(budget, headroom));
  const effectiveReserveBytes = Math.max(256 * MIB, Math.min(reserve, free));
  const conservative = free < reserve;
  const concurrency = conservative
    ? 1
    : Math.max(1, Math.min(config.autonomy.maxConcurrentAgents, Math.floor(effective / (512 * MIB)) || 1));

  return {
    totalBytes: total,
    freeAtStartupBytes: free,
    reserveBytes: reserve,
    capBytes: cap,
    budgetBytes: budget,
    effectiveBytes: effective,
    effectiveReserveBytes,
    heapLimitMb: Math.max(256, Math.floor(effective / MIB)),
    conservative,
    concurrency,
    at: new Date().toISOString(),
  };
}

export function formatBytes(bytes: number): string {
  if (bytes >= GIB) return (bytes / GIB).toFixed(2) + ' GB';
  if (bytes >= MIB) return (bytes / MIB).toFixed(0) + ' MB';
  return (bytes / 1024).toFixed(0) + ' KB';
}
