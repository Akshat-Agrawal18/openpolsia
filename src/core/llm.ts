import fs from 'node:fs';
import path from 'node:path';
import type { LlmConfig } from './config.ts';
import { findProvider } from './providers.ts';
import { anthropicReply, anthropicRequest, learnQuirk, openaiReply, openaiRequest, type Quirks } from './protocols.ts';
import { templateCompanyName } from './util.ts';
import { QuietHours, describeBlock } from './schedule.ts';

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
  /** Provider's own form of an assistant turn (see protocols.ts). Never shown or stored. */
  raw?: unknown;
}

export interface ToolSchema {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolSchema[];
  /** 'none' keeps the tools declared (some providers require it) but forbids calling one. */
  toolChoice?: 'none';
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
  raw?: unknown;
}

export interface ProviderStatus {
  ok: boolean;
  detail: string;
}

export interface LlmProvider {
  readonly id: string;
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

/** Raised before any network call when the cost-quiet window is active. */
export class LlmQuietHoursError extends LlmError {
  readonly resumesAt: string;

  constructor(message: string, resumesAt: string) {
    super(message, { retryable: false });
    this.name = 'LlmQuietHoursError';
    this.resumesAt = resumesAt;
  }
}

/** Raised before any network call once today's token budget is used up. Parks work until 00:00 UTC. */
export class LlmBudgetError extends LlmQuietHoursError {
  constructor(message: string, resumesAt: string) {
    super(message, resumesAt);
    this.name = 'LlmBudgetError';
  }
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Persistent per-UTC-day token counter. Reads/writes a tiny JSON file. */
export class TokenBudget {
  private readonly file: string;
  private readonly limit: number;

  constructor(file: string, limit: number) {
    this.file = file;
    this.limit = limit;
  }

  used(now: Date): number {
    if (!this.file) return 0;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { day?: string; tokens?: number };
      return data.day === utcDay(now) ? Number(data.tokens) || 0 : 0;
    } catch {
      return 0;
    }
  }

  exhausted(now: Date): boolean {
    return this.limit > 0 && this.used(now) >= this.limit;
  }

  add(now: Date, tokens: number): void {
    if (!this.file || tokens <= 0) return;
    const total = this.used(now) + tokens;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ day: utcDay(now), tokens: total }));
    } catch {
      // Accounting must never crash a model call; the cap is best-effort on write failure.
    }
  }

  describe(now: Date): string {
    return this.limit > 0 ? this.used(now) + '/' + this.limit + ' tokens today' : 'no daily token cap';
  }
}

function nextUtcMidnight(now: Date): string {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return next.toISOString();
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The one network path to a model, whatever the provider. No SDK, no retries
 * hidden inside a dependency: quiet hours, the daily token cap, the retry
 * policy, the timeout and token accounting are ours and visible here.
 */
export class HttpProvider implements LlmProvider {
  readonly id: string;
  readonly label: string;
  private readonly config: LlmConfig;
  private readonly now: () => Date;
  private readonly http: typeof fetch;
  private readonly budget: TokenBudget;
  private readonly quirks: Quirks = {};

  constructor(config: LlmConfig, options: { now?: () => Date; http?: typeof fetch } = {}) {
    this.config = config;
    this.id = config.provider;
    this.label = findProvider(config.provider)?.label ?? config.provider;
    this.budget = new TokenBudget(config.usageFile ?? '', config.dailyTokenBudget ?? 0);
    this.now = options.now ?? (() => new Date());
    this.http = options.http ?? ((input, init) => fetch(input, init));
  }

  private get schedule(): QuietHours {
    return new QuietHours(this.config.quietHours ?? { enabled: false, windows: [] });
  }

  status(): ProviderStatus {
    const problem = configProblem(this.config);
    if (problem) return { ok: false, detail: problem };
    const paused = this.schedule.isBlocked(this.now())
      ? ' (paused right now by quiet hours; resumes ' + this.schedule.nextAllowedAt(this.now()).toISOString() + ')'
      : '';
    return {
      ok: true,
      detail:
        this.label + ' at ' + this.config.baseUrl + ' (' + this.config.model + '); quiet hours ' +
        this.schedule.describe() + '; budget ' + this.budget.describe(this.now()) + paused,
    };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const problem = configProblem(this.config);
    if (problem) throw new LlmError(problem, { retryable: false });

    // Hard backstop: no request may start inside the quiet window, even if a
    // caller bypasses the scheduler.
    const now = this.now();
    if (this.schedule.isBlocked(now)) {
      throw new LlmQuietHoursError(
        describeBlock(now, this.schedule),
        this.schedule.nextAllowedAt(now).toISOString(),
      );
    }
    if (this.budget.exhausted(now)) {
      throw new LlmBudgetError(
        'Daily LLM token budget reached (' + this.budget.describe(now) + '). Work is parked until 00:00 UTC. Raise LLM_DAILY_TOKEN_BUDGET to allow more.',
        nextUtcMidnight(now),
      );
    }

    const anthropic = findProvider(this.config.provider)?.protocol === 'anthropic';
    const model = request.model ?? this.config.model;
    const target = {
      baseUrl: this.config.baseUrl,
      apiKey: this.config.apiKey,
      model,
      maxTokens: request.maxTokens ?? this.config.maxOutputTokens,
    };

    // A provider's own turn format is only handed back to the provider that wrote it,
    // so switching models in the middle of a task stays safe.
    const own: ChatRequest = {
      ...request,
      messages: request.messages.map((message) => {
        const raw = message.raw as { from?: string; data?: unknown } | undefined;
        return { ...message, raw: raw?.from === this.id ? raw.data : undefined };
      }),
    };

    const maxAttempts = 3;
    let lastError: LlmError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const wire = anthropic ? anthropicRequest(own, target) : openaiRequest(own, target, this.quirks);
      const sent = JSON.stringify(wire.body);
      const timeout = AbortSignal.timeout(this.config.timeoutMs);
      const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await this.http(wire.url, { method: 'POST', headers: wire.headers, body: sent, signal });
      } catch (error) {
        const aborted = request.signal?.aborted === true;
        const message = error instanceof Error ? error.message : String(error);
        if (aborted) throw new LlmError('Model call aborted: ' + message, { retryable: false });
        lastError = new LlmError('Network error calling ' + this.label + ' at ' + this.config.baseUrl + ': ' + message, { retryable: true });
        if (attempt < maxAttempts) {
          await sleep(600 * 2 ** (attempt - 1) + Math.random() * 250);
          continue;
        }
        throw lastError;
      }

      if (!response.ok) {
        const text = this.scrub(await response.text().catch(() => ''));
        if (response.status === 400 && !anthropic && attempt < maxAttempts && learnQuirk(text, this.quirks)) continue;
        if (response.status === 402) {
          throw new LlmError(
            this.label + ' returned 402: the account balance is used up. Top up or pick another provider. The company stays paused; it does not improvise.',
            { status: 402, retryable: false, detail: text.slice(0, 2000) },
          );
        }
        if (response.status === 401 || response.status === 403) {
          throw new LlmError(
            this.label + ' rejected the API key (' + response.status + '). Check the key for this provider.',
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

      const payload = (await response.json()) as { model?: string };
      const reply = anthropic ? anthropicReply(payload, request) : openaiReply(payload, request);
      // Some local servers report no usage; estimate so the daily cap still bites.
      const used = reply.usage.inputTokens + reply.usage.outputTokens;
      this.budget.add(this.now(), used || Math.ceil((sent.length + (reply.content?.length ?? 0)) / 4));
      return {
        ...reply,
        raw: reply.raw === undefined ? undefined : { from: this.id, data: reply.raw },
        model: payload.model ?? model,
        provider: this.id,
      };
    }

    throw lastError ?? new LlmError('Model call failed for an unknown reason', { retryable: true });
  }

  /** Error bodies reach logs and the dashboard; some providers echo the key in them. */
  private scrub(text: string): string {
    return this.config.apiKey ? text.split(this.config.apiKey).join('[key]') : text;
  }
}

/** Why this configuration cannot make a call, in words an operator can act on. */
export function configProblem(config: LlmConfig): string | null {
  const preset = findProvider(config.provider);
  if (!preset) return 'Unknown model provider "' + config.provider + '".';
  if (preset.needsKey && !config.apiKey) {
    return 'No ' + preset.label + ' key yet. Add it in the dashboard, or set ' + preset.keyEnv + ' in .env.';
  }
  if (!/^https?:\/\//.test(config.baseUrl)) {
    return preset.label + ' needs a server address starting with http:// or https:// (LLM_BASE_URL).';
  }
  if (!config.model) return 'Pick a ' + preset.label + ' model in the dashboard, or set LLM_MODEL in .env.';
  return null;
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
      detail: 'Offline mock provider: deterministic templates for tests and demos. Pick a model provider for real work.',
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
    const toolMessages = request.messages.filter((message) => message.role === 'tool');
    const lastToolText = toolMessages.length > 0 ? toolMessages[toolMessages.length - 1].content ?? '' : '';
    const lastToolOk = lastToolText.indexOf('"ok":true') !== -1;
    const history = marker(all, 'GOALS_HISTORY') ?? '';
    const progress = all.match(/target=([0-9.]+) current=([0-9.]+)/);
    const target = progress ? Number(progress[1]) : 0;
    const current = progress ? Number(progress[2]) : 0;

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
      if (toolMessages.length === 0) {
        if (!toolNames.has('metrics.record')) {
          return finalAnswer('blocked', 'metrics.record is unavailable', 'No review could be recorded.');
        }
        return callTool('metrics.record', { name: 'review_cycles', value: 1, source: 'analyst' });
      }
      const met = target > 0 && current >= target;
      if (met && toolMessages.length === 1 && toolNames.has('goal.complete') && goalId) {
        return callTool('goal.complete', {
          goalId,
          currentValue: current,
          evidence:
            'Measured metric reached the target: ' + current + ' of ' + target +
            '. Recorded by the offline review heuristic.',
        });
      }
      return finalAnswer(
        met ? 'done' : 'blocked',
        met ? 'Goal verified and marked met: ' + goalTitle : 'Goal not met yet: ' + goalTitle,
        met
          ? 'Evidence: the metric reached its target. The CEO will set the next goal.'
          : 'Measured ' + current + ' of ' + target + '. No evidence yet; keep executing the plan.',
      );
    }

    if (kind === 'next-goal' && role === 'ceo') {
      const metCount = (history.match(/\[met\]/g) ?? []).length;
      if (metCount >= 2 && toolMessages.length === 0 && toolNames.has('company.set_plan')) {
        return callTool('company.set_plan', {
          rationale: 'Re-plan after two completed goals: consolidate into the next wave.',
          document: {
            positioning: 'Now selling to the students who already used the first version, with proof instead of promises.',
            product: 'The same product, plus the retention loop the first wave proved missing.',
            market: 'The early users who stayed, plus the communities they already belong to.',
            goals: [
              {
                title: 'Start 10 early-access conversations',
                description: 'Talk to ten real students who tried the product and record what they asked for.',
                metric: 'conversations_started',
                targetValue: 10,
                milestones: [{ title: 'First five conversations' }, { title: 'Ten conversations recorded' }],
              },
              {
                title: 'Ship one improvement users asked for',
                description: 'Pick the most repeated request and ship it to the live site.',
                metric: 'improvements_shipped',
                targetValue: 1,
                milestones: [{ title: 'Request chosen' }, { title: 'Shipped and verified' }],
              },
            ],
          },
        });
      }
      if (toolMessages.length === 0 && toolNames.has('company.add_goal')) {
        if (history.indexOf('Publish the first content wave') === -1) {
          return callTool('company.add_goal', {
            rationale: 'The site is live; the next constraint is attention, not the product.',
            goal: {
              title: 'Publish the first content wave',
              description: 'Publish three honest pieces about the problem and the launch, within the daily caps.',
              metric: 'posts_published',
              targetValue: 3,
            },
          });
        }
        if (history.indexOf('early-access conversations') === -1) {
          return callTool('company.add_goal', {
            rationale: 'Traffic without conversations proves nothing; make talking to users the next goal.',
            goal: {
              title: 'Start 10 early-access conversations',
              description: 'Reply to every interested person and record what they actually need.',
              metric: 'conversations_started',
              targetValue: 10,
            },
          });
        }
      }
      return finalAnswer('done', 'Next goal set', 'The company has a new open goal and will decompose it.');
    }

    if (kind === 'verify-site' && role === 'engineer') {
      if (toolMessages.length === 0 && toolNames.has('site.verify')) {
        return callTool('site.verify', {});
      }
      return finalAnswer(
        lastToolOk ? 'done' : 'blocked',
        lastToolOk ? 'Site verified over HTTP' : 'Site is still not reachable',
        lastToolOk ? 'The local host is serving the site and the checks passed.' : 'Files exist but the server does not serve them. Do not claim it is live.',
      );
    }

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
          headline: ('Coming soon: ' + idea).slice(0, 160),
          subheadline: 'Offline demo page. Every line except the idea is a template; connect a model for real copy.',
          sections: [
            { heading: 'The idea', body: ('You typed: ' + idea).slice(0, 600) },
            { heading: 'What happened', body: 'The engineer agent wrote this page, checked it over HTTP and deployed it to your local host.' },
            { heading: 'What is next', body: 'The marketer drafts a launch post, then the analyst checks whether the goal was met.' },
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
            'The first version of the product site is live on the local host.\n\n' +
            'The idea: ' + idea,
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
      'The mock provider only knows a few task kinds. Nothing was executed. Pick a model provider for real work.',
    );
  }
}

export function createProvider(config: LlmConfig): LlmProvider {
  return config.mode === 'mock' ? new MockProvider() : new HttpProvider(config);
}
