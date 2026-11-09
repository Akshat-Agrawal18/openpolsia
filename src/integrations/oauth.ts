import crypto from 'node:crypto';

export class OAuthError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(message: string, options: { status?: number; detail?: string } = {}) {
    super(message);
    this.name = 'OAuthError';
    this.status = options.status ?? 0;
    this.detail = options.detail ?? '';
  }
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  tokenType: string;
  scopes: string[];
  expiresIn: number | null;
}

export function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(crypto.randomBytes(48));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function randomState(): string {
  return base64Url(crypto.randomBytes(24));
}

export function buildAuthorizeUrl(input: {
  authorizeUrl: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  codeChallenge?: string;
  extraParams?: Record<string, string>;
}): string {
  const url = new URL(input.authorizeUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('scope', input.scopes.join(' '));
  url.searchParams.set('state', input.state);
  if (input.codeChallenge) {
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  for (const [key, value] of Object.entries(input.extraParams ?? {})) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

function parseTokenResponse(payload: Record<string, unknown>): TokenSet {
  const accessToken = payload.access_token;
  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new OAuthError('Token response did not contain an access token', {
      detail: JSON.stringify(payload).slice(0, 500),
    });
  }
  const expiresIn = typeof payload.expires_in === 'number' ? payload.expires_in : null;
  return {
    accessToken,
    refreshToken: typeof payload.refresh_token === 'string' ? payload.refresh_token : null,
    tokenType: typeof payload.token_type === 'string' ? payload.token_type : 'Bearer',
    scopes: typeof payload.scope === 'string' ? payload.scope.split(/[ ,]+/).filter(Boolean) : [],
    expiresIn,
  };
}

async function postForm(
  url: string,
  params: Record<string, string>,
  http: typeof fetch,
): Promise<Record<string, unknown>> {
  const response = await http(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let payload: Record<string, unknown> = {};
  try {
    payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    payload = { raw: text };
  }
  if (!response.ok) {
    const error = typeof payload.error === 'string' ? payload.error : 'HTTP ' + response.status;
    const description =
      typeof payload.error_description === 'string' ? payload.error_description : String(payload.raw ?? '');
    throw new OAuthError('Token endpoint error: ' + error + (description ? ' (' + description + ')' : ''), {
      status: response.status,
      detail: text.slice(0, 1000),
    });
  }
  return payload;
}

export async function exchangeAuthorizationCode(input: {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier?: string;
  http: typeof fetch;
}): Promise<TokenSet> {
  const params: Record<string, string> = {
    grant_type: 'authorization_code',
    code: input.code,
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
  };
  if (input.clientSecret) params.client_secret = input.clientSecret;
  if (input.codeVerifier) params.code_verifier = input.codeVerifier;
  return parseTokenResponse(await postForm(input.tokenUrl, params, input.http));
}

export async function refreshAccessToken(input: {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
  http: typeof fetch;
}): Promise<TokenSet> {
  const params: Record<string, string> = {
    grant_type: 'refresh_token',
    refresh_token: input.refreshToken,
    client_id: input.clientId,
  };
  if (input.clientSecret) params.client_secret = input.clientSecret;
  return parseTokenResponse(await postForm(input.tokenUrl, params, input.http));
}
