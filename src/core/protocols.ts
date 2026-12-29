import type { ChatMessage, ChatRequest, ToolSchema } from './llm.ts';
import { LlmError } from './llm.ts';

/**
 * Translation between OpenPolsia's one message shape and the two wire protocols.
 * Tool names carry dots here ("site.build"); several providers only accept
 * letters, digits, "_" and "-", so names are swapped on the way out and back.
 */
export interface WireRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface WireReply {
  content: string | null;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  usage: { inputTokens: number; outputTokens: number };
  /** The assistant turn exactly as the provider sent it, to hand back on the next step. */
  raw: unknown;
}

export interface Endpoint {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
}

/** Quirks learned from a provider's own error replies, so one process adapts once. */
export interface Quirks {
  maxCompletionTokens?: boolean;
  noTemperature?: boolean;
}

export function wireName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

function realName(wire: string, tools: ToolSchema[] | undefined): string {
  return (tools ?? []).find((tool) => wireName(tool.function.name) === wire)?.function.name ?? wire;
}

// ---------------------------------------------------------------- OpenAI style

export function openaiRequest(request: ChatRequest, endpoint: Endpoint, quirks: Quirks): WireRequest {
  const messages = request.messages.map((message) => {
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.tool_call_id, content: message.content ?? '' };
    }
    if (message.role === 'assistant' && message.tool_calls) {
      // raw keeps provider extras (for example signatures) that must come back untouched.
      const calls = Array.isArray(message.raw)
        ? message.raw
        : message.tool_calls.map((call) => ({
            ...call,
            function: { ...call.function, name: wireName(call.function.name) },
          }));
      return { role: 'assistant', content: message.content, tool_calls: calls };
    }
    return { role: message.role, content: message.content ?? '' };
  });
  const tools = request.toolChoice === 'none' ? [] : (request.tools ?? []);
  return {
    url: endpoint.baseUrl + '/chat/completions',
    headers: {
      'content-type': 'application/json',
      ...(endpoint.apiKey ? { authorization: 'Bearer ' + endpoint.apiKey } : {}),
    },
    body: {
      model: endpoint.model,
      messages,
      ...(quirks.noTemperature ? {} : { temperature: request.temperature ?? 0.2 }),
      [quirks.maxCompletionTokens ? 'max_completion_tokens' : 'max_tokens']: endpoint.maxTokens,
      stream: false,
      ...(tools.length > 0
        ? {
            tools: tools.map((tool) => ({ ...tool, function: { ...tool.function, name: wireName(tool.function.name) } })),
            tool_choice: 'auto',
          }
        : {}),
    },
  };
}

/** Returns true when a 400 told us something we can fix and retry. */
export function learnQuirk(errorText: string, quirks: Quirks): boolean {
  if (!quirks.maxCompletionTokens && errorText.includes('max_completion_tokens')) {
    quirks.maxCompletionTokens = true;
    return true;
  }
  if (!quirks.noTemperature && /temperature/i.test(errorText) && /unsupported|not support|only the default/i.test(errorText)) {
    quirks.noTemperature = true;
    return true;
  }
  return false;
}

export function openaiReply(payload: any, request: ChatRequest): WireReply {
  const choice = payload?.choices?.[0];
  if (!choice) {
    throw new LlmError('Model returned no choices', { retryable: true, detail: JSON.stringify(payload).slice(0, 1000) });
  }
  const message = choice.message ?? {};
  const calls = (message.tool_calls ?? [])
    .filter((call: any) => call.function?.name)
    .map((call: any, index: number) => ({ ...call, id: call.id ?? 'call_' + Date.now() + '_' + index, type: 'function' }));
  return {
    content: typeof message.content === 'string' ? message.content : null,
    toolCalls: calls.map((call: any) => ({
      id: call.id,
      name: realName(String(call.function.name), request.tools),
      arguments: call.function.arguments || '{}',
    })),
    usage: {
      inputTokens: payload.usage?.prompt_tokens ?? 0,
      outputTokens: payload.usage?.completion_tokens ?? 0,
    },
    raw: calls.length > 0 ? calls : undefined,
  };
}

// ------------------------------------------------------------------- Anthropic

export const ANTHROPIC_VERSION = '2026-10-21';

export function anthropicUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/v1$/, '') + '/v1/' + path;
}

export function anthropicHeaders(apiKey: string): Record<string, string> {
  return { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION };
}

function jsonObject(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function assistantBlocks(message: ChatMessage): unknown[] {
  // Thinking blocks are only valid if returned exactly as received.
  if (Array.isArray(message.raw)) return message.raw;
  const blocks: unknown[] = [];
  if (message.content) blocks.push({ type: 'text', text: message.content });
  for (const call of message.tool_calls ?? []) {
    blocks.push({ type: 'tool_use', id: call.id, name: wireName(call.function.name), input: jsonObject(call.function.arguments) });
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '(no reply)' }];
}

export function anthropicRequest(request: ChatRequest, endpoint: Endpoint): WireRequest {
  const system: unknown[] = [];
  const messages: Array<{ role: 'user' | 'assistant'; content: any }> = [];
  for (const message of request.messages) {
    if (message.role === 'system') {
      if (message.content) system.push({ type: 'text', text: message.content });
    } else if (message.role === 'assistant') {
      messages.push({ role: 'assistant', content: assistantBlocks(message) });
    } else if (message.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content ?? '' };
      const last = messages[messages.length - 1];
      // All results of one turn travel in a single user message.
      if (last?.role === 'user' && Array.isArray(last.content)) last.content.push(block);
      else messages.push({ role: 'user', content: [block] });
    } else {
      messages.push({ role: 'user', content: message.content ?? '' });
    }
  }
  return {
    url: anthropicUrl(endpoint.baseUrl, 'messages'),
    headers: anthropicHeaders(endpoint.apiKey),
    body: {
      model: endpoint.model,
      // Thinking counts against this cap, so a small one cuts replies off.
      max_tokens: Math.max(16_000, endpoint.maxTokens),
      cache_control: { type: 'ephemeral' },
      system,
      messages,
      ...(request.tools && request.tools.length > 0
        ? {
            tools: request.tools.map((tool) => ({
              name: wireName(tool.function.name),
              description: tool.function.description,
              input_schema: tool.function.parameters,
            })),
            tool_choice: { type: request.toolChoice === 'none' ? 'none' : 'auto' },
          }
        : {}),
    },
  };
}

export function anthropicReply(payload: any, request: ChatRequest): WireReply {
  if (payload?.stop_reason === 'refusal') {
    throw new LlmError('The model declined this request.', { retryable: false });
  }
  if (payload?.stop_reason === 'max_tokens') {
    // A tool call cut off here would run with half its arguments.
    throw new LlmError('The reply hit the output limit. Raise LLM_MAX_OUTPUT_TOKENS.', { retryable: false });
  }
  const blocks: any[] = Array.isArray(payload?.content) ? payload.content : [];
  if (blocks.length === 0) {
    throw new LlmError('Model returned no content', { retryable: true, detail: JSON.stringify(payload).slice(0, 1000) });
  }
  const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('');
  const usage = payload.usage ?? {};
  return {
    content: text || null,
    toolCalls:
      payload.stop_reason === 'tool_use'
        ? blocks
            .filter((block) => block.type === 'tool_use')
            .map((block) => ({
              id: block.id,
              name: realName(block.name, request.tools),
              arguments: JSON.stringify(block.input ?? {}),
            }))
        : [],
    usage: {
      inputTokens:
        (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
      outputTokens: usage.output_tokens ?? 0,
    },
    raw: blocks,
  };
}
