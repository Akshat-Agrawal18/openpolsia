#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig, computeBudget, ensureDirectories, formatBytes } from './core/config.ts';
import { createRuntime, type Runtime } from './runtime.ts';
import { QuietHours } from './core/schedule.ts';
import { startApp } from './app.ts';


const argv = process.argv.slice(2);
const command = argv[0] ?? 'serve';

const USAGE = [
  'OpenPolsia - a local autonomous company builder',
  '',
  'Usage: node src/main.ts <command>',
  '',
  '  serve      Start the dashboard and the agent loop (default)',
  '  doctor     Check the environment, budget, model and integrations',
  '  seed       Create the company from an idea: seed "your idea here"',
  '  tick       Run one supervisor pass and exit',
  '  run-once   Run until the current queue is drained, then exit',
].join('\n');

function banner(runtime: Runtime, url: string, usedFallback: boolean): void {
  const budget = runtime.budget;
  const lines = [
    '',
    '  OpenPolsia ' + runtime.config.version,
    '  ---------------------------------------------',
    '  Dashboard : ' + url,
    '  Model     : ' + runtime.provider.label + ' (' + runtime.config.llm.mode + ')',
    '  Budget    : ' + formatBytes(budget.effectiveBytes) + ' of ' + formatBytes(budget.totalBytes) +
      ' system RAM, heap capped at ' + budget.heapLimitMb + ' MB',
    '  Concurrency: ' + runtime.orchestrator.concurrency + ' agent(s)',
    '  State     : ' + runtime.config.paths.dbPath,
    '',
  ];
  if (budget.conservative) {
    lines.push('  ! Low free RAM at startup: running in conservative mode (one agent, slower cadence).');
  }
  if (usedFallback) {
    lines.push('  ! No DEEPSEEK_API_KEY found: running the offline mock provider.');
    lines.push('    Add your key to .env and restart for real planning. The dashboard labels this mode clearly.');
    lines.push('');
  }
  lines.push('  Press Ctrl+C to stop. Nothing is sent anywhere unless an agent runs and an integration is connected.');
  lines.push('', '');
  process.stdout.write(lines.join('\n'));
}

async function serve(): Promise<void> {
  const config = loadConfig(process.cwd());
  ensureDirectories(config.paths);

  const needsFallback = config.llm.mode === 'deepseek' && config.llm.apiKey.trim() === '';
  if (needsFallback) config.llm.mode = 'mock';
  const provider = needsFallback ? new MockProvider() : undefined;
  const runtime = createRuntime({ config, provider });
  if (needsFallback) {
    runtime.events.emit({
      level: 'warn',
      type: 'system.mock_fallback',
      message:
        'No DEEPSEEK_API_KEY configured: started with the offline mock provider. Add a key to .env and restart for real model calls.',
    });
  }

  const app = await startApp(runtime);
  // A fresh server may be able to serve a site that failed verification earlier.
  if (runtime.store.active()) runtime.store.setSetting('last_site_verify_at', null);
  runtime.orchestrator.start();
  banner(runtime, app.url, needsFallback);

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    process.stdout.write('\n  ' + signal + ': stopping agents and the dashboard...\n');
    await runtime.orchestrator.stop();
    await app.close();
    runtime.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

function doctor(): void {
  const config = loadConfig(process.cwd());
  const budget = computeBudget(config);
  ensureDirectories(config.paths);
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];

  checks.push({
    name: 'Node version',
    ok: Number(process.versions.node.split('.')[0]) >= 22,
    detail: process.version + ' (type stripping + node:sqlite required)',
  });

  let writable = false;
  try {
    const probe = path.join(config.paths.dataDir, '.write-probe');
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe);
    writable = true;
  } catch {
    writable = false;
  }
  checks.push({ name: 'data/ writable', ok: writable, detail: config.paths.dataDir });

  checks.push({
    name: 'Model provider',
    ok: config.llm.mode === 'mock' || config.llm.apiKey.trim() !== '',
    detail:
      config.llm.mode === 'mock'
        ? 'LLM_MODE=mock (offline provider, clearly labelled in the dashboard)'
        : config.llm.apiKey
          ? config.llm.baseUrl + ' / ' + config.llm.model + ' (key present)'
          : 'DEEPSEEK_API_KEY missing. Use .env, or run LLM_MODE=mock for the offline demo.',
  });

  const free = os.freemem();
  checks.push({
    name: 'Free RAM at startup',
    ok: free >= config.watchdog.reserveBytes,
    detail:
      formatBytes(free) + ' free; reserve is ' + formatBytes(config.watchdog.reserveBytes) +
      (free < config.watchdog.reserveBytes ? ' -> conservative mode will be used' : ''),
  });

  const schedule = new QuietHours(config.llm.quietHours);
  checks.push({
    name: 'Model quiet hours',
    ok: true,
    detail:
      schedule.describe() +
      (schedule.isBlocked()
        ? ' — paused right now; next allowed request at ' + schedule.nextAllowedAt().toISOString()
        : ' — open right now'),
  });

  const integrations: Array<[string, boolean]> = [
    ['Google / Gmail OAuth client', config.integrations.google.clientId !== ''],
    ['LinkedIn OAuth client', config.integrations.linkedin.clientId !== ''],
    ['Meta app (Facebook Page + Instagram)', config.integrations.meta.appId !== ''],
    ['Bluesky app password', config.integrations.bluesky.appPassword !== ''],
    ['Telegram bot', config.integrations.telegram.botToken !== ''],
    ['GitHub token (Pages deploy)', config.integrations.githubToken !== ''],
    ['Cloudflare token (Pages deploy)', config.integrations.cloudflareApiToken !== ''],
    ['Netlify token', config.integrations.netlifyToken !== ''],
  ];

  process.stdout.write('\nOpenPolsia doctor\n=================\n');
  for (const check of checks) {
    process.stdout.write((check.ok ? '  [ok]   ' : '  [warn] ') + check.name + ': ' + check.detail + '\n');
  }
  process.stdout.write('\nResource budget\n---------------\n');
  process.stdout.write(
    '  total ' + formatBytes(budget.totalBytes) +
      ', cap ' + config.watchdog.ramCapPercent + '% = ' + formatBytes(budget.capBytes) +
      ', reserve ' + formatBytes(budget.reserveBytes) + '\n' +
      '  effective budget ' + formatBytes(budget.effectiveBytes) + ' (heap cap ' + budget.heapLimitMb + ' MB), ' +
      'concurrency ' + budget.concurrency + (budget.conservative ? ', CONSERVATIVE' : '') + '\n',
  );
  process.stdout.write('\nIntegrations (credentials, not connections)\n------------------------------------------\n');
  for (const [name, present] of integrations) {
    process.stdout.write('  ' + (present ? '[set]   ' : '[unset] ') + name + '\n');
  }
  process.stdout.write('\nRun "npm start" to open the dashboard.\n\n');
}

function countsLine(runtime: Runtime): string {
  const counts = runtime.queue.counts();
  return (
    'queued=' + counts.queued + ' running=' + counts.running +
    ' awaiting_approval=' + counts.awaiting_approval + ' done=' + counts.done +
    ' failed=' + counts.failed
  );
}

async function waitInFlight(runtime: Runtime, deadline: number): Promise<void> {
  while (runtime.orchestrator.inFlightCount > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Tick, let dispatched agents finish, repeat until the queue is stable. */
async function drainQueue(runtime: Runtime, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await runtime.orchestrator.tick();
    await waitInFlight(runtime, deadline);
    const counts = runtime.queue.counts();
    const idle = counts.queued === 0 && counts.running === 0;
    if (idle) {
      // One more pass so that cadence work triggered by the completion
      // (decompose, review, next goal) is observed before we call it done.
      await runtime.orchestrator.tick();
      await waitInFlight(runtime, deadline);
      const after = runtime.queue.counts();
      if (after.queued === 0 && after.running === 0) return;
    }
    if (Date.now() >= deadline) return;
  }
}

async function seed(): Promise<void> {
  const idea = argv.slice(1).join(' ').trim();
  if (idea.length < 10) {
    process.stderr.write('Usage: node src/main.ts seed "a plain-English business idea"\n');
    process.exitCode = 1;
    return;
  }
  const runtime = createRuntime();
  const existing = runtime.store.active();
  if (existing) {
    process.stdout.write('A company is already active: ' + existing.name + ' (' + existing.id + ')\n');
    process.stdout.write('Its state lives in ' + runtime.config.paths.dbPath + '. Remove data/ to start over.\n');
    runtime.close();
    return;
  }
  const company = runtime.store.create({ idea, name: 'New Company', mission: idea.slice(0, 300) });
  runtime.events.emit({
    companyId: company.id,
    type: 'company.created',
    message: 'Company created from the operator idea. The CEO names it and writes the plan on the next tick.',
  });
  process.stdout.write('Company seeded: ' + company.id + '\n');
  process.stdout.write('Run "npm start" (or "node src/main.ts run-once") and the CEO will plan it.\n');
  runtime.close();
}

async function tick(): Promise<void> {
  const runtime = createRuntime();
  await runtime.orchestrator.tick();
  const deadline = Date.now() + 60_000;
  while (runtime.orchestrator.inFlightCount > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  process.stdout.write('tick complete: ' + countsLine(runtime) + '\n');
  runtime.close();
}

async function runOnce(): Promise<void> {
  const runtime = createRuntime();
  await drainQueue(runtime, 180_000);
  process.stdout.write('run-once: ' + countsLine(runtime) + '\n');
  const company = runtime.store.active();
  if (company) {
    const recent = runtime.events.recent({ companyId: company.id, limit: 14 });
    for (const event of recent.reverse()) {
      process.stdout.write('  ' + event.at + ' [' + event.level + '] ' + event.type + ': ' + event.message + '\n');
    }
  }
  runtime.close();
}

switch (command) {
  case 'serve':
    await serve();
    break;
  case 'doctor':
    doctor();
    break;
  case 'seed':
    await seed();
    break;
  case 'tick':
    await tick();
    break;
  case 'run-once':
    await runOnce();
    break;
  case 'help':
  case '--help':
  case '-h':
    process.stdout.write(USAGE + '\n');
    break;
  default:
    process.stderr.write('Unknown command: ' + command + '\n\n' + USAGE + '\n');
    process.exitCode = 1;
}
