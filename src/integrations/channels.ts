import { SocialError, type PostResult } from './social.ts';

async function parseJson(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { raw: text };
  }
}

/** Resolves the Page access token and linked Instagram account for a Facebook Page. */
export async function resolveMetaPage(
  http: typeof fetch,
  graphVersion: string,
  userToken: string,
  pageId: string | null,
): Promise<{ pageId: string; pageToken: string; instagramId: string | null }> {
  if (!pageId) {
    throw new SocialError('No Facebook Page is linked. Reconnect Meta and select the company Page.', { terminal: true });
  }
  const url =
    'https://graph.facebook.com/' + graphVersion + '/' + encodeURIComponent(pageId) +
    '?fields=access_token,instagram_business_account';
  const response = await http(url, {
    headers: { authorization: 'Bearer ' + userToken, accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await parseJson(response);
  if (!response.ok || !payload.access_token) {
    throw new SocialError(
      'Could not read the Page token (' + response.status + '). Reconnect Meta with Page permissions.',
      { status: response.status, terminal: true },
    );
  }
  return {
    pageId,
    pageToken: String(payload.access_token),
    instagramId: payload.instagram_business_account?.id ? String(payload.instagram_business_account.id) : null,
  };
}

/** Facebook Page feed posting via the Graph API (free). */
export class FacebookPageClient {
  private readonly options: { http: typeof fetch; graphVersion: string; pageId: string; pageToken: string };

  constructor(options: { http: typeof fetch; graphVersion: string; pageId: string; pageToken: string }) {
    this.options = options;
  }

  async post(text: string, link?: string | null): Promise<PostResult> {
    const body: Record<string, string> = { message: text, access_token: this.options.pageToken };
    if (link) body.link = link;
    const response = await this.options.http(
      'https://graph.facebook.com/' + this.options.graphVersion + '/' + this.options.pageId + '/feed',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(body).toString(),
        signal: AbortSignal.timeout(20_000),
      },
    );
    const payload = await parseJson(response);
    if (!response.ok) {
      throw new SocialError(
        'Facebook rejected the post (' + response.status + '): ' + String(payload.error?.message ?? '').slice(0, 300),
        { status: response.status, terminal: response.status === 400 || response.status === 403 },
      );
    }
    const id = String(payload.id ?? '');
    return { platform: 'facebook', id, url: id ? 'https://www.facebook.com/' + id : null };
  }
}

/** Bluesky posting with a handle + app password (free, no app review). */
export class BlueskyClient {
  private readonly options: { http: typeof fetch; handle: string; appPassword: string; service?: string };

  constructor(options: { http: typeof fetch; handle: string; appPassword: string; service?: string }) {
    this.options = options;
  }

  async post(text: string): Promise<PostResult> {
    const service = this.options.service ?? 'https://bsky.social';
    const session = await this.options.http(service + '/xrpc/com.atproto.server.createSession', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: this.options.handle, password: this.options.appPassword }),
      signal: AbortSignal.timeout(15_000),
    });
    const auth = await parseJson(session);
    if (!session.ok || !auth.accessJwt) {
      throw new SocialError(
        'Bluesky login failed (' + session.status + '). Check BLUESKY_HANDLE and BLUESKY_APP_PASSWORD.',
        { status: session.status, terminal: true },
      );
    }
    const response = await this.options.http(service + '/xrpc/com.atproto.repo.createRecord', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth.accessJwt },
      body: JSON.stringify({
        repo: auth.did,
        collection: 'app.bsky.feed.post',
        record: { $type: 'app.bsky.feed.post', text, createdAt: new Date().toISOString() },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await parseJson(response);
    if (!response.ok) {
      throw new SocialError(
        'Bluesky rejected the post (' + response.status + '): ' + String(payload.message ?? '').slice(0, 300),
        { status: response.status, terminal: response.status === 400 },
      );
    }
    const uri = String(payload.uri ?? '');
    const rkey = uri.split('/').pop() ?? '';
    return {
      platform: 'bluesky',
      id: uri,
      url: rkey ? 'https://bsky.app/profile/' + this.options.handle + '/post/' + rkey : null,
    };
  }
}

/** Telegram channel broadcast through a bot (free). */
export class TelegramClient {
  private readonly options: { http: typeof fetch; botToken: string; chatId: string };

  constructor(options: { http: typeof fetch; botToken: string; chatId: string }) {
    this.options = options;
  }

  async post(text: string): Promise<PostResult> {
    const response = await this.options.http(
      'https://api.telegram.org/bot' + this.options.botToken + '/sendMessage',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: this.options.chatId, text }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    const payload = await parseJson(response);
    if (!response.ok || payload.ok === false) {
      throw new SocialError(
        'Telegram rejected the message (' + response.status + '): ' + String(payload.description ?? '').slice(0, 300),
        { status: response.status, terminal: response.status === 400 || response.status === 403 },
      );
    }
    const id = String(payload.result?.message_id ?? '');
    const chat = String(this.options.chatId);
    return {
      platform: 'telegram',
      id,
      url: chat.startsWith('@') && id ? 'https://t.me/' + chat.slice(1) + '/' + id : null,
    };
  }
}
