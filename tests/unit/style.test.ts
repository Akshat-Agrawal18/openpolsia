import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.ts';
import { createRuntime, type Runtime } from '../../src/runtime.ts';
import { ScriptedProvider } from '../../src/core/llm.ts';
import { runTask } from '../../src/agents/runner.ts';
import { rejectPlaceholders, styleRules } from '../../src/agents/style.ts';
import { renderSiteFiles } from '../../src/integrations/siteTemplate.ts';
import type { ToolContext } from '../../src/tools/registry.ts';

const NO_VOICE = path.join(os.tmpdir(), 'polsia-no-voice.md');

function makeRuntime(provider = new ScriptedProvider([])): Runtime {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'polsia-style-'));
  const config = loadConfig(root);
  config.llm.mode = 'mock';
  const runtime = createRuntime({ config, provider });
  runtime.store.create({ idea: 'Flat-pack furniture from moving boxes', name: 'Box Co', mission: 'm' });
  return runtime;
}

function context(runtime: Runtime, agent: string, http: typeof fetch = fetch): ToolContext {
  return {
    ...runtime,
    companyId: runtime.store.active()!.id,
    goalId: null,
    taskId: 'task_style_test',
    agent,
    runId: 'run_style_test',
    approvalId: null,
    signal: new AbortController().signal,
    http,
  };
}

test('style: each agent gets only the rules for what it makes', () => {
  const ops = styleRules('ops', 'poll-inbox', NO_VOICE);
  assert.match(ops, /EMAIL REPLIES/);
  assert.doesNotMatch(ops, /SOCIAL POSTS|PRODUCT PAGES|SHORT REPORTS|BUILD AS LITTLE/);

  const marketer = styleRules('marketer', 'write-content', NO_VOICE);
  assert.match(marketer, /SOCIAL POSTS/);
  assert.doesNotMatch(marketer, /PRODUCT PAGES|SHORT REPORTS|BUILD AS LITTLE/);

  const engineer = styleRules('engineer', 'build-site', NO_VOICE);
  assert.match(engineer, /PRODUCT PAGES/);
  assert.match(engineer, /BUILD AS LITTLE/);
  assert.match(engineer, /SHORT REPORTS[\s\S]*never applies to page copy, emails or posts/);
  assert.doesNotMatch(engineer, /EMAIL REPLIES|SOCIAL POSTS/);
  assert.doesNotMatch(styleRules('engineer', 'verify-site', NO_VOICE), /PRODUCT PAGES|HOW TO WRITE/);

  assert.equal(styleRules('ceo', 'plan', NO_VOICE), '');
  assert.equal(styleRules('analyst', 'review', NO_VOICE), '');
});

test('style: the operator voice file reaches email and post writers only, and the runner sends it', async () => {
  const provider = new ScriptedProvider([]);
  const runtime = makeRuntime(provider);
  fs.writeFileSync(runtime.config.paths.voiceFile, 'I say "so yes" and keep it short.');

  assert.match(styleRules('marketer', 'write-content', runtime.config.paths.voiceFile), /so yes/);
  assert.doesNotMatch(styleRules('engineer', 'build-site', runtime.config.paths.voiceFile), /so yes/);

  runtime.queue.enqueue({
    companyId: runtime.store.active()!.id,
    agent: 'ops',
    kind: 'poll-inbox',
    title: 'Check the inbox',
    description: 'Read new mail.',
    priority: 50,
  });
  await runTask(runtime.queue.claim(180)!, { ...runtime, signal: new AbortController().signal });
  const system = provider.calls[0].messages[0].content!;
  assert.match(system, /You are Ops/);
  assert.match(system, /EMAIL REPLIES/);
  assert.match(system, /so yes/);
  runtime.close();
});

test('style: placeholders are caught, real text is not', () => {
  for (const bad of ['Hi [Name],', 'Thanks, [Your Name]', 'Only {{price}} a month', 'We did [ADD SPECIFIC: a number]', 'See [link]', 'Lorem ipsum dolor']) {
    assert.throws(() => rejectPlaceholders(bad), /placeholder/, bad);
  }
  rejectPlaceholders('See note [1]. The total is $40 [sic]. Use list[0] in the code. Price: $12.');
});

test('style: an email, a post or a page with a placeholder never leaves', async () => {
  const runtime = makeRuntime();
  runtime.tokens.set({
    provider: 'google',
    account: 'owner@example.com',
    externalId: null,
    accessToken: 'test-token',
    refreshToken: null,
    tokenType: 'Bearer',
    scopes: [],
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const requests: string[] = [];
  const gmail = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push((init?.method ?? 'GET') + ' ' + String(url));
    return new Response(
      JSON.stringify({
        id: 'm1',
        threadId: 't1',
        payload: { headers: [{ name: 'From', value: 'Sam <sam@example.com>' }, { name: 'Subject', value: 'Hi' }] },
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const email = await runtime.registry.invoke(
    'gmail.reply',
    { messageId: 'm1', body: 'Hi [Name],\n\nThe kit ships Friday.' },
    context(runtime, 'ops', gmail),
  );
  assert.equal(email.ok, false);
  assert.match(email.summary, /placeholder/);
  assert.ok(!requests.some((request) => request.startsWith('POST')), 'nothing was sent');

  const post = await runtime.registry.invoke(
    'social.post',
    { platform: 'telegram', text: 'Launching today at {{price}}' },
    context(runtime, 'marketer'),
  );
  assert.equal(post.ok, false);
  assert.match(post.summary, /placeholder/);

  const page = await runtime.registry.invoke(
    'site.build',
    {
      headline: 'Furniture from the boxes you moved with',
      subheadline: 'Cut and fold guides for your first flat.',
      sections: [{ heading: 'How it works', body: 'Print a guide from [link] and cut.' }],
      cta: 'Get the guides',
    },
    context(runtime, 'engineer'),
  );
  assert.equal(page.ok, false);
  assert.match(page.summary, /placeholder/);
  runtime.close();
});

test('site: the accent can be picked, and an unknown one falls back to a stable default', () => {
  const spec = {
    companyName: 'Box Co',
    headline: 'Furniture from boxes',
    subheadline: 'Cut and fold.',
    sections: [{ heading: 'How', body: 'Print and cut.' }],
    cta: 'Start',
  };
  assert.match(renderSiteFiles({ ...spec, accent: 'pine', theme: 'light' }).css, /--accent: #13704a; }\n$/);
  const fallback = renderSiteFiles(spec).css;
  assert.equal(renderSiteFiles({ ...spec, accent: 'nope' as never }).css, fallback);
});
