import type { AppConfig } from '../core/config.ts';

export type ProviderId = 'google' | 'x' | 'linkedin' | 'meta';

export interface ProviderAccount {
  account: string;
  externalId: string | null;
}

export interface ProviderDefinition {
  id: ProviderId;
  label: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  usePkce: boolean;
  requiresSecret: boolean;
  /** Loopback works for most; LinkedIn requires HTTPS, so we use code paste. */
  redirectMode: 'loopback' | 'manual';
  docsUrl: string;
  setupSteps: string[];
  caveats: string[];
  clientId(config: AppConfig): string;
  clientSecret(config: AppConfig): string;
  extraAuthorizeParams?: Record<string, string>;
  fetchAccount?(accessToken: string, http: typeof fetch, config: AppConfig): Promise<ProviderAccount>;
}

function tokenHeaders(accessToken: string): Record<string, string> {
  return { authorization: 'Bearer ' + accessToken, accept: 'application/json' };
}

export const PROVIDERS: Record<ProviderId, ProviderDefinition> = {
  google: {
    id: 'google',
    label: 'Google / Gmail',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['https://www.googleapis.com/auth/gmail.modify', 'openid', 'email'],
    usePkce: true,
    requiresSecret: true,
    redirectMode: 'loopback',
    docsUrl: 'https://console.cloud.google.com/apis/credentials',
    setupSteps: [
      'Create (or pick) a Google Cloud project and enable the Gmail API.',
      'Configure the OAuth consent screen. Choose "External" and add your own address as a test user.',
      'Create an OAuth client of type "Desktop app" and copy the client id and secret into .env.',
      'Click Connect below and approve the Gmail access on the Google page.',
    ],
    caveats: [
      'In Testing mode Google expires refresh tokens after 7 days, so you may need to reconnect weekly. That is a Google limit, not a bug here.',
      'gmail.modify covers read, triage, reply and send; no other Gmail scope is needed.',
    ],
    clientId: (config) => config.integrations.google.clientId,
    clientSecret: (config) => config.integrations.google.clientSecret,
    extraAuthorizeParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
    async fetchAccount(accessToken, http) {
      const response = await http('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: tokenHeaders(accessToken),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return { account: 'google-account', externalId: null };
      const data = (await response.json()) as { email?: string; sub?: string };
      return { account: data.email ?? 'google-account', externalId: data.sub ?? null };
    },
  },

  x: {
    id: 'x',
    label: 'X (Twitter)',
    authorizeUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access'],
    usePkce: true,
    requiresSecret: false,
    redirectMode: 'loopback',
    docsUrl: 'https://developer.x.com/en/portal/dashboard',
    setupSteps: [
      'Create an app in the X developer portal with OAuth 2.0 enabled.',
      'Set the app type to a public client (PKCE) and add the redirect URI shown below.',
      'Copy the client id into .env. A client secret is optional.',
      'Connect below and authorise posting on your account.',
    ],
    caveats: [
      'Posting on X is pay-per-use (no free posting tier). OpenPolsia therefore routes X posts through the money gate: each post is an approval request with its estimated cost.',
      'Quote posts require Enterprise access and are not implemented.',
    ],
    clientId: (config) => config.integrations.x.clientId,
    clientSecret: (config) => config.integrations.x.clientSecret,
    async fetchAccount(accessToken, http) {
      const response = await http('https://api.x.com/2/users/me', {
        headers: tokenHeaders(accessToken),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return { account: 'x-account', externalId: null };
      const data = (await response.json()) as { data?: { id?: string; username?: string } };
      return {
        account: data.data?.username ? '@' + data.data.username : 'x-account',
        externalId: data.data?.id ?? null,
      };
    },
  },

  linkedin: {
    id: 'linkedin',
    label: 'LinkedIn',
    authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization',
    tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
    scopes: ['w_member_social', 'openid', 'profile', 'email'],
    usePkce: false,
    requiresSecret: true,
    redirectMode: 'manual',
    docsUrl: 'https://www.linkedin.com/developers/apps',
    setupSteps: [
      'Create a LinkedIn app and request the "Share on LinkedIn" and "Sign in with LinkedIn using OpenID Connect" products.',
      'Add an HTTPS redirect URL in the app (LinkedIn does not allow a loopback http redirect).',
      'Copy the client id and secret into .env, and register a redirect that you can read the resulting URL from.',
      'Click Connect, approve, then paste the full URL you were redirected to back into the wizard.',
    ],
    caveats: [
      'Member posting needs no app review, but the redirect must be HTTPS; that is why this provider uses a paste-the-redirect flow.',
      'Without Marketing Developer Platform approval there is no refresh token: reconnect every 60 days.',
    ],
    clientId: (config) => config.integrations.linkedin.clientId,
    clientSecret: (config) => config.integrations.linkedin.clientSecret,
    async fetchAccount(accessToken, http) {
      const response = await http('https://api.linkedin.com/v2/userinfo', {
        headers: tokenHeaders(accessToken),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return { account: 'linkedin-member', externalId: null };
      const data = (await response.json()) as { sub?: string; name?: string; email?: string };
      return {
        account: data.name || data.email || 'linkedin-member',
        externalId: data.sub ?? null,
      };
    },
  },

  meta: {
    id: 'meta',
    label: 'Instagram (Meta)',
    authorizeUrl: 'https://www.facebook.com/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/oauth/access_token',
    scopes: ['instagram_basic', 'instagram_content_publish', 'pages_show_list', 'pages_read_engagement'],
    usePkce: false,
    requiresSecret: true,
    redirectMode: 'loopback',
    docsUrl: 'https://developers.facebook.com/apps/',
    setupSteps: [
      'Create a Meta app with the Instagram product and add your Instagram Business/Creator account as a tester.',
      'Copy the app id and secret into .env.',
      'Connect below and grant the Instagram permissions.',
      'Publishing images also needs a public image URL: deploy the product site somewhere public first.',
    ],
    caveats: [
      'Publishing requires an Instagram professional account; carousels and reels need extra work.',
      'Instagram cannot upload image bytes: it fetches a public URL, so a local-only site is not enough.',
    ],
    clientId: (config) => config.integrations.meta.appId,
    clientSecret: (config) => config.integrations.meta.appSecret,
    async fetchAccount(accessToken, http, config) {
      const response = await http(
        'https://graph.facebook.com/' + config.integrations.meta.graphVersion + '/me?fields=id,username,name',
        { headers: tokenHeaders(accessToken), signal: AbortSignal.timeout(15_000) },
      );
      if (!response.ok) return { account: 'instagram-account', externalId: null };
      const data = (await response.json()) as { id?: string; username?: string; name?: string };
      return {
        account: data.username ? '@' + data.username : data.name || 'instagram-account',
        externalId: data.id ?? null,
      };
    },
  },
};

export function providerById(id: string): ProviderDefinition | null {
  return (PROVIDERS as Record<string, ProviderDefinition>)[id] ?? null;
}
