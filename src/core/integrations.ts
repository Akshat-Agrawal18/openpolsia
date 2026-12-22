import type { AppConfig } from './config.ts';
import type { Db } from './db.ts';
import type { EventLog } from './events.ts';
import { TokenStore, type StoredToken } from '../integrations/tokenStore.ts';
import { PROVIDERS, type ProviderDefinition, type ProviderId } from '../integrations/providers.ts';
import {
  buildAuthorizeUrl,
  createPkcePair,
  exchangeAuthorizationCode,
  randomState,
  refreshAccessToken,
  OAuthError,
} from '../integrations/oauth.ts';
import { nowIso } from './util.ts';

export class NotConnectedError extends Error {
  readonly provider: string;

  constructor(provider: string, message: string) {
    super(message);
    this.name = 'NotConnectedError';
    this.provider = provider;
  }
}

export interface IntegrationStatus {
  id: ProviderId;
  label: string;
  configured: boolean;
  connected: boolean;
  account: string | null;
  scopes: string[];
  expiresAt: string | null;
  redirectUri: string;
  redirectMode: 'loopback' | 'manual';
  docsUrl: string;
  setupSteps: string[];
  caveats: string[];
  missing: string[];
}

interface PendingFlow {
  provider: ProviderId;
  state: string;
  codeVerifier: string | null;
  redirectUri: string;
  createdAt: number;
}

interface IntegrationManagerOptions {
  config: AppConfig;
  db: Db;
  tokens: TokenStore;
  http: typeof fetch;
  events?: EventLog;
}

const PENDING_TTL_MS = 10 * 60_000;

/**
 * Owns OAuth flows, token storage and refresh for the four integrations.
 * Everything is local: the redirect lands on this app's loopback callback.
 */
export class IntegrationManager {
  private readonly config: AppConfig;
  private readonly db: Db;
  private readonly tokens: TokenStore;
  private readonly http: typeof fetch;
  private readonly events: EventLog | undefined;
  private readonly pending = new Map<string, PendingFlow>();

  constructor(options: IntegrationManagerOptions) {
    this.config = options.config;
    this.db = options.db;
    this.tokens = options.tokens;
    this.http = options.http;
    this.events = options.events;
  }

  redirectUri(id: ProviderId): string {
    return (
      'http://' + this.config.server.host + ':' + this.config.server.port + '/oauth/' + id + '/callback'
    );
  }

  private missing(definition: ProviderDefinition): string[] {
    const missing: string[] = [];
    if (!definition.clientId(this.config)) {
      missing.push(
        definition.id === 'google'
          ? 'GOOGLE_CLIENT_ID'
          : definition.id === 'linkedin'
            ? 'LINKEDIN_CLIENT_ID'
            : 'META_APP_ID',
      );
    }
    if (definition.requiresSecret && !definition.clientSecret(this.config)) {
      missing.push(
        definition.id === 'google'
          ? 'GOOGLE_CLIENT_SECRET'
          : definition.id === 'linkedin'
            ? 'LINKEDIN_CLIENT_SECRET'
            : 'META_APP_SECRET',
      );
    }
    return missing;
  }

  status(id: ProviderId): IntegrationStatus {
    const definition = PROVIDERS[id];
    const record = this.tokens.get(id);
    const connected = Boolean(record && (!record.expiresAt || new Date(record.expiresAt).getTime() > Date.now()));
    return {
      id,
      label: definition.label,
      configured: this.missing(definition).length === 0,
      connected,
      account: record?.account ?? null,
      scopes: record?.scopes?.length ? record.scopes : definition.scopes,
      expiresAt: record?.expiresAt ?? null,
      redirectUri: this.redirectUri(id),
      redirectMode: definition.redirectMode,
      docsUrl: definition.docsUrl,
      setupSteps: definition.setupSteps,
      caveats: definition.caveats,
      missing: this.missing(definition),
    };
  }

  statuses(): IntegrationStatus[] {
    return (Object.keys(PROVIDERS) as ProviderId[]).map((id) => this.status(id));
  }

  isConnected(id: ProviderId): boolean {
    return this.status(id).connected;
  }

  start(id: ProviderId): { url: string; state: string } {
    const definition = PROVIDERS[id];
    const missing = this.missing(definition);
    if (missing.length > 0) {
      throw new OAuthError(
        definition.label + ' is not configured. Add ' + missing.join(', ') + ' to .env and restart.',
      );
    }
    this.cleanupPending();
    const state = randomState();
    const pkce = definition.usePkce ? createPkcePair() : null;
    const redirectUri = this.redirectUri(id);
    this.pending.set(state, {
      provider: id,
      state,
      codeVerifier: pkce?.verifier ?? null,
      redirectUri,
      createdAt: Date.now(),
    });
    const url = buildAuthorizeUrl({
      authorizeUrl: definition.authorizeUrl,
      clientId: definition.clientId(this.config),
      redirectUri,
      scopes: definition.scopes,
      state,
      codeChallenge: pkce?.challenge,
      extraParams: definition.extraAuthorizeParams,
    });
    return { url, state };
  }

  private cleanupPending(): void {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [state, flow] of this.pending) {
      if (flow.createdAt < cutoff) this.pending.delete(state);
    }
  }

  async complete(
    id: ProviderId,
    input: { code?: string; state?: string; redirectUrl?: string },
  ): Promise<IntegrationStatus> {
    const definition = PROVIDERS[id];
    let code = input.code;
    let state = input.state;
    if (input.redirectUrl) {
      const parsed = new URL(input.redirectUrl);
      const error = parsed.searchParams.get('error');
      if (error) {
        throw new OAuthError(
          'Authorization was refused: ' + error + ' ' + (parsed.searchParams.get('error_description') ?? ''),
        );
      }
      code = parsed.searchParams.get('code') ?? undefined;
      state = parsed.searchParams.get('state') ?? undefined;
    }
    if (!code) throw new OAuthError('No authorization code was provided.');
    if (!state) throw new OAuthError('The callback is missing its state parameter; start the connection again.');
    const flow = this.pending.get(state);
    if (!flow || flow.provider !== id) {
      throw new OAuthError('This authorization flow is unknown or expired. Click Connect again.');
    }
    this.pending.delete(state);

    const tokenSet = await exchangeAuthorizationCode({
      tokenUrl: definition.tokenUrl,
      clientId: definition.clientId(this.config),
      clientSecret: definition.requiresSecret ? definition.clientSecret(this.config) : undefined,
      code,
      redirectUri: flow.redirectUri,
      codeVerifier: flow.codeVerifier ?? undefined,
      http: this.http,
    });

    let account: { account: string; externalId: string | null } = { account: 'connected', externalId: null };
    if (definition.fetchAccount) {
      try {
        account = await definition.fetchAccount(tokenSet.accessToken, this.http, this.config);
      } catch {
        account = { account: 'connected (account lookup failed)', externalId: null };
      }
    }

    const expiresAt =
      tokenSet.expiresIn === null ? null : new Date(Date.now() + tokenSet.expiresIn * 1000).toISOString();
    const record: StoredToken = {
      provider: id,
      account: account.account,
      externalId: account.externalId,
      accessToken: tokenSet.accessToken,
      refreshToken: tokenSet.refreshToken,
      tokenType: tokenSet.tokenType,
      scopes: tokenSet.scopes.length > 0 ? tokenSet.scopes : definition.scopes,
      expiresAt,
      updatedAt: nowIso(),
    };
    this.persist(record);
    this.events?.emit({
      type: 'integration.connected',
      message: 'Connected ' + definition.label + ' as ' + record.account + '.',
      data: { provider: id, scopes: record.scopes, expiresAt },
    });
    return this.status(id);
  }

  private persist(record: StoredToken): void {
    this.tokens.set(record);
    this.db
      .prepare(
        `INSERT INTO oauth_accounts (provider, account, scopes, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider) DO UPDATE SET
           account = excluded.account, scopes = excluded.scopes,
           expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
      )
      .run(
        record.provider,
        record.account,
        record.scopes.join(' '),
        record.expiresAt,
        record.updatedAt,
        record.updatedAt,
      );
  }

  disconnect(id: ProviderId): void {
    this.tokens.delete(id);
    this.db.prepare('DELETE FROM oauth_accounts WHERE provider = ?').run(id);
    this.events?.emit({
      type: 'integration.disconnected',
      message: 'Disconnected ' + PROVIDERS[id].label + '. Tokens were deleted from the local store.',
    });
  }

  private async ensureFresh(record: StoredToken): Promise<StoredToken> {
    if (!record.expiresAt) return record;
    const expiresInMs = new Date(record.expiresAt).getTime() - Date.now();
    if (expiresInMs > 120_000) return record;
    if (!record.refreshToken) {
      throw new NotConnectedError(
        record.provider,
        PROVIDERS[record.provider as ProviderId].label +
          ' access expired and this provider did not issue a refresh token. Reconnect it in the dashboard.',
      );
    }
    const definition = PROVIDERS[record.provider as ProviderId];
    const refreshed = await refreshAccessToken({
      tokenUrl: definition.tokenUrl,
      clientId: definition.clientId(this.config),
      clientSecret: definition.requiresSecret ? definition.clientSecret(this.config) : undefined,
      refreshToken: record.refreshToken,
      http: this.http,
    });
    // Disconnected or reconnected while we waited: never write the old grant back.
    const current = this.tokens.get(record.provider);
    if (!current) throw new NotConnectedError(record.provider, definition.label + ' was disconnected.');
    if (current !== record) return current;
    const updated: StoredToken = {
      ...record,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? record.refreshToken,
      expiresAt:
        refreshed.expiresIn === null
          ? record.expiresAt
          : new Date(Date.now() + refreshed.expiresIn * 1000).toISOString(),
      updatedAt: nowIso(),
    };
    this.persist(updated);
    this.events?.emit({
      type: 'integration.refreshed',
      message: 'Refreshed the ' + definition.label + ' access token before it expired.',
      data: { provider: record.provider },
    });
    return updated;
  }

  async accessToken(id: ProviderId): Promise<string> {
    const record = this.tokens.get(id);
    if (!record) {
      throw new NotConnectedError(id, PROVIDERS[id].label + ' is not connected. Open the dashboard Integrations panel and connect it.');
    }
    const fresh = await this.ensureFresh(record);
    return fresh.accessToken;
  }

  async tokenRecord(id: ProviderId): Promise<StoredToken> {
    const record = this.tokens.get(id);
    if (!record) {
      throw new NotConnectedError(id, PROVIDERS[id].label + ' is not connected.');
    }
    return this.ensureFresh(record);
  }
}
