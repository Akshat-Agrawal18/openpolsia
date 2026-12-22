import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('serve starts on the mock provider when there is no API key', async () => {
  const main = fileURLToPath(new URL('../../src/main.ts', import.meta.url));
  const child = spawn(process.execPath, [main, 'serve'], {
    cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'polsia-serve-')),
    env: { ...process.env, DEEPSEEK_API_KEY: '', LLM_MODE: 'deepseek', PORT: String(20000 + (process.pid % 20000)) },
  });
  let output = '';
  try {
    await new Promise<void>((resolve, reject) => {
      const read = (chunk: Buffer) => {
        output += chunk;
        if (output.includes('offline mock provider.')) resolve();
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.on('exit', (code) => reject(new Error('exited ' + code + ': ' + output)));
    });
  } finally {
    child.kill();
  }
  assert.match(output, /Dashboard : http/);
});
