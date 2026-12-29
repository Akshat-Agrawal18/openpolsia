import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig } from '../../src/core/config.ts';
import { openDatabase } from '../../src/core/db.ts';
import { decryptJson, encryptJson, loadOrCreateMasterKey } from '../../src/integrations/crypto.ts';
import { TokenStore } from '../../src/integrations/tokenStore.ts';
import {
  base64Url,
  buildAuthorizeUrl,
  createPkcePair,
  exchangeAuthorizationCode,
  refreshAccessToken,
} from '../../src/integrations/oauth.ts';
import { GmailClient, buildMimeMessage, toBase64Url } from '../../src/integrations/gmail.ts';
import { InstagramClient, LinkedInClient, SocialError } from '../../src/integrations/social.ts';
import { BlueskyClient, FacebookPageClient, TelegramClient, resolveMetaPage } from '../../src/integrations/channels.ts';
import { IntegrationManager } from '../../src/core/integrations.ts';
import { ActionLedger } from '../../src/core/actions.ts';
import { RateGovernor } from '../../src/core/rateLimit.ts';
import { createRuntime } from '../../src/runtime.ts';
import type { ToolContext } from '../../src/tools/registry.ts';
import { plainAddress } from '../../src/tools/inboxTools.ts';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'polsia-integ-'));
}

type FakeResult = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> };

function fakeFetch(handler: (url: string, init: any) => FakeResult) {
  const calls: Array<{ url: string; init: any }> = [];
  const fn = async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push({ url, init });
    const result = handler(url, init);
    const text = result.text ?? JSON.stringify(result.body ?? {});
    return new Response(text, {
      status: result.status ?? 200,
      headers: { 'content-type': 'application/json', ...(result.headers ?? {}) },
    });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

test('crypto: round-trips values and rejects tampering', () => {
  const dir = tempDir();
  const key = loadOrCreateMasterKey(path.join(dir, 'master.key'));
  assert.equal(key.length, 32);
  const payload = encryptJson(key, { accessToken: 'secret-value', nested: { ok: true } });
  assert.ok(!payload.includes('secret-value'));
  assert.deepEqual(decryptJson(key, payload), { accessToken: 'secret-value', nested: { ok: true } });
  const tampered = payload.slice(0, -4) + 'AAAA';
  assert.throws(() => decryptJson(key, tampered));
});

test('token store: persists encrypted, isolates providers, deletes cleanly', () => {
  const dir = tempDir();
  const store = new TokenStore(path.join(dir, 'tokens.enc'), path.join(dir, 'master.key'));
  store.set({
    provider: 'google',
    account: 'me@example.com',
    externalId: '1',
    accessToken: 'access-google',
    refreshToken: 'refresh-google',
    tokenType: 'Bearer',
    scopes: ['gmail.modify'],
    expiresAt: null,
    updatedAt: new Date().toISOString(),
  });
  assert.equal(store.get('google')?.accessToken, 'access-google');
  assert.equal(store.get('x'), null);

  const raw = fs.readFileSync(path.join(dir, 'tokens.enc'), 'utf8');
  assert.ok(!raw.includes('access-google'), 'token file must not contain plaintext');
  assert.ok(!raw.includes('refresh-google'));

  // A fresh instance decrypts the same data.
  const reopened = new TokenStore(path.join(dir, 'tokens.enc'), path.join(dir, 'master.key'));
  assert.equal(reopened.get('google')?.account, 'me@example.com');
  reopened.delete('google');
  assert.equal(reopened.get('google'), null);
});

test('oauth: PKCE challenge is the base64url sha256 of the verifier', () => {
  const { verifier, challenge } = createPkcePair();
  assert.ok(verifier.length >= 43);
  const expected = base64Url(createHash('sha256').update(verifier).digest());
  assert.equal(challenge, expected);
});

test('oauth: authorize URL carries scopes, state, pkce and extra params', () => {
  const url = new URL(
    buildAuthorizeUrl({
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      clientId: 'client-1',
      redirectUri: 'http://127.0.0.1:4319/oauth/google/callback',
      scopes: ['scope-a', 'scope-b'],
      state: 'state-1',
      codeChallenge: 'challenge-1',
      extraParams: { access_type: 'offline' },
    }),
  );
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), 'client-1');
  assert.equal(url.searchParams.get('scope'), 'scope-a scope-b');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), 'challenge-1');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('state'), 'state-1');
});

test('oauth: exchanges a code and refreshes tokens against the token endpoint', async () => {
  const { fn, calls } = fakeFetch((url) =>
    url.includes('oauth2.googleapis.com')
      ? { body: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, token_type: 'Bearer', scope: 'gmail.modify' } }
      : { status: 404, body: {} },
  );
  const exchanged = await exchangeAuthorizationCode({
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId: 'client-1',
    clientSecret: 'secret-1',
    code: 'code-1',
    redirectUri: 'http://127.0.0.1:4319/oauth/google/callback',
    codeVerifier: 'verifier-1',
    http: fn,
  });
  assert.equal(exchanged.accessToken, 'at-1');
  assert.equal(exchanged.refreshToken, 'rt-1');
  const body = String(calls[0].init.body);
  assert.match(body, /grant_type=authorization_code/);
  assert.match(body, /code_verifier=verifier-1/);
  assert.match(body, /client_secret=secret-1/);

  const refreshed = await refreshAccessToken({
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId: 'client-1',
    clientSecret: 'secret-1',
    refreshToken: 'rt-1',
    http: fn,
  });
  assert.equal(refreshed.accessToken, 'at-1');
  assert.match(String(calls[1].init.body), /grant_type=refresh_token/);
});

test('gmail: builds a threaded RFC 2822 message and base64url-encodes it', () => {
  const raw = buildMimeMessage({
    to: 'customer@example.com',
    subject: 'Re: your question',
    body: 'Thanks for writing.\n\nWe ship on Friday.',
    inReplyTo: '<abc@mail.gmail.com>',
    references: '<parent@mail.gmail.com>',
  });
  assert.match(raw, /^To: customer@example\.com/m);
  assert.match(raw, /^Subject: Re: your question/m);
  assert.match(raw, /^In-Reply-To: <abc@mail\.gmail\.com>/m);
  assert.match(raw, /^References: <parent@mail\.gmail\.com> <abc@mail\.gmail\.com>/m);
  assert.match(raw, /^Content-Type: text\/plain/m);

  const encoded = toBase64Url(raw);
  assert.ok(!encoded.includes('+') && !encoded.includes('/') && !encoded.includes('='));
  assert.equal(Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'), raw);
});

test('gmail: lists, parses and replies through the API shapes', async () => {
  const bodyText = 'Hello from the customer';
  const { fn } = fakeFetch((url) => {
    if (url.includes('/messages?')) return { body: { messages: [{ id: 'm1', threadId: 't1' }] } };
    if (url.includes('/messages/m1')) {
      return {
        body: {
          id: 'm1',
          threadId: 't1',
          labelIds: ['INBOX', 'UNREAD'],
          snippet: 'Hello',
          payload: {
            mimeType: 'multipart/alternative',
            headers: [
              { name: 'From', value: 'Customer <customer@example.com>' },
              { name: 'To', value: 'company@example.com' },
              { name: 'Subject', value: 'Question' },
              { name: 'Message-ID', value: '<m1@mail.gmail.com>' },
              { name: 'References', value: '<root@mail.gmail.com>' },
              { name: 'Date', value: 'Mon, 9 Nov 2026 10:00:00 +0000' },
            ],
            parts: [{ mimeType: 'text/plain', body: { data: toBase64Url(bodyText) } }],
          },
        },
      };
    }
    if (url.includes('/messages/send')) return { body: { id: 'sent-1', threadId: 't1' } };
    if (url.includes('/modify')) return { body: {} };
    return { status: 404, body: {} };
  });

  const client = new GmailClient({ http: fn, tokenProvider: async () => 'token' });
  const list = await client.listMessages('is:unread', 5);
  assert.equal(list.length, 1);
  const message = await client.getMessage('m1');
  assert.equal(message.from, 'Customer <customer@example.com>');
  assert.equal(message.bodyText, bodyText);
  assert.equal(message.messageIdHeader, '<m1@mail.gmail.com>');

  const sent = await client.sendRaw(buildMimeMessage({ to: 'customer@example.com', subject: 'Re: Question', body: 'Thanks' }), 't1');
  assert.equal(sent.id, 'sent-1');
  await client.modifyMessage('m1', { removeLabelIds: ['INBOX'] });
});

test('social: facebook page, bluesky and telegram post through their free APIs', async () => {
  const meta = fakeFetch((url) =>
    url.includes('/feed')
      ? { body: { id: '111_222' } }
      : { body: { access_token: 'page-token', instagram_business_account: { id: 'ig-9' } } },
  );
  const page = await resolveMetaPage(meta.fn, 'v27.0', 'user-token', '111');
  assert.equal(page.pageToken, 'page-token');
  assert.equal(page.instagramId, 'ig-9');
  const fb = await new FacebookPageClient({ http: meta.fn, graphVersion: 'v27.0', pageId: '111', pageToken: page.pageToken }).post('Hello page', 'https://example.com');
  assert.equal(fb.url, 'https://www.facebook.com/111_222');
  assert.match(String(meta.calls[1].init.body), /access_token=page-token/);
  await assert.rejects(() => resolveMetaPage(meta.fn, 'v27.0', 't', null), (e: unknown) => e instanceof SocialError && e.terminal);

  const bsky = fakeFetch((url) =>
    url.endsWith('createSession')
      ? { body: { accessJwt: 'jwt', did: 'did:plc:abc' } }
      : { body: { uri: 'at://did:plc:abc/app.bsky.feed.post/3kxyz' } },
  );
  const bs = await new BlueskyClient({ http: bsky.fn, handle: 'co.bsky.social', appPassword: 'app-pass' }).post('Hello sky');
  assert.equal(bs.url, 'https://bsky.app/profile/co.bsky.social/post/3kxyz');
  const badLogin = fakeFetch(() => ({ status: 401, body: {} }));
  await assert.rejects(() => new BlueskyClient({ http: badLogin.fn, handle: 'h', appPassword: 'p' }).post('x'), (e: unknown) => e instanceof SocialError && e.terminal);

  const tg = fakeFetch(() => ({ body: { ok: true, result: { message_id: 42 } } }));
  const tr = await new TelegramClient({ http: tg.fn, botToken: 'bot', chatId: '@company' }).post('Hello channel');
  assert.equal(tr.url, 'https://t.me/company/42');
});

test('social: LinkedIn sends the member URN, version header and reads the post id', async () => {
  let captured: any = null;
  const { fn } = fakeFetch((url, init) => {
    captured = { url, init };
    return { body: {}, headers: { 'x-restli-id': 'urn:li:share:999' } };
  });
  const client = new LinkedInClient({
    http: fn,
    tokenProvider: async () => 'token',
    authorProvider: async () => 'member-42',
    version: '202610',
  });
  const result = await client.post('A post about the launch.');
  assert.equal(captured.url, 'https://api.linkedin.com/rest/posts');
  assert.equal(captured.init.headers['linkedin-version'], '202610');
  const body = JSON.parse(captured.init.body);
  assert.equal(body.author, 'urn:li:person:member-42');
  assert.equal(body.lifecycleState, 'PUBLISHED');
  assert.equal(result.id, 'urn:li:share:999');
});

test('social: Instagram refuses a non-public image URL and runs the two-step publish', async () => {
  const rejected = new InstagramClient({
    http: (async () => new Response('{}')) as unknown as typeof fetch,
    tokenProvider: async () => 'token',
    accountIdProvider: async () => '17841400000000',
    graphVersion: 'v27.0',
  });
  await assert.rejects(
    () => rejected.publish({ imageUrl: 'http://127.0.0.1/sites/x/hero.png', caption: 'hi' }),
    /public HTTPS image URL/,
  );

  const calls: string[] = [];
  const { fn } = fakeFetch((url) => {
    calls.push(url);
    if (url.endsWith('/media')) return { body: { id: 'container-1' } };
    if (url.endsWith('/media_publish')) return { body: { id: 'media-1' } };
    return { status: 404, body: {} };
  });
  const client = new InstagramClient({
    http: fn,
    tokenProvider: async () => 'token',
    accountIdProvider: async () => '17841400000000',
    graphVersion: 'v27.0',
  });
  const published = await client.publish({ imageUrl: 'https://example.com/hero.png', caption: 'Launch day' });
  assert.equal(published.id, 'media-1');
  assert.deepEqual(calls.map((url) => url.split('/').pop()), ['media', 'media_publish']);
});

test('integration manager: start -> complete stores an encrypted token; refresh keeps it usable', async () => {
  const dir = tempDir();
  const config = loadConfig(dir);
  config.integrations.google.clientId = 'client-1';
  config.integrations.google.clientSecret = 'secret-1';
  const db = openDatabase(path.join(dir, 'db.sqlite'));
  const tokens = new TokenStore(path.join(dir, 'tokens.enc'), path.join(dir, 'master.key'));
  const { fn } = fakeFetch((url) => {
    if (url.includes('oauth2.googleapis.com/token')) {
      return { body: { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: 'gmail.modify' } };
    }
    if (url.includes('userinfo')) return { body: { email: 'operator@example.com', sub: 'sub-1' } };
    return { status: 404, body: {} };
  });
  const manager = new IntegrationManager({ config, db, tokens, http: fn });

  const started = manager.start('google');
  const authorize = new URL(started.url);
  assert.equal(authorize.searchParams.get('client_id'), 'client-1');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(authorize.searchParams.get('state'));

  const status = await manager.complete('google', {
    code: 'code-1',
    state: started.state,
  });
  assert.equal(status.connected, true);
  assert.equal(status.account, 'operator@example.com');
  assert.equal(await manager.accessToken('google'), 'access-1');

  const row = db.prepare('SELECT * FROM oauth_accounts WHERE provider = ?').get('google') as { account: string };
  assert.equal(row.account, 'operator@example.com');

  // Force expiry and verify the refresh path.
  const record = tokens.get('google')!;
  tokens.set({ ...record, expiresAt: new Date(Date.now() + 10_000).toISOString() });
  const refreshed = await manager.accessToken('google');
  assert.equal(refreshed, 'access-1');
  assert.ok(new Date(tokens.get('google')!.expiresAt!).getTime() > Date.now() + 3_000_000);
  db.close();
});

test('integration manager: an unconfigured provider explains exactly what is missing', () => {
  const dir = tempDir();
  const config = loadConfig(dir);
  config.integrations.meta.appId = '';
  config.integrations.meta.appSecret = '';
  const db = openDatabase(path.join(dir, 'db2.sqlite'));
  const tokens = new TokenStore(path.join(dir, 't2.enc'), path.join(dir, 'k2.key'));
  const manager = new IntegrationManager({ config, db, tokens, http: fetch });
  const status = manager.status('meta');
  assert.equal(status.configured, false);
  assert.deepEqual(status.missing, ['META_APP_ID', 'META_APP_SECRET']);
  assert.throws(() => manager.start('meta'), /META_APP_ID/);
  db.close();
});

test('rate governor: enforces daily caps and a minimum interval', () => {
  const dir = tempDir();
  const db = openDatabase(path.join(dir, 'rate.sqlite'));
  const ledger = new ActionLedger(db);
  const governor = new RateGovernor(
    {
      allowSpend: false,
      dailyEmailSendCap: 2,
      dailySocialPostCap: 1,
      emailReplyOnlyInThreads: true,
      spendHardLimitUsd: 100,
    },
    ledger,
  );
  assert.equal(governor.checkEmailSend('co1').allowed, true);
  ledger.record({ companyId: 'co1', kind: 'email.send', dedupeKey: 'e1', status: 'sent' });
  assert.equal(governor.checkEmailSend('co1').allowed, false, 'interval blocks an immediate second send');
  ledger.record({ companyId: 'co1', kind: 'email.send', dedupeKey: 'e2', status: 'sent' });
  const capped = governor.checkEmailSend('co1');
  assert.equal(capped.allowed, false);
  assert.match(capped.reason, /Daily cap|Too soon/);

  ledger.record({ companyId: 'co1', kind: 'social.post', dedupeKey: 's1', status: 'posted' });
  const social = governor.checkSocialPost('co1', 'linkedin');
  assert.equal(social.allowed, false);
  db.close();
});

test('tools: gmail is blocked without a connection; removed X is refused and free channels post without approval', async () => {
  const dir = tempDir();
  const config = loadConfig(dir);
  config.llm.mode = 'mock';
  const runtime = createRuntime({ config });
  const company = runtime.store.create({ idea: 'an idea for integration tests', name: 'Integ Co', mission: 'm' });

  const base: ToolContext = {
    config: runtime.config,
    db: runtime.db,
    store: runtime.store,
    queue: runtime.queue,
    events: runtime.events,
    approvals: runtime.approvals,
    guard: runtime.guard,
    integrations: runtime.integrations,
    ledger: runtime.ledger,
    rate: runtime.rate,
    companyId: company.id,
    goalId: null,
    taskId: 'task_i1',
    agent: 'ops',
    runId: 'run_i1',
    approvalId: null,
    signal: new AbortController().signal,
    http: fetch,
  };

  const inbox = await runtime.registry.invoke('gmail.list', {}, base);
  assert.equal(inbox.ok, false);
  assert.match(inbox.summary, /not connected/i);

  // X is gone: the tool refuses it outright and never spends money.
  const marketer: ToolContext = { ...base, agent: 'marketer' };
  const refused = await runtime.registry.invoke('social.post', { platform: 'x', text: 'A short launch note.' }, marketer);
  assert.equal(refused.ok, false);
  assert.match(refused.summary, /platform must be one of/);

  // Telegram is configured through .env keys; it posts with no approval because it is free.
  runtime.config.integrations.telegram.botToken = 'bot';
  runtime.config.integrations.telegram.chatId = '@integ';
  const tg: ToolContext = { ...marketer, http: (async () => new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }))) as unknown as typeof fetch };
  const posted = await runtime.registry.invoke('social.post', { platform: 'telegram', text: 'A short launch note.' }, tg);
  assert.equal(posted.ok, true, posted.summary);
  assert.match(posted.summary, /Published on telegram/);
  assert.equal(runtime.approvals.list('pending').length, 0);
  assert.equal(runtime.ledger.countToday(company.id, 'social.post'), 1);
  runtime.close();
});

function toolRuntime(http: typeof fetch) {
  const config = loadConfig(tempDir());
  config.llm.mode = 'mock';
  config.integrations.telegram.botToken = 'bot';
  config.integrations.telegram.chatId = '@integ';
  const runtime = createRuntime({ config });
  const company = runtime.store.create({ idea: 'an idea for integration tests', name: 'Race Co', mission: 'm' });
  const ctx = { ...runtime, companyId: company.id, goalId: null, taskId: 't', runId: 'r', approvalId: null, signal: new AbortController().signal, http };
  return { runtime, ctx: (agent: string) => ({ ...ctx, agent }) as unknown as ToolContext };
}

test('social.post: concurrent calls publish once, and a repeat is reported before the rate limit', async () => {
  const { fn, calls } = fakeFetch(() => ({ body: { ok: true, result: { message_id: 7 } } }));
  const { runtime, ctx } = toolRuntime(fn);
  const post = (text: string) => runtime.registry.invoke('social.post', { platform: 'telegram', text }, ctx('marketer'));
  const [first, second, other] = await Promise.all([post('Launch note one'), post('Launch note one'), post('Launch note two')]);
  assert.equal(first.ok, true, first.summary);
  assert.equal(second.ok, false);
  assert.match(other.summary, /Too soon/);
  assert.equal(calls.length, 1);
  assert.match((await post('Launch note one')).summary, /already published/);
  runtime.close();
});

test('gmail.reply: concurrent replies send once, and a failed send releases its claim', async () => {
  let fail = true;
  const { fn, calls } = fakeFetch((url) => {
    if (url.includes('/send')) return fail ? { status: 500 } : { body: { id: 's1', threadId: 'th' } };
    return { body: { id: 'm1', threadId: 'th', payload: { headers: [{ name: 'From', value: 'A <a@example.com>' }] } } };
  });
  const { runtime, ctx } = toolRuntime(fn);
  runtime.tokens.set({
    provider: 'google', account: 'me', externalId: null, accessToken: 'at', refreshToken: null,
    tokenType: 'Bearer', scopes: [], expiresAt: null, updatedAt: new Date().toISOString(),
  });
  const reply = () => runtime.registry.invoke('gmail.reply', { messageId: 'm1', body: 'Thanks for writing to us.' }, ctx('ops'));
  assert.equal((await reply()).ok, false);
  fail = false;
  const results = await Promise.all([reply(), reply()]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(calls.filter((call) => call.url.includes('/send')).length, 2, 'one failed, one delivered');
  runtime.close();
});

test('gmail.reply: a crafted display name cannot redirect the reply', () => {
  assert.equal(plainAddress('"<evil@x.com>" <real@y.com>'), 'real@y.com');
  assert.equal(plainAddress('(<evil@x.com>) Bob <real@y.com>'), 'real@y.com');
  assert.equal(plainAddress('real@y.com'), 'real@y.com');
  assert.equal(plainAddress('<evil@x.com> <real@y.com>'), '');
  assert.equal(plainAddress('"<evil@x.com> <real@y.com>'), '');
  // Nested comments are legal; the address inside one is still not the sender.
  assert.equal(plainAddress('(a (b) <evil@x.com>) real@y.com'), 'real@y.com');
  // Anything left half-open is ambiguous, so no reply goes out.
  assert.equal(plainAddress('(a \\) <evil@x.com>) real@y.com'), '');
  assert.equal(plainAddress('"<evil@x.com> real@y.com'), '');
});

test('oauth: disconnecting during a token refresh does not restore the token', async () => {
  const dir = tempDir();
  const config = loadConfig(dir);
  const db = openDatabase(path.join(dir, 'db.sqlite'));
  const tokens = new TokenStore(path.join(dir, 't.enc'), path.join(dir, 'k.key'));
  let manager: IntegrationManager;
  const { fn } = fakeFetch(() => {
    manager.disconnect('google');
    return { body: { access_token: 'new', expires_in: 3600 } };
  });
  manager = new IntegrationManager({ config, db, tokens, http: fn });
  tokens.set({
    provider: 'google', account: 'me', externalId: null, accessToken: 'old', refreshToken: 'rt',
    tokenType: 'Bearer', scopes: [], expiresAt: new Date(0).toISOString(), updatedAt: new Date().toISOString(),
  });
  await assert.rejects(manager.accessToken('google'), /disconnected/);
  assert.equal(tokens.get('google'), null);
  db.close();
});
