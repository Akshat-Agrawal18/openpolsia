/**
 * The model providers OpenPolsia can talk to. Two wire protocols cover all of
 * them: OpenAI-style chat completions (almost everyone, local servers too) and
 * Anthropic's Messages API. Anything else that speaks the first one works
 * through "custom" and a base URL.
 */
export interface ProviderPreset {
  id: string;
  label: string;
  protocol: 'openai' | 'anthropic';
  baseUrl: string;
  /** Environment variable holding this provider's key, or null when it needs none. */
  keyEnv: string | null;
  needsKey: boolean;
  /** Empty when the operator has to pick: we do not guess other vendors' model names. */
  defaultModel: string;
  /** Only self-hosted and custom endpoints take a URL from the dashboard, so a saved key cannot be redirected. */
  editableBaseUrl: boolean;
}

function cloud(id: string, label: string, baseUrl: string, keyEnv: string, extra: Partial<ProviderPreset> = {}): ProviderPreset {
  return { id, label, protocol: 'openai', baseUrl, keyEnv, needsKey: true, defaultModel: '', editableBaseUrl: false, ...extra };
}

function selfHosted(id: string, label: string, baseUrl: string): ProviderPreset {
  return { id, label, protocol: 'openai', baseUrl, keyEnv: null, needsKey: false, defaultModel: '', editableBaseUrl: true };
}

export const PROVIDERS: ProviderPreset[] = [
  cloud('deepseek', 'DeepSeek', 'https://api.deepseek.com', 'DEEPSEEK_API_KEY', { defaultModel: 'deepseek-flash' }),
  cloud('openai', 'OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY'),
  cloud('anthropic', 'Anthropic', 'https://api.anthropic.com', 'ANTHROPIC_API_KEY', { protocol: 'anthropic' }),
  cloud('google', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'GEMINI_API_KEY'),
  cloud('openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY'),
  cloud('groq', 'Groq', 'https://api.groq.com/openai/v1', 'GROQ_API_KEY'),
  cloud('mistral', 'Mistral', 'https://api.mistral.ai/v1', 'MISTRAL_API_KEY'),
  cloud('xai', 'xAI', 'https://api.x.ai/v1', 'XAI_API_KEY'),
  cloud('together', 'Together AI', 'https://api.together.xyz/v1', 'TOGETHER_API_KEY'),
  selfHosted('ollama', 'Ollama (on this computer)', 'http://127.0.0.1:11434/v1'),
  selfHosted('lmstudio', 'LM Studio (on this computer)', 'http://127.0.0.1:1234/v1'),
  // Key (if any) is typed in the dashboard, or LLM_API_KEY when LLM_PROVIDER=custom.
  selfHosted('custom', 'Custom (OpenAI-compatible)', ''),
];

export function findProvider(id: string): ProviderPreset | null {
  return PROVIDERS.find((preset) => preset.id === id) ?? null;
}

export function trimUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** A base URL left over from another provider must never receive this provider's key. */
export function belongsToAnother(url: string, id: string): boolean {
  return PROVIDERS.some((preset) => preset.id !== id && preset.baseUrl !== '' && preset.baseUrl === trimUrl(url));
}
