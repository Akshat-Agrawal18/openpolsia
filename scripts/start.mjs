#!/usr/bin/env node
/**
 * Budget-aware launcher.
 *
 * 1. Computes the RAM budget from the live machine (40% cap, 4 GB reserve by
 *    default) before the app allocates anything.
 * 2. Starts the app with --max-old-space-size set to that budget so V8 cannot
 *    grow past it even if a bug tries.
 * 3. Best-effort: asks Windows to run the process below normal priority, so
 *    the laptop stays responsive.
 * 4. Restarts on crash with exponential backoff; never restarts on a clean
 *    exit or Ctrl+C.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { loadConfig, computeBudget } = await import('../src/core/config.ts');

// Where .env, data/ and workspace/ live. The installers point this at your own user folder.
const home = process.env.OPENPOLSIA_HOME || root;
const config = loadConfig(home);
const budget = computeBudget(config);
const heapMb = budget.heapLimitMb;

if (!existsSync(path.join(home, '.env'))) {
  const example = path.join(root, '.env.example');
  if (existsSync(example)) {
    console.log('[openpolsia] No .env found. Copying .env.example to .env.');
    console.log('[openpolsia] Set LLM_PROVIDER and its key there for real model calls (or run with LLM_MODE=mock).');
    try {
      const { copyFileSync } = await import('node:fs');
      copyFileSync(example, path.join(home, '.env'));
    } catch {
      /* the app still runs with defaults */
    }
  }
}

const nodeArgs = [
  '--max-old-space-size=' + heapMb,
  '--enable-source-maps',
  path.join(root, 'src', 'main.ts'),
  'serve',
];

console.log(
  '[openpolsia] budget ' +
    Math.round(budget.effectiveBytes / 1048576) +
    ' MB (heap cap ' +
    heapMb +
    ' MB), concurrency ' +
    budget.concurrency +
    (budget.conservative ? ', conservative mode' : ''),
);

function lowerPriority(pid) {
  if (process.platform !== 'win32' || !pid) return;
  try {
    const ps = spawn(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-CimInstance Win32_Process -Filter "ProcessId=' +
          pid +
          '").SetPriority(16384) | Out-Null',
      ],
      { stdio: 'ignore', windowsHide: true, detached: true },
    );
    ps.on('error', () => undefined);
    ps.unref();
  } catch {
    /* best effort only */
  }
}

let shuttingDown = false;
let child = null;

function stopChild() {
  shuttingDown = true;
  if (child && !child.killed) {
    try {
      child.kill('SIGINT');
    } catch {
      /* ignore */
    }
  }
}

process.on('SIGINT', stopChild);
process.on('SIGTERM', stopChild);

async function runOnce() {
  return await new Promise((resolve) => {
    child = spawn(process.execPath, nodeArgs, {
      cwd: home,
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, OPENPOLSIA_HEAP_MB: String(heapMb) },
    });
    lowerPriority(child.pid);
    child.on('exit', (code, signal) => resolve({ code: code ?? 0, signal }));
    child.on('error', (error) => {
      console.error('[openpolsia] failed to start: ' + error.message);
      resolve({ code: 1, signal: null });
    });
  });
}

let attempt = 0;
const maxRestarts = 4;
let backoff = 2000;
while (attempt <= maxRestarts) {
  const { code, signal } = await runOnce();
  if (shuttingDown || signal === 'SIGINT') break;
  if (code === 0) break;
  attempt += 1;
  if (attempt > maxRestarts) {
    console.error('[openpolsia] crashed ' + attempt + ' times; giving up. See logs/app-*.log');
    process.exit(code);
  }
  console.error('[openpolsia] exited with code ' + code + '; restarting in ' + backoff / 1000 + 's (attempt ' + attempt + '/' + maxRestarts + ')');
  await new Promise((resolve) => setTimeout(resolve, backoff));
  backoff = Math.min(backoff * 2, 60000);
}
