import type { AppConfig } from '../core/config.ts';

export type ProviderId = 'google' | 'linkedin' | 'meta';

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
    label: 'Facebook Page + Instagram (Meta)',
    authorizeUrl: 'https://www.facebook.com/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/oauth/access_token',
    scopes: [
      'pages_show_list',
      'pages_read_engagement',
      'pages_manage_posts',
      'instagram_basic',
      'instagram_content_publish',
    ],
    usePkce: false,
    requiresSecret: true,
    redirectMode: 'loopback',
    docsUrl: 'https://developers.facebook.com/apps/',
    setupSteps: [
      'Create a Facebook Page for the company (free), and optionally link an Instagram Business/Creator account to it.',
      'Create a Meta app (type Business) at developers.facebook.com and add the "Facebook Login for Business" and Instagram products.',
      'Copy the app id and secret into .env.',
      'Connect below and select the company Page (and its Instagram account) when Meta asks.',
      'Publishing images also needs a public image URL: deploy the product site somewhere public first.',
    ],
    caveats: [
      'Facebook Page posts are free. While the app is in Development mode only app admins/testers can authorise it, which is fine for your own Page.',
      'Publishing to Instagram requires a professional account linked to the Page; carousels and reels are not implemented.',
      'Instagram cannot upload image bytes: it fetches a public URL, so a local-only site is not enough.',
    ],
    clientId: (config) => config.integrations.meta.appId,
    clientSecret: (config) => config.integrations.meta.appSecret,
    async fetchAccount(accessToken, http, config) {
      // The external id is the first managed Page; posting resolves its Page token at send time.
      const response = await http(
        'https://graph.facebook.com/' + config.integrations.meta.graphVersion + '/me/accounts?fields=id,name&limit=1',
        { headers: tokenHeaders(accessToken), signal: AbortSignal.timeout(15_000) },
      );
      if (!response.ok) return { account: 'meta-account', externalId: null };
      const data = (await response.json()) as { data?: Array<{ id?: string; name?: string }> };
      const page = data.data?.[0];
      return { account: page?.name ? 'Page: ' + page.name : 'meta-account (no Page found)', externalId: page?.id ?? null };
    },
  },
};

export function providerById(id: string): ProviderDefinition | null {
  return (PROVIDERS as Record<string, ProviderDefinition>)[id] ?? null;
}
