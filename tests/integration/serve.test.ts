import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('serve starts on the offline demo when there is no API key', async () => {
  const main = fileURLToPath(new URL('../../src/main.ts', import.meta.url));
  const child = spawn(process.execPath, [main, 'serve'], {
    cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'polsia-serve-')),
    // Pinned, so a key or provider set in the developer's shell cannot change the result.
    env: { ...process.env, LLM_PROVIDER: 'deepseek', LLM_MODE: '', LLM_API_KEY: '', DEEPSEEK_API_KEY: '', PORT: String(20000 + (process.pid % 20000)) },
  });
  let output = '';
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      // Without this a reworded banner leaves the server running and the suite hangs.
      timer = setTimeout(() => reject(new Error('no offline-demo banner: ' + output)), 30_000);
      const read = (chunk: Buffer) => {
        output += chunk;
        if (output.includes('Running the offline demo until a model is set.')) resolve();
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.on('exit', (code) => reject(new Error('exited ' + code + ': ' + output)));
    });
  } finally {
    clearTimeout(timer);
    child.kill();
  }
  assert.match(output, /Dashboard : http/);
});
