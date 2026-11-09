import type { LlmConfig } from './config.ts';
import { templateCompanyName } from './util.ts';

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: ChatToolCall[];
  name?: string;
}

export interface ToolSchema {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  model?: string;
  signal?: AbortSignal;
}

export interface ChatResponse {
  content: string | null;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  usage: { inputTokens: number; outputTokens: number };
  model: string;
  provider: string;
}

export interface ProviderStatus {
  ok: boolean;
  detail: string;
}

export interface LlmProvider {
  readonly id: 'deepseek' | 'mock';
  readonly label: string;
  status(): ProviderStatus;
  chat(request: ChatRequest): Promise<ChatResponse>;
}

export class LlmError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  readonly detail: string;

  constructor(message: string, options: { status?: number | null; retryable?: boolean; detail?: string } = {}) {
    super(message);
    this.name = 'LlmError';
    this.status = options.status ?? null;
    this.retryable = options.retryable ?? false;
    this.detail = options.detail ?? '';
  }
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function endpoint(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '') + '/chat/completions';
}

/**
 * DeepSeek over its OpenAI-compatible API. Any compatible gateway works by
 * changing LLM_BASE_URL. No SDK, no retries hidden inside a dependency: the
 * retry policy, timeout and token accounting are ours and visible here.
 */
export class DeepSeekProvider implements LlmProvider {
  readonly id = 'deepseek' as const;
  readonly label = 'DeepSeek';
  private readonly config: LlmConfig;

  constructor(config: LlmConfig) {
    this.config = config;
  }

  status(): ProviderStatus {
    if (!this.config.apiKey) {
      return {
        ok: false,
        detail: 'DEEPSEEK_API_KEY is not set. Copy .env.example to .env and add your key, or run LLM_MODE=mock for the offline demo.',
      };
    }
    if (!/^https?:\/\//.test(this.config.baseUrl)) {
      return { ok: false, detail: 'LLM_BASE_URL must be an http(s) URL, got: ' + this.config.baseUrl };
    }
    return { ok: true, detail: 'Configured for ' + this.config.baseUrl + ' (' + this.config.model + ')' };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    if (!this.config.apiKey) throw new LlmError('DEEPSEEK_API_KEY is not configured', { retryable: false });
    const model = request.model ?? this.config.model;
    const body = {
      model,
      messages: request.messages,
      temperature: request.temperature ?? 0.2,
      max_tokens: request.maxTokens ?? this.config.maxOutputTokens,
      stream: false,
      ...(request.tools && request.tools.length > 0
        ? { tools: request.tools, tool_choice: 'auto' }
        : {}),
    };

    const maxAttempts = 3;
    let lastError: LlmError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const timeout = AbortSignal.timeout(this.config.timeoutMs);
      const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await fetch(endpoint(this.config.baseUrl), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + this.config.apiKey,
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (error) {
        const aborted = request.signal?.aborted === true;
        const message = error instanceof Error ? error.message : String(error);
        if (aborted) throw new LlmError('Model call aborted: ' + message, { retryable: false });
        lastError = new LlmError('Network error calling the model: ' + message, { retryable: true });
        if (attempt < maxAttempts) {
          await sleep(600 * 2 ** (attempt - 1) + Math.random() * 250);
          continue;
        }
        throw lastError;
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        if (response.status === 402) {
          throw new LlmError(
            'DeepSeek returned 402: the prepaid balance is exhausted. Top up, switch LLM_MODEL, or run LLM_MODE=mock. The company stays paused; it does not improvise.',
            { status: 402, retryable: false, detail: text.slice(0, 2000) },
          );
        }
        if (response.status === 401 || response.status === 403) {
          throw new LlmError(
            'DeepSeek rejected the API key (' + response.status + '). Check DEEPSEEK_API_KEY in .env.',
            { status: response.status, retryable: false, detail: text.slice(0, 2000) },
          );
        }
        const retryable = RETRYABLE_STATUS.has(response.status);
        lastError = new LlmError(
          'Model HTTP ' + response.status + ': ' + text.slice(0, 400),
          { status: response.status, retryable, detail: text.slice(0, 2000) },
        );
        if (retryable && attempt < maxAttempts) {
          const retryAfter = Number(response.headers.get('retry-after'));
          const wait = Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : 600 * 2 ** (attempt - 1) + Math.random() * 250;
          await sleep(Math.min(wait, 20_000));
          continue;
        }
        throw lastError;
      }

      const payload = (await response.json()) as {
        model?: string;
        choices?: Array<{
          message?: {
            content?: string | null;
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
          };
          finish_reason?: string;
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };

      const choice = payload.choices?.[0];
      if (!choice) throw new LlmError('Model returned no choices', { retryable: true, detail: JSON.stringify(payload).slice(0, 1000) });
      const message = choice.message ?? {};
      const toolCalls = (message.tool_calls ?? [])
        .filter((call) => call.function?.name)
        .map((call, index) => ({
          id: call.id ?? 'call_' + attempt + '_' + index,
          name: String(call.function?.name),
          arguments: call.function?.arguments ?? '{}',
        }));

      return {
        content: message.content ?? null,
        toolCalls,
        usage: {
          inputTokens: payload.usage?.prompt_tokens ?? 0,
          outputTokens: payload.usage?.completion_tokens ?? 0,
        },
        model: payload.model ?? model,
        provider: this.id,
      };
    }

    throw lastError ?? new LlmError('Model call failed for an unknown reason', { retryable: true });
  }
}

/** Test double: returns scripted responses and records every request. */
export class ScriptedProvider implements LlmProvider {
  readonly id = 'mock' as const;
  readonly label = 'Scripted (test)';
  readonly calls: ChatRequest[] = [];
  private readonly steps: Array<ChatResponse | ((request: ChatRequest) => ChatResponse)>;

  constructor(steps: Array<ChatResponse | ((request: ChatRequest) => ChatResponse)>) {
    this.steps = steps;
  }

  status(): ProviderStatus {
    return { ok: true, detail: 'Scripted provider (tests only)' };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.calls.push(request);
    if (this.steps.length === 0) {
      return {
        content: JSON.stringify({ status: 'done', summary: 'Nothing left to do', details: '' }),
        toolCalls: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        model: 'scripted',
        provider: 'mock',
      };
    }
    const step = this.steps.shift() as ChatResponse | ((request: ChatRequest) => ChatResponse);
    return typeof step === 'function' ? step(request) : step;
  }
}

function marker(text: string, name: string): string | null {
  const match = text.match(new RegExp(name + ':\\s*(.+)'));
  return match ? match[1].trim() : null;
}

function finalAnswer(status: string, summary: string, details: string): ChatResponse {
  return {
    content: JSON.stringify({ status, summary, details }),
    toolCalls: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    model: 'mock',
    provider: 'mock',
  };
}

function callTool(name: string, args: unknown): ChatResponse {
  return {
    content: null,
    toolCalls: [{ id: 'mock_' + Math.random().toString(36).slice(2, 8), name, arguments: JSON.stringify(args) }],
    usage: { inputTokens: 0, outputTokens: 0 },
    model: 'mock',
    provider: 'mock',
  };
}

/**
 * Deterministic offline provider. Used by every test and by LLM_MODE=mock.
 * It is a test double, clearly labelled as such in the UI; it never pretends to
 * be a real model and its plans are templates, not reasoning.
 */
export class MockProvider implements LlmProvider {
  readonly id = 'mock' as const;
  readonly label = 'Mock model (offline)';

  status(): ProviderStatus {
    return {
      ok: true,
      detail: 'Offline mock provider: deterministic templates for tests and demos. Set LLM_MODE=deepseek for real work.',
    };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const all = request.messages.map((message) => message.content ?? '').join('\n');
    const lastUser = [...request.messages].reverse().find((message) => message.role === 'user')?.content ?? '';
    const toolResult = [...request.messages].reverse().find((message) => message.role === 'tool');
    const kind = marker(all, 'TASK_KIND') ?? '';
    const role = marker(all, 'ROLE') ?? '';
    const idea = marker(all, 'IDEA') ?? 'a small software product';
    const goalId = marker(all, 'GOAL_ID') ?? '';
    const goalTitle = marker(all, 'GOAL_TITLE') ?? 'the current goal';
    const toolNames = new Set((request.tools ?? []).map((tool) => tool.function.name));

    if (kind === 'plan' && role === 'ceo') {
      if (!toolResult && toolNames.has('company.set_plan')) {
        const companyName = templateCompanyName(idea);
        return callTool('company.set_plan', {
          rationale: 'Template plan generated offline from the operator idea.',
          document: {
            companyName,
            positioning: companyName + ' helps its customers get a concrete result faster than the alternatives, sold directly.',
            product: 'A focused offering described in plain words, delivered through a small product website.',
            market: 'Early customers who feel the problem weekly and already search for a fix.',
            goals: [
              {
                title: 'Launch the product site',
                description: 'Ship a live landing page that explains the offer and captures interest.',
                metric: 'site_live',
                targetValue: 1,
                milestones: [{ title: 'Site built' }, { title: 'Site reachable and verified' }],
              },
              {
                title: 'Publish the first content wave',
                description: 'Write and publish launch content on the connected channels.',
                metric: 'posts_published',
                targetValue: 3,
                milestones: [{ title: 'Launch post drafted' }, { title: 'Published within daily caps' }],
              },
            ],
          },
        });
      }
      return finalAnswer(
        'done',
        'Company plan recorded',
        'The plan covers product, market, two goals and their milestones.',
      );
    }

    if (kind === 'decompose' && role === 'ceo') {
      if (!toolResult && toolNames.has('tasks.create')) {
        return callTool('tasks.create', {
          tasks: [
            {
              title: 'Build the product site',
              agent: 'engineer',
              kind: 'build-site',
              priority: 50,
              description: 'Build a static product site for "' + goalTitle + '" and deploy it to the local free host.',
            },
            {
              title: 'Write launch content',
              agent: 'marketer',
              kind: 'write-content',
              priority: 40,
              description: 'Write one launch post and one landing headline variant that can be published.',
            },
            {
              title: 'Review progress on the goal',
              agent: 'analyst',
              kind: 'review',
              priority: 10,
              description: 'Snapshot metrics and judge whether the goal is met.',
            },
          ],
        });
      }
      return finalAnswer('done', 'Goal decomposed into three tasks', 'Engineer, marketer and analyst tasks queued.');
    }

    if (kind === 'review' && role === 'analyst') {
      if (!toolResult && toolNames.has('metrics.record')) {
        return callTool('metrics.record', {
          name: 'review_cycles',
          value: 1,
          source: 'analyst',
        });
      }
      return finalAnswer(
        'done',
        'Review complete for ' + goalTitle,
        'Metrics snapshotted. No conclusive signal yet; keep executing the plan.',
      );
    }

    const toolMessages = request.messages.filter((message) => message.role === 'tool');
    const lastToolText = toolMessages.length > 0 ? toolMessages[toolMessages.length - 1].content ?? '' : '';
    const lastToolOk = lastToolText.indexOf('"ok":true') !== -1;

    if (kind === 'build-site' && role === 'engineer') {
      if (toolMessages.length === 0) {
        if (!toolNames.has('site.build')) {
          return finalAnswer(
            'blocked',
            'Cannot build the site: site.build is not available in this build',
            'No file was written and no URL exists. This is a missing capability, not a completed task.',
          );
        }
        return callTool('site.build', {
          headline: 'Turn handwritten lecture notes into a study plan that actually sticks',
          subheadline:
            'Paste your notes, get a spaced-repetition deck with cards scheduled for the days you need to review them.',
          sections: [
            {
              heading: 'The problem',
              body: 'Lecture notes are written once and read once. Re-reading feels productive and is one of the weakest ways to remember anything.',
            },
            {
              heading: 'What it does',
              body: 'It splits your notes into atomic questions, then schedules each one on a spaced-repetition curve so you review exactly what you are about to forget.',
            },
            {
              heading: 'Who it is for',
              body: 'Students with dense handwritten notes and an exam in six weeks, who would rather study thirty focused cards than reread a hundred pages.',
            },
          ],
          cta: 'Get early access',
        });
      }
      if (toolMessages.length === 1) {
        if (!toolNames.has('site.verify')) {
          return finalAnswer('blocked', 'Cannot verify the site: site.verify is unavailable', 'Files may exist; no verification was possible.');
        }
        return callTool('site.verify', {});
      }
      if (toolMessages.length === 2) {
        if (!toolNames.has('site.deploy')) {
          return finalAnswer('blocked', 'Cannot deploy the site: site.deploy is unavailable', 'The files exist locally; no deployment was made.');
        }
        return callTool('site.deploy', { provider: 'local' });
      }
      const verifyOk =
        toolMessages.length >= 2 ? (toolMessages[1].content ?? '').indexOf('"ok":true') !== -1 : false;
      return finalAnswer(
        verifyOk ? 'done' : 'blocked',
        verifyOk ? 'Product site built, verified and deployed on the local host' : 'Site deployed locally but HTTP verification failed',
        verifyOk
          ? 'Static site generated under workspace/sites/, served by the local host, verified over HTTP, and recorded as a deployment.'
          : 'The files were written and a local deployment was recorded, but the site is not reachable over HTTP. Start the server, then run site.verify again.',
      );
    }

    if ((kind === 'write-content' || kind === 'publish-social') && role === 'marketer') {
      if (toolMessages.length === 0) {
        if (!toolNames.has('content.draft')) {
          return finalAnswer(
            'blocked',
            'Cannot draft content: content.draft is not available in this build',
            'Nothing was written. This is a missing capability, not a completed task.',
          );
        }
        return callTool('content.draft', {
          kind: 'launch-post',
          title: 'Launch: ' + goalTitle,
          body:
            'We are building in public. The first version of the product site is live, and we are looking for ten students to try it this week.\n\n' +
            'The idea is simple: handwritten notes in, a spaced-repetition plan out. No account needed to look at the page.',
        });
      }
      return finalAnswer(
        lastToolOk ? 'done' : 'blocked',
        lastToolOk ? 'Launch content drafted' : 'Content draft failed',
        lastToolOk ? 'Saved to workspace/content/ for review and publishing. Nothing has been posted.' : 'Nothing was saved.',
      );
    }

    if (role === 'ops') {
      return finalAnswer('blocked', 'Inbox not connected', 'Gmail OAuth has not been completed yet.');
    }

    void lastUser;
    return finalAnswer(
      'blocked',
      'No offline mock path for task kind "' + (kind || 'unknown') + '"',
      'The mock provider only knows a few task kinds. Nothing was executed. Run LLM_MODE=deepseek for real work.',
    );
  }
}

export function createProvider(config: LlmConfig): LlmProvider {
  return config.mode === 'mock' ? new MockProvider() : new DeepSeekProvider(config);
}
