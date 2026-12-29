export class GmailError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(message: string, options: { status?: number; detail?: string } = {}) {
    super(message);
    this.name = 'GmailError';
    this.status = options.status ?? 0;
    this.detail = options.detail ?? '';
  }
}

export interface GmailSummary {
  id: string;
  threadId: string;
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  bodyText: string;
  messageIdHeader: string | null;
  references: string | null;
}

export interface GmailOptions {
  http: typeof fetch;
  tokenProvider: () => Promise<string>;
  baseUrl?: string;
}

function header(headers: Array<{ name?: string; value?: string }>, name: string): string {
  const found = headers.find((entry) => (entry.name ?? '').toLowerCase() === name.toLowerCase());
  return found?.value ?? '';
}

function decodeBase64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function extractBodyText(part: {
  mimeType?: string;
  body?: { data?: string };
  parts?: Array<any>;
}): string {
  if (part.mimeType === 'text/plain' && part.body?.data) {
    return decodeBase64Url(part.body.data);
  }
  for (const child of part.parts ?? []) {
    const text = extractBodyText(child);
    if (text) return text;
  }
  return '';
}

export function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function cleanHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Headers may only carry ASCII, so other text goes out as RFC 2047 base64
 * encoded-words. Sent raw, accents, dashes and emoji arrive garbled.
 */
function encodeHeaderText(value: string): string {
  const text = cleanHeader(value);
  if (/^[\x20-\x7e\t]*$/.test(text)) return text;
  const chunks = [''];
  for (const char of text) {
    // 39 bytes keeps each folded line within 76 characters.
    if (Buffer.byteLength(chunks[chunks.length - 1] + char, 'utf8') > 39) chunks.push('');
    chunks[chunks.length - 1] += char;
  }
  return chunks.map((chunk) => '=?UTF-8?B?' + Buffer.from(chunk, 'utf8').toString('base64') + '?=').join('\r\n ');
}

/** RFC 2822 message with proper threading headers, ready for base64url. */
export function buildMimeMessage(input: {
  to: string;
  subject: string;
  body: string;
  from?: string;
  inReplyTo?: string | null;
  references?: string | null;
}): string {
  const lines = [
    'To: ' + cleanHeader(input.to),
    'Subject: ' + encodeHeaderText(input.subject),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
  ];
  if (input.from) lines.unshift('From: ' + cleanHeader(input.from));
  if (input.inReplyTo) lines.push('In-Reply-To: ' + cleanHeader(input.inReplyTo));
  if (input.references) {
    const refs = (input.references + ' ' + (input.inReplyTo ?? '')).trim();
    if (refs) lines.push('References: ' + cleanHeader(refs));
  }
  lines.push('', input.body.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'));
  return lines.join('\r\n');
}

export class GmailClient {
  private readonly http: typeof fetch;
  private readonly tokenProvider: () => Promise<string>;
  private readonly baseUrl: string;

  constructor(options: GmailOptions) {
    this.http = options.http;
    this.tokenProvider = options.tokenProvider;
    this.baseUrl = (options.baseUrl ?? 'https://gmail.googleapis.com/gmail/v1').replace(/\/+$/, '');
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.tokenProvider();
    const response = await this.http(this.baseUrl + path, {
      ...init,
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'application/json',
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(25_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new GmailError('Gmail ' + response.status + ': ' + text.slice(0, 300), {
        status: response.status,
        detail: text.slice(0, 1500),
      });
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async profile(): Promise<{ emailAddress: string }> {
    return this.request('/users/me/profile');
  }

  async listMessages(query = 'is:unread', maxResults = 10): Promise<GmailSummary[]> {
    const params = new URLSearchParams({ q: query, maxResults: String(Math.min(50, maxResults)) });
    const data = await this.request<{ messages?: GmailSummary[] }>('/users/me/messages?' + params.toString());
    return data.messages ?? [];
  }

  async getMessage(id: string): Promise<GmailMessage> {
    const params = new URLSearchParams({ format: 'full' });
    const raw = await this.request<{
      id: string;
      threadId: string;
      labelIds?: string[];
      snippet?: string;
      payload?: { headers?: Array<{ name?: string; value?: string }>; mimeType?: string; body?: { data?: string }; parts?: Array<any> };
    }>('/users/me/messages/' + encodeURIComponent(id) + '?' + params.toString());
    const headers = raw.payload?.headers ?? [];
    return {
      id: raw.id,
      threadId: raw.threadId,
      labelIds: raw.labelIds ?? [],
      from: header(headers, 'From'),
      to: header(headers, 'To'),
      subject: header(headers, 'Subject'),
      date: header(headers, 'Date'),
      snippet: raw.snippet ?? '',
      bodyText: raw.payload ? extractBodyText(raw.payload) : '',
      messageIdHeader: header(headers, 'Message-ID') || null,
      references: header(headers, 'References') || null,
    };
  }

  async modifyMessage(
    id: string,
    change: { addLabelIds?: string[]; removeLabelIds?: string[] },
  ): Promise<void> {
    await this.request('/users/me/messages/' + encodeURIComponent(id) + '/modify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        addLabelIds: change.addLabelIds ?? [],
        removeLabelIds: change.removeLabelIds ?? [],
      }),
    });
  }

  async sendRaw(raw: string, threadId?: string | null): Promise<{ id: string; threadId: string }> {
    return this.request('/users/me/messages/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: toBase64Url(raw), ...(threadId ? { threadId } : {}) }),
    });
  }
}
