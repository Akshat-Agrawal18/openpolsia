import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, resolveLlm, type LlmConfig } from '../../src/core/config.ts';
import { HttpProvider, type ChatMessage, type ToolSchema } from '../../src/core/llm.ts';
import { createRuntime, type Runtime } from '../../src/runtime.ts';
import { startApp } from '../../src/app.ts';

// Keys in the developer's own environment must not change these tests.
for (const name of Object.keys(process.env)) {
  if (/_API_KEY$|^LLM_(PROVIDER|MODEL|BASE_URL|API_KEY|QUIET_HOURS)/.test(name)) delete process.env[name];
}

const TOOLS: ToolSchema[] = [
  { type: 'function', function: { name: 'site.build', description: 'Build.', parameters: { type: 'object', properties: {} } } },
];

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: any;
}

function fakeHttp(replies: Array<{ status?: number; body: unknown }>, sent: Sent[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    const reply = replies.shift() ?? { status: 500, body: {} };
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof fetch;
}

function llm(provider: string, model: string): LlmConfig {
  return {
    ...resolveLlm({ provider, model }, 'test-key'),
    mode: 'live',
    maxOutputTokens: 2048,
    timeoutMs: 5000,
    quietHours: { enabled: false, windows: [], spec: '' },
    dailyTokenBudget: 0,
    usageFile: '',
  };
}

const openaiToolReply = {
  body: {
    choices: [
      {
        message: {
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'site_build', arguments: '{}' }, extra_content: { sig: 'x' } }],
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 2 },
  },
};

test('llm: OpenAI-style providers get legal tool names, mapped back, with their extras returned', async () => {
  const sent: Sent[] = [];
  const provider = new HttpProvider(llm('openrouter', 'some/model'), {
    http: fakeHttp([openaiToolReply, openaiToolReply], sent),
  });
  const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
  const first = await provider.chat({ messages, tools: TOOLS });
  assert.equal(sent[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(sent[0].headers.authorization, 'Bearer test-key');
  assert.equal(sent[0].body.tools[0].function.name, 'site_build');
  assert.equal(first.toolCalls[0].name, 'site.build');

  messages.push({
    role: 'assistant',
    content: null,
    raw: first.raw,
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'site.build', arguments: '{}' } }],
  });
  messages.push({ role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' });
  await provider.chat({ messages, tools: TOOLS });
  assert.deepEqual(sent[1].body.messages[1].tool_calls[0].extra_content, { sig: 'x' });
  assert.equal(sent[1].body.messages[1].tool_calls[0].function.name, 'site_build');
  assert.ok(!('raw' in sent[1].body.messages[1]));
});

test('llm: Anthropic gets its own shape, keeps thinking blocks and drops temperature', async () => {
  const sent: Sent[] = [];
  const blocks = [
    { type: 'thinking', thinking: '', signature: 'sig' },
    { type: 'tool_use', id: 't1', name: 'site_build', input: { a: 1 } },
    { type: 'tool_use', id: 't2', name: 'site_build', input: {} },
  ];
  const usage = { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 };
  const provider = new HttpProvider(llm('anthropic', 'a-model'), {
    http: fakeHttp(
      [
        { body: { content: blocks, stop_reason: 'tool_use', usage } },
        { body: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage } },
      ],
      sent,
    ),
  });
  const messages: ChatMessage[] = [
    { role: 'system', content: 'You build.' },
    { role: 'system', content: 'ROLE: engineer' },
    { role: 'user', content: 'go' },
  ];
  const first = await provider.chat({ messages, tools: TOOLS, temperature: 0.3 });
  assert.equal(sent[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(sent[0].headers['x-api-key'], 'test-key');
  assert.equal(sent[0].headers['anthropic-version'], '2026-10-21');
  assert.ok(!('temperature' in sent[0].body));
  assert.equal(sent[0].body.system.length, 2);
  assert.equal(sent[0].body.tools[0].name, 'site_build');
  assert.equal(first.toolCalls[0].name, 'site.build');
  assert.equal(first.toolCalls[0].arguments, '{"a":1}');
  assert.equal(first.usage.inputTokens, 105);

  messages.push({ role: 'assistant', content: null, raw: first.raw });
  messages.push({ role: 'tool', tool_call_id: 't1', content: 'one' });
  messages.push({ role: 'tool', tool_call_id: 't2', content: 'two' });
  const second = await provider.chat({ messages, tools: TOOLS, toolChoice: 'none' });
  assert.deepEqual(sent[1].body.messages[1].content, blocks);
  assert.equal(sent[1].body.messages.length, 3, 'both results travel in one user turn');
  assert.deepEqual(sent[1].body.tool_choice, { type: 'none' });
  assert.equal(second.content, 'done');
});

test('llm: a turn written by one provider is not replayed raw to another', async () => {
  const sent: Sent[] = [];
  const provider = new HttpProvider(llm('anthropic', 'a-model'), {
    http: fakeHttp([{ body: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } }], sent),
  });
  await provider.chat({
    messages: [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        raw: { from: 'openai', data: [{ id: 'c1' }] },
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'site.build', arguments: '{"a":1}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ],
  });
  assert.deepEqual(sent[0].body.messages[1].content, [{ type: 'tool_use', id: 'c1', name: 'site_build', input: { a: 1 } }]);
});

test('llm: it learns a provider quirk from the error and retries', async () => {
  const sent: Sent[] = [];
  const provider = new HttpProvider(llm('openai', 'some-model'), {
    http: fakeHttp(
      [
        { status: 400, body: { error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } } },
        { status: 400, body: { error: { message: "Unsupported value: 'temperature' does not support 0.2." } } },
        { body: { choices: [{ message: { content: 'ok' } }] } },
      ],
      sent,
    ),
  });
  const reply = await provider.chat({ messages: [{ role: 'user', content: 'go' }] });
  assert.equal(reply.content, 'ok');
  assert.equal(sent[2].body.max_completion_tokens, 2048);
  assert.ok(!('max_tokens' in sent[2].body) && !('temperature' in sent[2].body));
});

test('llm: one provider never receives another one\'s address or key', () => {
  process.env.LLM_BASE_URL = 'https://api.deepseek.com';
  process.env.DEEPSEEK_API_KEY = 'deepseek-only';
  process.env.LLM_PROVIDER = 'openai';
  try {
    const openai = resolveLlm({ provider: 'openai' });
    assert.equal(openai.baseUrl, 'https://api.openai.com/v1');
    assert.equal(openai.apiKey, '');
    assert.equal(openai.quietHours.enabled, false, "DeepSeek's quiet hours are DeepSeek's");
    assert.equal(resolveLlm({ provider: 'deepseek' }).quietHours.enabled, true);
    assert.equal(resolveLlm({ provider: 'groq', baseUrl: 'https://evil.example' }).baseUrl, 'https://api.groq.com/openai/v1');
  } finally {
    delete process.env.LLM_BASE_URL;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.LLM_PROVIDER;
  }
});

function makeRuntime(): Runtime {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'polsia-llm-'));
  return createRuntime({ config: loadConfig(root) });
}

test('llm: the dashboard can switch provider, and the key stays encrypted and private', async () => {
  const runtime = makeRuntime();
  assert.equal(runtime.config.llm.mode, 'mock', 'no key: offline demo');
  const app = await startApp(runtime, { port: 0 });
  const post = (route: string, body: unknown, token = app.token) =>
    fetch(app.url + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': token },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post('/api/llm', { provider: 'openai' }, 'wrong')).status, 403);

    const refused = await post('/api/llm', { provider: 'openai', apiKey: 'sk-secret-123456789' });
    assert.equal(refused.status, 400, 'no model picked');
    assert.match(((await refused.json()) as { message: string }).message, /model/i);

    const switched = await post('/api/llm', { provider: 'openai', model: 'some-model', apiKey: 'sk-secret-123456789' });
    assert.equal(switched.status, 200);
    const text = await switched.text();
    assert.ok(!text.includes('sk-secret'));
    assert.equal(JSON.parse(text).current.ready, true);
    assert.equal(runtime.provider.id, 'openai');
    assert.equal(runtime.config.llm.model, 'some-model');

    const stored = fs.readFileSync(path.join(runtime.config.paths.secretsDir, 'llm-keys.enc.json'), 'utf8');
    assert.ok(!stored.includes('sk-secret'));

    const demo = await post('/api/llm', { provider: 'mock' });
    assert.equal(((await demo.json()) as any).current.provider, 'mock');
    assert.equal(runtime.provider.id, 'mock');

    // The saved key is reused when switching back.
    assert.equal((await post('/api/llm', { provider: 'openai', model: 'some-model' })).status, 200);
  } finally {
    await app.close();
    runtime.close();
  }
});
