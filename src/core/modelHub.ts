import path from 'node:path';
import { resolveLlm, type AppConfig, type LlmChoice, type LlmConfig } from './config.ts';
import { configProblem, HttpProvider, MockProvider, type ChatRequest, type ChatResponse, type LlmProvider, type ProviderStatus } from './llm.ts';
import { anthropicHeaders, anthropicUrl } from './protocols.ts';
import { findProvider, PROVIDERS } from './providers.ts';
import type { QuietHours } from './schedule.ts';
import { TokenStore } from '../integrations/tokenStore.ts';
import { nowIso } from './util.ts';

/** A problem with the chosen settings, worded so the dashboard can show it as is. */
export class LlmSettingsError extends Error {}

interface Settings {
  getSetting<T>(key: string, fallback: T): T;
  setSetting(key: string, value: unknown): void;
}

export interface LlmInput {
  provider?: unknown;
  model?: unknown;
  strategyModel?: unknown;
  apiKey?: unknown;
  baseUrl?: unknown;
}

function text(input: unknown, name: string, max: number): string {
  if (input === undefined || input === null) return '';
  if (typeof input !== 'string' || input.length > max) throw new LlmSettingsError(name + ' is not valid.');
  return input.trim();
}

/**
 * The model the agents use, switchable while the app runs. Keys picked in the
 * dashboard are encrypted on this computer (data/secrets) and never sent back.
 */
export class ModelHub implements LlmProvider {
  private readonly config: LlmConfig;
  private readonly settings: Settings;
  private readonly keys: TokenStore;
  private readonly schedule: QuietHours;
  private readonly http: typeof fetch;
  private inner: LlmProvider;
  private problem: string | null = null;

  constructor(
    app: AppConfig,
    settings: Settings,
    schedule: QuietHours,
    http: typeof fetch = (input, init) => fetch(input, init),
  ) {
    this.config = app.llm;
    this.settings = settings;
    this.schedule = schedule;
    this.http = http;
    this.keys = new TokenStore(path.join(app.paths.secretsDir, 'llm-keys.enc.json'), app.paths.keyPath);
    this.inner = this.config.mode === 'mock' ? new MockProvider() : new HttpProvider(this.config, { http });
  }

  /** Apply the dashboard's saved choice over .env, and fall back to the labelled offline demo if unusable. */
  start(): void {
    if (this.config.mode === 'mock') return; // LLM_MODE=mock was asked for explicitly
    const saved = this.saved();
    if (saved?.provider === 'mock') {
      this.useMock(null);
      return;
    }
    if (saved) {
      try {
        this.apply(saved, this.savedKey(saved.provider));
        return;
      } catch {
        // A provider that no longer exists: ignore it and keep the .env settings.
      }
    }
    const problem = configProblem(this.config);
    if (problem) this.useMock(problem);
  }

  get id(): string {
    return this.inner.id;
  }

  get label(): string {
    return this.inner.label;
  }

  status(): ProviderStatus {
    return this.problem
      ? { ok: false, detail: this.problem + ' Running the offline demo until then.' }
      : this.inner.status();
  }

  chat(request: ChatRequest): Promise<ChatResponse> {
    return this.inner.chat(request);
  }

  private saved(): LlmChoice | null {
    return this.settings.getSetting<LlmChoice | null>('llm', null);
  }

  private savedKey(provider: string): string {
    return this.keys.get('llm:' + provider)?.accessToken ?? '';
  }

  private useMock(problem: string | null): void {
    this.config.mode = 'mock';
    this.inner = new MockProvider();
    this.problem = problem;
  }

  private apply(choice: LlmChoice, key: string): void {
    Object.assign(this.config, resolveLlm(choice, key));
    this.schedule.update(this.config.quietHours);
    const problem = configProblem(this.config);
    if (problem) {
      this.useMock(problem);
      return;
    }
    this.config.mode = 'live';
    this.inner = new HttpProvider(this.config, { http: this.http });
    this.problem = null;
  }

  describe(): { providers: unknown[]; current: Record<string, unknown> } {
    const providers = PROVIDERS.map((preset) => ({
      id: preset.id,
      label: preset.label,
      needsKey: preset.needsKey,
      editableBaseUrl: preset.editableBaseUrl,
      baseUrl: preset.baseUrl,
      defaultModel: preset.defaultModel,
      keySaved: Boolean(resolveLlm({ provider: preset.id }, this.savedKey(preset.id)).apiKey),
    }));
    providers.push({
      id: 'mock',
      label: 'Offline demo (no AI)',
      needsKey: false,
      editableBaseUrl: false,
      baseUrl: '',
      defaultModel: '',
      keySaved: false,
    });
    const demo = this.config.mode === 'mock' && !this.problem;
    return {
      providers,
      current: {
        provider: demo ? 'mock' : this.config.provider,
        model: demo ? '' : this.config.model,
        strategyModel: demo ? '' : this.config.strategyModel,
        baseUrl: demo ? '' : this.config.baseUrl,
        ready: this.config.mode === 'live',
        detail: this.status().detail,
      },
    };
  }

  /** Validate, save and switch. Nothing is saved unless the choice is usable. */
  configure(input: LlmInput): void {
    const provider = text(input.provider, 'provider', 40).toLowerCase();
    if (provider === 'mock') {
      this.settings.setSetting('llm', { provider });
      this.useMock(null);
      return;
    }
    const preset = findProvider(provider);
    if (!preset) throw new LlmSettingsError('Pick a provider from the list.');

    const before = this.saved();
    const same = before?.provider === provider ? before : null;
    const model = text(input.model, 'model', 200);
    const choice: LlmChoice = {
      provider,
      model: model || same?.model || '',
      // A new main model resets the planning model unless one is given.
      strategyModel: text(input.strategyModel, 'strategyModel', 200) || (model ? '' : same?.strategyModel || ''),
      baseUrl: preset.editableBaseUrl ? text(input.baseUrl, 'baseUrl', 500) || same?.baseUrl || '' : '',
    };
    const newKey = text(input.apiKey, 'apiKey', 500);
    if (/\s/.test(newKey)) throw new LlmSettingsError('That key has a space in it. Copy it again.');
    const key = newKey || this.savedKey(provider);

    const problem = configProblem({ ...this.config, ...resolveLlm(choice, key) });
    if (problem) throw new LlmSettingsError(problem);

    if (newKey) {
      this.keys.set({
        provider: 'llm:' + provider,
        account: null,
        externalId: null,
        accessToken: newKey,
        refreshToken: null,
        tokenType: 'apikey',
        scopes: [],
        expiresAt: null,
        updatedAt: nowIso(),
      });
    }
    this.settings.setSetting('llm', choice);
    this.apply(choice, key);
  }

  /** The provider's own model list, so nobody has to type a model name. */
  async listModels(input: LlmInput): Promise<string[]> {
    const provider = text(input.provider, 'provider', 40).toLowerCase();
    const preset = findProvider(provider);
    if (!preset) throw new LlmSettingsError('Pick a provider from the list.');
    const newKey = text(input.apiKey, 'apiKey', 500);
    const target = resolveLlm(
      { provider, baseUrl: preset.editableBaseUrl ? text(input.baseUrl, 'baseUrl', 500) : '' },
      newKey || this.savedKey(provider),
    );
    if (preset.needsKey && !target.apiKey) throw new LlmSettingsError('Paste your ' + preset.label + ' key first.');
    if (!/^https?:\/\//.test(target.baseUrl)) throw new LlmSettingsError('The server address must start with http:// or https://.');

    const anthropic = preset.protocol === 'anthropic';
    let response: Response;
    try {
      response = await this.http(anthropic ? anthropicUrl(target.baseUrl, 'models?limit=100') : target.baseUrl + '/models', {
        headers: anthropic
          ? anthropicHeaders(target.apiKey)
          : target.apiKey
            ? { authorization: 'Bearer ' + target.apiKey }
            : {},
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new LlmSettingsError('Could not reach ' + preset.label + '. Is it running, and is the address right?');
    }
    if (!response.ok) {
      throw new LlmSettingsError(
        response.status === 401 || response.status === 403
          ? preset.label + ' did not accept that key.'
          : preset.label + ' could not list its models (HTTP ' + response.status + ').',
      );
    }
    const payload = (await response.json().catch(() => null)) as { data?: Array<{ id?: unknown }> } | null;
    return (payload?.data ?? [])
      .map((entry) => String(entry.id ?? '').replace(/^models\//, ''))
      .filter(Boolean)
      .sort();
  }

  get fallbackReason(): string | null {
    return this.problem;
  }
}
