export class SocialError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly terminal: boolean;

  constructor(message: string, options: { status?: number; detail?: string; terminal?: boolean } = {}) {
    super(message);
    this.name = 'SocialError';
    this.status = options.status ?? 0;
    this.detail = options.detail ?? '';
    this.terminal = options.terminal ?? false;
  }
}

export interface PostResult {
  platform: string;
  id: string;
  url: string | null;
}

interface ClientOptions {
  http: typeof fetch;
  tokenProvider: () => Promise<string>;
}

async function parseJson(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { raw: text };
  }
}

/** X API v2 user-context posting. Pay-per-use, so callers must pass the money gate first. */
export class XClient {
  private readonly http: typeof fetch;
  private readonly tokenProvider: () => Promise<string>;

  constructor(options: ClientOptions) {
    this.http = options.http;
    this.tokenProvider = options.tokenProvider;
  }

  async post(text: string, replyToId?: string | null): Promise<PostResult> {
    const token = await this.tokenProvider();
    const body: Record<string, unknown> = { text };
    if (replyToId) body.reply = { in_reply_to_tweet_id: replyToId };
    const response = await this.http('https://api.x.com/2/tweets', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const payload = await parseJson(response);
    if (!response.ok) {
      const detail = payload.detail ?? payload.title ?? JSON.stringify(payload).slice(0, 300);
      const duplicate = /duplicate/i.test(String(detail));
      throw new SocialError('X rejected the post (' + response.status + '): ' + detail, {
        status: response.status,
        detail,
        terminal: duplicate || response.status === 403,
      });
    }
    const id = String(payload.data?.id ?? '');
    return { platform: 'x', id, url: id ? 'https://x.com/i/web/status/' + id : null };
  }
}

/** LinkedIn member posting via the current Posts API. */
export class LinkedInClient {
  private readonly http: typeof fetch;
  private readonly tokenProvider: () => Promise<string>;
  private readonly authorProvider: () => Promise<string | null>;
  private readonly version: string;

  constructor(
    options: ClientOptions & { authorProvider: () => Promise<string | null>; version: string },
  ) {
    this.http = options.http;
    this.tokenProvider = options.tokenProvider;
    this.authorProvider = options.authorProvider;
    this.version = options.version;
  }

  async post(text: string): Promise<PostResult> {
    const token = await this.tokenProvider();
    const sub = await this.authorProvider();
    if (!sub) {
      throw new SocialError('LinkedIn member id is unknown. Reconnect LinkedIn so the account can be identified.', {
        terminal: true,
      });
    }
    const author = sub.startsWith('urn:li:') ? sub : 'urn:li:person:' + sub;
    const response = await this.http('https://api.linkedin.com/rest/posts', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'linkedin-version': this.version,
        'x-restli-protocol-version': '2.0.0',
      },
      body: JSON.stringify({
        author,
        commentary: text,
        visibility: 'PUBLIC',
        distribution: {
          feedDistribution: 'MAIN_FEED',
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const payload = await parseJson(response);
    if (!response.ok) {
      throw new SocialError(
        'LinkedIn rejected the post (' + response.status + '): ' +
          String(payload.message ?? payload.error ?? '').slice(0, 300),
        { status: response.status, detail: JSON.stringify(payload).slice(0, 800), terminal: response.status === 403 },
      );
    }
    const id = response.headers.get('x-restli-id') ?? String(payload.id ?? '');
    return {
      platform: 'linkedin',
      id,
      url: id ? 'https://www.linkedin.com/feed/update/' + id + '/' : null,
    };
  }
}

/**
 * Instagram content publishing. It fetches images from a public URL, so a
 * local-only site is not enough: the checker below refuses before the API call.
 */
export class InstagramClient {
  private readonly http: typeof fetch;
  private readonly tokenProvider: () => Promise<string>;
  private readonly accountIdProvider: () => Promise<string | null>;
  private readonly graphVersion: string;

  constructor(
    options: ClientOptions & { accountIdProvider: () => Promise<string | null>; graphVersion: string },
  ) {
    this.http = options.http;
    this.tokenProvider = options.tokenProvider;
    this.accountIdProvider = options.accountIdProvider;
    this.graphVersion = options.graphVersion;
  }

  async publish(input: { imageUrl: string; caption: string }): Promise<PostResult> {
    if (!/^https:\/\//.test(input.imageUrl)) {
      throw new SocialError(
        'Instagram needs a public HTTPS image URL. Deploy the site to a public host first.',
        { terminal: true },
      );
    }
    const token = await this.tokenProvider();
    const accountId = await this.accountIdProvider();
    if (!accountId) {
      throw new SocialError(
        'Instagram account id is unknown. Reconnect Instagram so the professional account is identified.',
        { terminal: true },
      );
    }
    const base = 'https://graph.facebook.com/' + this.graphVersion + '/' + accountId;
    const create = await this.post(base + '/media', { image_url: input.imageUrl, caption: input.caption, access_token: token });
    if (!create) throw new SocialError('Instagram did not return a media container id.');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const published = await this.post(base + '/media_publish', { creation_id: create, access_token: token });
    if (!published) throw new SocialError('Instagram did not return a media id.');
    return { platform: 'instagram', id: published, url: null };
  }

  private async post(url: string, body: Record<string, string>): Promise<string | null> {
    const response = await this.http(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(30_000),
    });
    const payload = await parseJson(response);
    if (!response.ok) {
      const message = payload.error?.message ?? JSON.stringify(payload).slice(0, 300);
      throw new SocialError('Instagram error (' + response.status + '): ' + message, {
        status: response.status,
        terminal: response.status === 403,
      });
    }
    return payload.id ? String(payload.id) : null;
  }
}
