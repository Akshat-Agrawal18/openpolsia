# Integrations research — official API facts

> **Researched:** 2026-11-09. **Method:** `web_search` for discovery, then direct `web_fetch` of official pages only (api-docs.deepseek.com, developers.google.com, docs.x.com, learn.microsoft.com, developers.facebook.com, developers.cloudflare.com, docs.netlify.com, vercel.com/docs, docs.github.com, support.google.com). Facts below are quoted/paraphrased from those pages; anything I could not confirm from a fetched page is marked **[UNVERIFIED]** or **[DOCS CONFLICT]**. A verification log is at the end.

---

## A. DeepSeek API (api.deepseek.com)

### A.1 Endpoint, auth, headers

| Item | Value |
|---|---|
| OpenAI-compatible base URL | `https://api.deepseek.com` |
| Anthropic-format base URL | `https://api.deepseek.com/anthropic` |
| Chat endpoint | `POST https://api.deepseek.com/chat/completions` |
| Beta base URL (prefix completion, strict tool mode) | `https://api.deepseek.com/beta` |
| Auth | `Authorization: Bearer <DEEPSEEK_API_KEY>` |
| Content type | `Content-Type: application/json` |

Source: [Your First API Call](https://api-docs.deepseek.com/) and [Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/). The API is stateless — you resend the whole message array each turn.

### A.2 Models, context window, max output

| | `deepseek-flash` | `deepseek-v4-pro` |
|---|---|---|
| Model version served | DeepSeek-V4.1-Flash-1017 | DeepSeek-V4-Pro-0813 |
| Context length | 1M tokens | 1M tokens |
| Max output | 384K tokens (`max_tokens` 1 – 393216) | 384K tokens |
| Thinking mode | on by default, switchable | on by default, switchable |
| JSON output / tool calls / Responses API / Anthropic API | yes | yes |
| Vision (image input) | yes | no |
| Chat prefix completion / FIM (beta) | yes / non-thinking only | yes / non-thinking only |

`max_tokens` defaults (not documented as a hard cap, but as API defaults): **8K** in non-thinking mode, **64K** in thinking mode, **128K** when `reasoning_effort: "max"`. Omitting `max_tokens` on a long answer can therefore truncate it — set it explicitly.

Model ids: only `deepseek-flash` and `deepseek-v4-pro` are listed. Legacy ids `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are still accepted but are served by DeepSeek-V4.1-Flash-1017 and billed at the Flash price.

**[UNVERIFIED / potential mismatch]** The names `deepseek-chat` and `deepseek-reasoner` do **not** appear anywhere in the current docs — they are not listed as accepted aliases. Do not hardcode them; if the lead engineer has older snippets using them, treat that as legacy and confirm against `GET /models` in the console before shipping.

Source: [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/) (the page only resolves with the trailing slash — without it the docs site serves the quick-start page).

### A.3 Request shape (trimmed)

```json
POST /chat/completions
{
  "model": "deepseek-flash",
  "messages": [
    {"role": "system", "content": "You are a helpful assistant."},
    {"role": "user", "content": "Hello"}
  ],
  "thinking": {"type": "enabled"},
  "reasoning_effort": "high",
  "max_tokens": 4096,
  "temperature": 1,
  "stream": false
}
```

- `thinking.type`: `enabled` | `disabled`. If `thinking` is omitted/null the mode follows `reasoning_effort`; if both are omitted thinking is **enabled**.
- `reasoning_effort`: `none` | `low` | `high` | `max`, default `high`. `none` disables thinking. Compat aliases: `minimal`→`low`, `medium`/`xhigh`→`high`.
- `temperature` 0–2 (default 1) — **has no effect in thinking mode**.
- `top_p` is ignored/fixed in several model+mode combos (see reference); prefer temperature.
- `stop`: up to 16 sequences.
- `user_id` (string, ≤512 UTF-8 bytes, ASCII letters/digits/_/- recommended): content-safety, KVCache and scheduling isolation. In the OpenAI SDK it must go in `extra_body`.
- `frequency_penalty` and `presence_penalty` are **deprecated and ignored** (documented as "no longer supported").

### A.4 Response shape (trimmed)

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "created": 1710000000,
  "model": "deepseek-flash",
  "system_fingerprint": "...",
  "choices": [{
    "index": 0,
    "finish_reason": "stop",
    "message": {"role": "assistant", "content": "Hi!", "reasoning_content": null}
  }],
  "usage": {
    "prompt_tokens": 9, "completion_tokens": 2, "total_tokens": 11,
    "prompt_cache_hit_tokens": 0, "prompt_cache_miss_tokens": 9,
    "prompt_tokens_details": {"cached_tokens": 0}
  }
}
```

`finish_reason` values: `stop`, `length`, `content_filter`, `tool_calls`, `insufficient_system_resource`, `aborted`. Handle `insufficient_system_resource` and `aborted` as retryable.

### A.5 Function / tool calling (exact shape)

Request:

```json
{
  "model": "deepseek-flash",
  "messages": [{"role": "user", "content": "How's the weather in Hangzhou?"}],
  "thinking": {"type": "disabled"},
  "tools": [{
    "type": "function",
    "function": {
      "name": "get_weather",
      "description": "Get weather of a location.",
      "parameters": {
        "type": "object",
        "properties": {"location": {"type": "string"}},
        "required": ["location"]
      },
      "strict": false
    }
  }],
  "tool_choice": "auto"
}
```

- `tools[].type` currently only `function`. Function name `[a-zA-Z0-9_-]{1,128}`, unique.
- `strict: true` is **Beta**: requires `base_url=https://api.deepseek.com/beta` and `strict` on every function.
- `tool_choice`: `none` | `auto` | `required` | `{"type":"function","function":{"name":"..."}}`. **`required` and named tool choices return HTTP 400 in thinking mode** — send `thinking: {"type":"disabled"}` first.

Response:

```json
{
  "choices": [{
    "finish_reason": "tool_calls",
    "message": {
      "role": "assistant",
      "content": null,
      "reasoning_content": null,
      "tool_calls": [{
        "id": "call_0",
        "type": "function",
        "function": {"name": "get_weather", "arguments": "{\"location\":\"Hangzhou\"}"}
      }]
    }
  }]
}
```

Append-and-resend loop: push the assistant message, then push `{"role":"tool","tool_call_id":"call_0","content":"24 C"}`. `arguments` is a **string**; parse it yourself (docs warn it may not be valid JSON and may hallucinate parameters). Tool/role messages accept text or content-part arrays (vision). Mid-conversation tool-call injection is only supported via the Anthropic-API/Responses-API formats, not Chat Completions.

### A.6 JSON output mode

```json
{"model":"deepseek-flash","messages":[...],"response_format":{"type":"json_object"},"max_tokens":2000}
```

Requirements from the docs: set `response_format.type = "json_object"`; **include the word "json" and a format example in the system/user prompt**; set `max_tokens` high enough to avoid truncation. If output is not parseable as JSON the API **replaces non-JSON content with spaces (U+0020)** — you can get content that is only spaces even with `finish_reason: "stop"`. Handle blank content with a retry. Truncation with `finish_reason: "length"` also yields partial JSON.

### A.7 Streaming

`stream: true` → SSE, data-only events, terminated by `data: [DONE]`. `stream_options.include_usage: true` adds `usage` (null on intermediate chunks); a 400 is returned if `stream_options` is sent without `stream: true`. The server may send keep-alive comments `: keep-alive` (or blank lines for non-streaming) — parse defensively. If inference has not started after 10 minutes the server closes the connection.

### A.8 Error codes

| Code | Meaning |
|---|---|
| 400 | Invalid request format (also: `stream_options` without `stream`, required/named tool_choice in thinking mode, file_id+file_data both/neither) |
| 401 | Authentication fails (bad API key) |
| 402 | Insufficient balance — top up |
| 422 | Invalid parameters |
| 429 | Rate limit reached / concurrency or QPS exceeded |
| 500 | Server error (retry) |
| 503 | Server overloaded (retry) |

Source: [Error Codes](https://api-docs.deepseek.com/quick_start/error_codes).

### A.9 Rate limits

There is **no documented requests-per-minute quota**; limits are **concurrency per account**: `deepseek-flash` **2500**, `deepseek-v4-pro` **500** concurrent requests. Over the limit → **HTTP 429**. Concurrency is account-level regardless of API key. Capacity expansion can be requested at no extra cost. Per-`user_id` concurrency also applies (2500 flash / 500 pro per user_id) for accounts with increased quotas. 429 handling should back off, not spin.

Source: [Rate Limit & Isolation](https://api-docs.deepseek.com/quick_start/rate_limit).

### A.10 Pricing (USD per 1M tokens) — verified current table

| Model | Input cache HIT (off-peak / peak) | Input cache MISS (off-peak / peak) | Output (off-peak / peak) |
|---|---|---|---|
| `deepseek-flash` | $0.003 / $0.006 | $0.15 / $0.30 | $0.60 / $1.20 |
| `deepseek-v4-pro` | $0.022 / $0.044 | $0.66 / $1.32 | $1.98 / $3.96 |

Peak hours = **01:00–04:00 and 06:00–10:00 UTC, Monday–Friday**, excluding Chinese public holidays. Everything else is off-peak and **exactly half price** (weekends and Chinese public holidays are off-peak in full). Search/Fetch add-on APIs: **$0.75 per 1,000 successful requests** each. Fees are deducted from topped-up balance (granted balance used first).

**Free tier: none documented.** There is a prepaid balance and a "granted balance" concept; running out returns **402**. Treat DeepSeek as pay-as-you-go from the first request.

---

## B. Gmail API

### B.1 OAuth 2.0 for an installed app with loopback redirect

| Item | Value |
|---|---|
| Authorize URL | `https://accounts.google.com/o/oauth2/v2/auth` |
| Token URL | `https://oauth2.googleapis.com/token` |
| Client type | **Desktop app** in Google Cloud Console (public client, no secret required, secret may still be issued) |
| Redirect | `http://127.0.0.1:<port>` (loopback IP; listener on a random free port). `http://[::1]:<port>` also supported |
| PKCE | Supported and recommended. `code_challenge_method` = `S256` (or `plain`, which is the default if omitted — use S256) |
| DPoP | Optional in current docs; not needed for a local app |

**Authorize request params** (all required unless marked):

```
GET https://accounts.google.com/o/oauth2/v2/auth
  ?client_id=<client_id>
  &redirect_uri=http%3A//127.0.0.1%3A<port>
  &response_type=code
  &scope=<space-delimited, URL-encoded scopes>
  &code_challenge=<BASE64URL(SHA256(ASCII(code_verifier)))>
  &code_challenge_method=S256
  &state=<random, verified on return>
  [&login_hint=<email>]
```

`code_verifier`: 43–128 chars from `[A-Za-z0-9-._~]`, fresh per authorization.

**Token exchange** — `POST https://oauth2.googleapis.com/token`, `Content-Type: application/x-www-form-urlencoded`:

```
client_id=<client_id>
client_secret=<secret>        # optional for Desktop app clients per docs
code=<authorization code>
code_verifier=<verifier>
grant_type=authorization_code
redirect_uri=http://127.0.0.1:<port>
```

Response contains `access_token`, `expires_in`, `refresh_token` (first consent), `scope`, `token_type: "Bearer"`.

**Refresh** — same URL: `client_id`, `refresh_token`, `grant_type=refresh_token`. If you request `access_type=offline` you get the refresh token on first consent (Google returns it on first authorization regardless; force with `access_type=offline` + `prompt=consent` when re-consenting).

Sources: [OAuth 2.0 for Desktop Apps](https://developers.google.com/identity/protocols/oauth2/native-app).

### B.2 Scopes — minimum set for read / triage / reply / send

| Scope | Class | What it allows |
|---|---|---|
| `https://www.googleapis.com/auth/gmail.modify` | **Restricted** | Read, compose, send; modify labels (trash/archive/read). Does **not** allow permanent delete. **This one scope covers read + triage + reply + send.** |
| `https://www.googleapis.com/auth/gmail.send` | Sensitive | Send only. Cannot list/read, cannot label. |
| `https://www.googleapis.com/auth/gmail.readonly` | **Restricted** | Read only; cannot modify labels, cannot send. |
| `https://www.googleapis.com/auth/gmail.labels` | Non-sensitive | Labels only. |
| `https://www.googleapis.com/auth/gmail.compose` | Restricted | Drafts + send. |
| `https://mail.google.com/` | Restricted | Full access incl. permanent delete. Avoid. |

**Recommendation:** request **`gmail.modify` only**. Adding `gmail.send` or `gmail.readonly` on top buys nothing (supersets/subset) and widens the consent screen. Triage (archive/read/mark) is done with `messages.modify`, which costs only 5 quota units — far cheaper than `messages.get`.

Source: [Choose Gmail API scopes](https://developers.google.com/workspace/gmail/api/auth/scopes).

### B.3 Verification, Testing mode, 7-day refresh tokens — the real constraint

Official behavior table ([OAuth app state overview](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview)):

| Publishing status | User type | Test users | Verification | Notes |
|---|---|---|---|---|
| N/A | **Internal** | No | N/A | Only Workspace-org users; verification not required |
| **Testing** | External | Yes, **hard cap 100** | N/A | Only allowlisted users; **7-day refresh-token expiration limit** applies |
| Published | External | No | **Unverified** | Any user, but "Danger" warning UI and **100-user cap** |
| Published | External | No | **Verified** | Required for public apps using sensitive/restricted scopes |

So, for a single local user:

1. **Stay in Testing** with your own address as the test user → zero verification, but **the refresh token expires after 7 days** → the user must re-consent weekly. That is the documented limit, not a bug.
2. **Internal user type** (only if the account is a Google Workspace org you administer) → no 7-day expiry and no verification. This is the only clean "single local user, non-expiring" path Google documents.
3. **Publish the app** with a restricted scope (`gmail.modify`) without verification → 100-user cap + unverified warning screen; refresh tokens stop expiring weekly, but you are "strongly discouraged"-tier.
4. **Full verification** → brand verification (2–3 business days) + restricted-scope review; **annual third-party security assessment (CASA)** if the app "has the ability to access user data from or through a server". Exceptions listed: **personal use**, development/testing/staging, service-owned data, internal org use, domain-wide installation — see [Restricted scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification).

**[UNCERTAIN]** Google documents "personal use" as an exception category but the fetched page does not spell out a procedure for claiming it. The practical, documented fact is: Testing = 7-day tokens; Internal = no 7-day tokens; Verified production = verification/CASA. Do not promise the lead engineer a verified-but-free path; design the app to survive a weekly re-consent, and add a "reconnect Gmail" flow.

### B.4 Endpoints (exact)

| Operation | Method / URL | Quota units |
|---|---|---|
| List message ids | `GET https://gmail.googleapis.com/gmail/v1/users/{userId}/messages` | 5 |
| Get message | `GET https://gmail.googleapis.com/gmail/v1/users/{userId}/messages/{id}` | 20 (60 for `format=full|raw|html`) |
| Modify labels | `POST https://gmail.googleapis.com/gmail/v1/users/{userId}/messages/{id}/modify` | 5 |
| Send | `POST https://gmail.googleapis.com/gmail/v1/users/{userId}/messages/send` | 100 |
| Send draft | `POST .../drafts/send` | 100 |
| Create draft | `POST .../drafts` | 10 |
| List labels | `GET .../users/{userId}/labels` | 1 |
| Incremental history | `GET .../users/{userId}/history` | 2 |
| Push watch | `POST .../users/{userId}/watch` | 100 |
| Profile | `GET .../users/{userId}/profile` | 1 |

`{userId}` = `me` or the email address. Header on every call: `Authorization: Bearer <access_token>`; JSON bodies use `Content-Type: application/json`.

**List** query params: `maxResults` (default 100, **max 500**), `pageToken`, `q` (Gmail search syntax, e.g. `is:unread newer_than:2d -category:promotions`), `labelIds[]` (AND semantics), `includeSpamTrash`. Response:

```json
{"messages":[{"id":"18c...","threadId":"18c..."}],"nextPageToken":"...","resultSizeEstimate":42}
```

Only `id`/`threadId` come back — a `get` per message is required for headers. For triage, use `format=metadata` with `metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Message-ID` (20 units, not 60).

**Get** response (trimmed): `id, threadId, labelIds[], snippet, internalDate, payload{headers[{name,value}], body{data}, parts[]}, sizeEstimate, historyId`.

**Modify** body:

```json
{"addLabelIds":["STARED"],"removeLabelIds":["UNREAD","INBOX"]}
```

(caps: 100 label ids added, 100 removed per call; classification labels are a separate enterprise feature — ignore). System labels: `INBOX`, `UNREAD`, `STARRED`, `IMPORTANT`, `SENT`, `TRASH`, `SPAM`.

**Send** body (Message resource):

```json
{"raw":"RnJvbTogbWVAZXhhbXBsZS5jb20N...","threadId":"optional-for-replies"}
```

### B.5 RFC 2822 + base64url `raw` requirement

Verified: "Gmail messages are sent as base64URL encoded strings within the `raw` field… The Gmail API requires MIME email messages compliant with **RFC 2822** and encoded as **base64URL** strings." Build the MIME text, then base64url-encode (URL-safe alphabet, padding optional; Node: `Buffer.from(mime).toString("base64url")`).

Minimum valid message:

```
To: someone@example.com
From: me@example.com
Subject: Re: your question
Message-ID: <abc123@mail.example.com>
In-Reply-To: <original@mail.gmail.com>
References: <original@mail.gmail.com>
MIME-Version: 1.0
Content-Type: text/plain; charset="UTF-8"
Content-Transfer-Encoding: 7bit

Body text here.
```

- `From` must be the authenticated account or a verified `sendAs` alias, otherwise Gmail rewrites/rejects it.
- Threading requires `In-Reply-To`/`References` pointing at the original `Message-ID` **and** the reply must carry the thread's `threadId` (or the same subject) to stay in-thread.
- `messages.send` requires one of: `mail.google.com`, `gmail.modify`, `gmail.compose`, `gmail.send`.

Sources: [Create and send email messages](https://developers.google.com/workspace/gmail/api/guides/sending), [users.messages.send](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send).

### B.6 Quotas and limits (current numbers)

| Limit | Value |
|---|---|
| Per minute per project | **1,200,000 quota units** |
| Per minute per user per project | **6,000 quota units** |
| Per day per project (billing threshold) | **80,000,000 quota units** |
| Recipients per message | **500** (To+Cc+Bcc) |

Note the unit: the per-user limit is **per minute** in the current docs (6,000/min ≈ 100 units/s). The 80M/day figure is a *billing threshold*: usage under it is not billed; "Google will share full billing details later in 2026 with at least 90 days' notice" — i.e. a paid-overage regime is coming, so keep usage low and log units.

**[UNVERIFIED]** There is no API-level *daily sending* cap (e.g. 2,000 messages/day) on the Gmail API quota page. Gmail account sending limits exist as product limits but are not documented on that page; do not encode a specific daily number as an API fact.

Source: [Usage limits](https://developers.google.com/workspace/gmail/api/reference/quota).

### B.7 Recommended polling strategy (no public server available)

`users.watch` requires a Cloud Pub/Sub topic with a push subscription to a **public HTTPS endpoint** — impossible for a purely local app without a tunnel, so poll:

1. First run: `messages.list` with `q="is:unread"` → collect ids; store `profile.historyId` from `users.getProfile`.
2. Every N minutes (60 s is plenty): `history.list(startHistoryId=<stored>, historyTypes=messageAdded)` (2 units) → new message ids; or a cheap `messages.list(q="is:unread newer_than:1d")` (5 units) and diff against local ids.
3. Fetch `format=metadata` (20 units) only for ids you have not seen.
4. Budget: 5 + 20×new + occasional modify/send stays far below 6,000 units/min (≈300 full-message fetches/min). Add jittered exponential backoff on 403 `rateLimitExceeded`/`userRateLimitExceeded` and 429; on `dailyLimitExceeded` stop until next UTC day. The docs prescribe exponential backoff with randomized 0–1 s jitter and max backoff ~32–64 s.
5. Persist `historyId` after each successful pass; history ids expire (~a week) — on `404` fall back to a full `messages.list` re-sync.

---

## C. X API v2

### C.1 OAuth 2.0 Authorization Code with PKCE (user context)

| Item | Value |
|---|---|
| Authorize | `GET https://x.com/i/oauth2/authorize` (docs use `x.com`; older links use `twitter.com`) |
| Token / refresh | `POST https://api.x.com/2/oauth2/token` |
| Revoke | `POST https://api.x.com/2/oauth2/revoke` |
| Client types | "Native App" and "Single page App" = **public** clients (client_id in body, no secret); "Web App"/"Automated App or bot" = **confidential** (HTTP Basic with client_id:client_secret) |
| Access token lifetime | **2 hours** |
| Refresh token | only issued if `offline.access` was requested |
| Authorization code lifetime | **30 seconds** — exchange immediately or restart |

Authorize parameters:

```
https://x.com/i/oauth2/authorize?response_type=code
  &client_id=<client_id>
  &redirect_uri=<exact registered URI>
  &scope=tweet.read%20tweet.write%20users.read%20offline.access%20media.write
  &state=<random>
  &code_challenge=<S256 challenge>
  &code_challenge_method=S256
```

The doc's sample URLs show `code_challenge_method=plain`; use **S256** (public clients) — `plain` is only for local testing. Redirect URIs are **exact-match** validated, so a local callback must be registered exactly (e.g. `http://127.0.0.1:8787/callback`) — **[UNVERIFIED]** whether the console accepts an `http://127.0.0.1` redirect for a Native App; verify in the app's User authentication settings before designing the flow.

Token exchange (form-urlencoded): `code`, `grant_type=authorization_code`, `client_id`, `redirect_uri`, `code_verifier`. Refresh: `refresh_token`, `grant_type=refresh_token`, `client_id`.

Sources: [OAuth 2.0 Authorization Code Flow with PKCE (steps)](https://docs.x.com/fundamentals/authentication/oauth-2-0/user-access-token), [scopes/clients](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code).

### C.2 Scopes

`tweet.read`, `tweet.write`, `tweet.moderate.write`, `users.read`, `users.email`, `follows.read`, `follows.write`, `offline.access`, `space.read`, `mute.read`, `mute.write`, `like.read`, `like.write`, `list.read`, `list.write`, `block.read`, `block.write`, `bookmark.read`, `bookmark.write`, `dm.read`, `dm.write`, **`media.write`**, `broadcast.read`, `broadcast.write`.

For posting + image upload: `tweet.read tweet.write users.read media.write offline.access`.

### C.3 Create a post

```
POST https://api.x.com/2/tweets
Authorization: Bearer <user access token>
Content-Type: application/json
```

```json
{"text": "hello world", "made_with_ai": true}
```

Reply:

```json
{"text": "replying", "reply": {"in_reply_to_tweet_id": "1234567890123456789"}}
```

Quote:

```json
{"text": "quoting", "quote_tweet_id": "1234567890123456789"}
```

**Quote-posting requires an Enterprise plan — the reference states it is "not available on self-serve (pay-per-use) tiers."** Reply is self-serve.

Other body fields: `media{media_ids[], tagged_users[]}`, `poll`, `reply_settings` (`following|mentionedUsers|subscribers|verified`), `for_super_followers_only`, `nullcast`, `community_id`, `card_uri`, `direct_message_deep_link`, `geo`, `paid_partnership`, `edit_options`. `text` is required unless `media` is provided.

Response: `{"data":{"id":"...","text":"..."}}`; errors use RFC-7807-ish `{"errors":[{"detail","type","title","status"}]}`.

Source: [Create or Edit Post](https://docs.x.com/x-api/posts/create-post).

### C.4 Media upload — v1.1 `media/upload` is NOT required anymore

API v2 has a Media upload family (verified in the rate-limit tables and media intro):

| Endpoint | Use | App limit | User limit |
|---|---|---|---|
| `POST /2/media/upload` | simple upload: images & small files | 50,000 / 24 h | 500 / 15 min |
| `POST /2/media/upload/initialize` → `POST /2/media/upload/{id}/append` → `POST /2/media/upload/{id}/finalize` | chunked upload for video | 180,000 / 24 h each | 1,875 / 15 min each |
| `POST /2/media/metadata` | alt text etc. | 50,000 / 24 h | 500 / 15 min |

- Image limits: **5 MB**, JPG/PNG/GIF/WEBP; GIF 15 MB.
- A post may attach **up to 4 photos, or 1 GIF, or 1 video**.
- Video caps depend on the *posting user's* Premium status, not the API plan: 20 min / 8 GB default, 125 min / 16 GB with Premium.
- Chunked upload is recommended for images too, but simple upload is for images only.
- Upload success does not guarantee attachment: attaching an over-long video returns **403** at `POST /2/tweets`.

Sources: [Media upload endpoints](https://docs.x.com/x-api/media/introduction), [Upload Media](https://docs.x.com/x-api/media/upload-media).

### C.5 Rate limits (per endpoint)

Headers on every response: `x-rate-limit-limit`, `x-rate-limit-remaining`, `x-rate-limit-reset` (unix). 429 body: `{"errors":[{"code":88,"message":"Rate limit exceeded"}]}`. Windows are usually 15 minutes or 24 hours.

| Endpoint | Per app | Per user |
|---|---|---|
| `POST /2/tweets` | **10,000 / 24 h** | **100 / 15 min** |
| `DELETE /2/tweets/:id` | — | 50 / 15 min |
| `GET /2/tweets` | 3,500 / 15 min | 5,000 / 15 min |
| `GET /2/users/me` | — | 75 / 15 min |
| `POST /2/media/upload` | 50,000 / 24 h | 500 / 15 min |
| `GET /2/tweets/search/recent` | 450 / 15 min | 300 / 15 min |
| `POST /2/dm_conversations/.../messages` | 1,440 / 24 h | 15 / 15 min, 1,440 / 24 h |

Source: [X API Rate Limits](https://docs.x.com/x-api/fundamentals/rate-limits).

### C.6 Tiers / monthly post caps — the model changed

**[DOCS CONFLICT with the briefing]** The current official pricing page describes **pay-per-usage credits only**: "No subscriptions… No contracts, subscriptions, or minimum spend." There is no Free/Basic/Pro tier table and **no monthly post quota** in the current docs — the classic "Free tier 500 posts/month, Basic 3,000, Pro 300,000" numbers are not present on any page I fetched. Do not code against them.

Verified current prices:

| Action | Price |
|---|---|
| Post: Create | **$0.015 per request** |
| Post: Create **with URL** | **$0.200 per request** (13× — avoid URLs or expect this cost) |
| Post: Create (summoned) | $0.010 |
| DM / User interaction create | $0.015 |
| Delete / interaction delete | $0.010 |
| Post read | $0.005 per resource |
| Owned reads (own posts/mentions/bookmarks/followers) | $0.001 per resource |
| Read cap | **3 million post reads per monthly billing cycle** (then Enterprise) |

Free credits: "$20 in free X API credits when you save your first eligible payment card and complete your first credit purchase", plus auto-recharge match up to $50. Deduplication of reads within a 24 h UTC window. Spending limits per billing cycle; auto-recharge at most once per 5 minutes. Note the **URL surcharge** and that a 3M-read cap exists but no post cap.

Source: [X API pay-per-usage pricing and credits](https://docs.x.com/x-api/getting-started/pricing).

**What a new developer app can do without paid access:** register an app, get Client ID/Secret, complete OAuth, call endpoints — but every call consumes credits and a zero/negative balance **blocks requests**. There is no documented monthly free allowance beyond the one-off $20 promo. Practically: no posting without a payment method.

### C.7 Duplicate content rules

**[UNCERTAIN]** The `POST /2/tweets` reference does not document a duplicate-content error code or a numeric repetition rule. X's enforceable rules live in the platform policy/automation pages; `help.x.com` returned **HTTP 403 to automated fetches** (Cloudflare "Just a moment…"), so I could not quote the policy text. Before shipping scheduled posting, a human should read [X automation rules](https://help.x.com/en/rules-and-policies/twitter-automation) and [platform manipulation/spam policy](https://help.x.com/en/rules-and-policies/platform-manipulation). Engineering-safe assumption: dedupe identical/near-identical text locally, cap posts per hour, and treat any 403 with a "duplicate" detail as terminal (do not retry).

---

## D. LinkedIn

### D.1 3-legged OAuth

| Item | Value |
|---|---|
| Authorize | `GET https://www.linkedin.com/oauth/v2/authorization` |
| Token | `POST https://www.linkedin.com/oauth/v2/accessToken` |
| Params (authorize) | `response_type=code` (required), `client_id` (req), `redirect_uri` (req, must match), `state` (recommended), `scope` (req, URL-encoded space-delimited), optional `enable_extended_login=true` |
| Token body | `grant_type=authorization_code`, `code`, `client_id`, **`client_secret` (required)**, `redirect_uri` |
| PKCE | **Not documented.** No PKCE page exists on learn.microsoft.com (the `/shared/authentication/pkce` path 404s) and `code_challenge` is absent from the parameter list → treat as a confidential-client flow that needs the client secret |
| Auth code lifetime | **30 minutes** |
| Access token lifetime | **60 days** |
| Refresh token | **only for approved Marketing Developer Platform partners**; 365-day TTL, new access token gets a fresh 60 days |
| Redirect URL rule | Must be an **absolute HTTPS URL**, no query parameters, no `#`. Loopback `http://127.0.0.1` is **not** described as allowed → a purely local app likely cannot use a loopback redirect |

**Local-app workaround (documented constraints only):** register an HTTPS redirect you control (or any placeholder HTTPS page), let the user complete consent in the browser, and copy `?code=` from the address bar into the app. The code is valid 30 minutes. That avoids needing a local TLS listener, at the cost of one paste. **[UNVERIFIED]** whether `https://localhost` callbacks are accepted — test before designing around it.

Without MDP approval there is **no refresh token**, so the user re-consents every 60 days. Design a "reconnect LinkedIn" button.

Sources: [3-Legged OAuth Flow](https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow), [Refresh Tokens](https://learn.microsoft.com/en-us/linkedin/shared/authentication/programmatic-refresh-tokens).

### D.2 Products and scopes for member posting

From [Getting Access to LinkedIn APIs](https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access):

| Product | Permission | Description | Approval |
|---|---|---|---|
| **Share on LinkedIn** | `w_member_social` | Post, comment, like on behalf of the authenticated member | **Open permission — self-service, no review** |
| **Sign in with LinkedIn using OpenID Connect** | `openid`, `profile`, `email` | name, headline, photo, email | **Open permission — self-service** |
| Community Management API | `w_organization_social`, `r_organization_social` | Post as a company page | Requires approval (MDP) |

**Key correction to the briefing:** member posting does **not** need app review. `w_member_social` is an open, self-service product you toggle in the Developer Portal's Products tab. App review is only needed for organization (company page) posting via the Community Management API, or for restricted `r_member_social` reads. Note "Share on LinkedIn" and "Sign in with LinkedIn using OpenID Connect" are **two separate products**; you need both for `w_member_social` + `openid profile`.

### D.3 Posts API

```
POST https://api.linkedin.com/rest/posts
Authorization: Bearer <access token>
X-Restli-Protocol-Version: 2.0.0
LinkedIn-Version: 202610
Content-Type: application/json
```

- **`LinkedIn-Version` is required**, format `YYYYMM` (docs spell the header `Linkedin-Version`; HTTP header names are case-insensitive). **Latest = 202610 (October 2026).** Version 202511 **sunsets 2026-11-16** — one week from this research date; do not pin 202511.
- `X-Restli-Protocol-Version: 2.0.0` is also required on every call.

Body (verified sample plus schema):

```json
{
  "author": "urn:li:person:{memberId}",
  "commentary": "Sample text Post",
  "visibility": "PUBLIC",
  "distribution": {
    "feedDistribution": "MAIN_FEED",
    "targetEntities": [],
    "thirdPartyDistributionChannels": []
  },
  "lifecycleState": "PUBLISHED",
  "isReshareDisabledByAuthor": false
}
```

- `author`: `urn:li:person:{id}` for members or `urn:li:organization:{id}` for pages. Member id comes from `GET https://api.linkedin.com/v2/userinfo` → `sub`.
- `visibility`: `PUBLIC` | `CONNECTIONS` | `LOGGED_IN`.
- `distribution.feedDistribution`: typically `MAIN_FEED`; empty object for non-feed posts.
- `lifecycleState`: `PUBLISHED` (or `DRAFT`).
- With media: add `"content": {"media": {"id": "urn:li:image:{urn}", "altText": "..."}}`.
- Response header `x-restli-id` carries the post URN.

Source: [Posts API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api).

### D.4 Images — yes, a separate Images API is required

Verified: **"The Images API replaces the Assets API."** Flow:

1. `POST https://api.linkedin.com/rest/images?action=initializeUpload` with `{"initializeUploadRequest":{"owner":"urn:li:person:{id}"}}` → `{"value":{"uploadUrl":"https://www.linkedin.com/dms-uploads/...","image":"urn:li:image:..."}}`
2. `PUT <uploadUrl>` with the raw binary bytes (no auth header on the pre-signed URL per LinkedIn's sample style; if it fails, retry with `Authorization: Bearer`).
3. Create the post with `content.media.id = "urn:li:image:..."`.
4. Optionally poll `GET https://api.linkedin.com/rest/images/{urn}` until `status: AVAILABLE`.

Limits: JPG/PNG/GIF, < 36,152,320 pixels, GIF ≤ 250 frames. Permissions: `w_member_social` is sufficient to **upload**, but it is write-only — reading the image back (`GET /rest/images/{urn}`) needs broader scopes and returns 403 with only `w_member_social`.

Source: [Images API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api).

### D.5 Rate limits

Official statement: **"Standard rate limits are not published in documentation."** Limits are **daily**, reset at **00:00 UTC**, enforced per-application **and** per-member (member per app). Exceeding → **429**. Limits for endpoints your app has called are visible in the Developer Portal → app → **Analytics** tab (after ≥1 call that day). Email alerts fire at 75% of an application-level quota, with a 1–2 hour delay; member-level breaches do not alert.

Source: [API Rate Limiting](https://learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/rate-limits).

---

## E. Instagram (Meta Graph API)

### E.1 Requirement chain — current state (corrected)

**[CORRECTION to the briefing]** A Facebook Page is **no longer required** for all setups. Meta currently documents three configurations ([Instagram Platform overview](https://developers.facebook.com/documentation/instagram-platform/overview)):

| | Unified Login (recommended for new) | Instagram API with Instagram Login | Instagram API with Facebook Login |
|---|---|---|---|
| Login | Instagram **or** Facebook | Instagram | Facebook |
| Host | `graph.facebook.com` | `graph.instagram.com` | `graph.facebook.com` |
| **Facebook Page** | **Not required** | **Not required** | **Required** |
| Business portfolio | Required | Not required by login flow | Depends |
| Permissions | `instagram_*` family | `instagram_business_*` family | `instagram_*` + Page perms |
| Access token | Business Integration System User token | Instagram User token | Facebook User/Page token |

Still required in every case: an **Instagram professional account (Business or Creator)** and a **Meta app** with the Instagram product. "Personal" IG accounts cannot publish via API.

### E.2 Scopes

| Setup | Permissions |
|---|---|
| Facebook Login variant | `instagram_basic`, `instagram_content_publish`, `pages_read_engagement` (+ `pages_show_list` for page selection; + `ads_management`/`ads_read` if the page role came via Business Manager) |
| Instagram Login variant | `instagram_business_basic`, `instagram_business_content_publish` |
| Unified Login | `instagram_*` family + Facebook Login for Business permissions |

Sources: [Content Publishing](https://developers.facebook.com/documentation/instagram-platform/content-publishing) (permissions table), [content_publishing_limit reference](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit).

### E.3 Publishing flow (exact endpoints)

Host in docs examples: `graph.instagram.com/v27.0` (Instagram Login) or `graph.facebook.com/<version>`; **API version is pinned by you** — use the current version from the app dashboard, not the literal "v27.0" if it has moved.

1. **Create container**

```
POST https://graph.facebook.com/<VERSION>/<IG_USER_ID>/media
Authorization: Bearer <ACCESS_TOKEN>
Content-Type: application/json

{"image_url":"https://www.example.com/images/pic.jpg","caption":"hello","alt_text":"optional"}
```

→ `{"id":"<IG_CONTAINER_ID>"}`

For video/reels add `media_type` (`VIDEO` | `REELS` | `STORIES`) and `video_url`. For carousel children add `is_carousel_item=true`.

2. **(optional) check status** `GET /<IG_CONTAINER_ID>?fields=status_code` — wait for `FINISHED` (videos are async).

3. **Publish**

```
POST https://graph.facebook.com/<VERSION>/<IG_USER_ID>/media_publish
{"creation_id":"<IG_CONTAINER_ID>"}
```

→ `{"id":"<IG_MEDIA_ID>"}`

4. **Check usage** `GET /<IG_USER_ID>/content_publishing_limit?fields=quota_usage,config&since=<unix>&access_token=...`

**Carousel:** create N child containers with `is_carousel_item=true`, then a carousel container with `media_type=CAROUSEL`, `children="<id1>,<id2>,..."` (up to **20**), then `media_publish` with the carousel container id. Carousel images crop to the first image's aspect (default 1:1).

**Reels:** container with `media_type=REELS` + `video_url` (public URL) **or** a resumable upload session; after publishing, `media_type` reads back as `VIDEO` — use `media_product_type` to identify a reel.

**Stories:** `media_type=STORIES`.

Other verified parameters: `is_ai_generated=true` (self-disclosure; set only on the carousel container, not children — children error), `trial_params{graduation_strategy}` for trial reels, `branded_content_sponsor_ids`/`is_paid_partnership` (Facebook Login only, max 2 sponsors).

### E.4 Limits — and a real docs conflict

- Main text: **"Instagram accounts are limited to 100 API-published posts within a 24-hour moving period. Carousels count as a single post."** Enforced at `media_publish`; check via `content_publishing_limit`.
- **Same page, carousel section: "Accounts are limited to 50 published posts within a 24-hour period."**
- The older widely-quoted figure is **25 posts / 24 h**.

**[DOCS CONFLICT — must be resolved at runtime]** The same official page gives 100 and 50. Do **not** hardcode 25 or 100. Read `GET /<IG_USER_ID>/content_publishing_limit` before publishing and enforce whatever `config.quota_total` returns (the endpoint reports `quota_usage` and `config`), backing off when usage approaches the reported total.

Other hard limits: **JPEG only** for images (no PNG/WebP; MPO/JPS unsupported), no filters, no shopping tags.

### E.5 App Review / access levels

The publishing guide's requirements table lists **Advanced Access** and **Standard Access** for every setup. Practical meaning: with Standard Access (you have a role on the app), you can publish to accounts you admin/test; serving arbitrary third-party Instagram accounts requires **Advanced Access via App Review** (plus Business Verification where Meta requires it). **[UNVERIFIED]** the exact App Review/Business Verification wording was not fetchable as plain text in this session; confirm at [Permissions reference](https://developers.facebook.com/docs/permissions/reference) and the app dashboard's "App Review" tab. For a single-user local app publishing to the developer's own professional account, Standard Access is the intended path.

Also required per docs: **Page Publishing Authorization (PPA)** must be completed if the connected Page requires it (you cannot detect this programmatically — advise the user up front); webhooks server assumed by the guide (not needed for pure publishing).

### E.6 What is impossible for a purely local app

- **Image posts: impossible without a public image host.** "We cURL your image using the passed in URL so it must be on a public server." There is **no binary image upload** endpoint for the `/media` container — `image_url` must be fetchable by Meta at publish time. A local file:// or LAN URL will fail.
- **Video/reels: possible locally** via the resumable upload protocol: create the container with `upload_type=resumable` then `POST https://rupload.facebook.com/ig-api-upload/<VERSION>/<IG_MEDIA_CONTAINER_ID>` with `Authorization: OAuth <token>`, `offset: 0`, `file_size: <bytes>`, `--data-binary @local.mp4` (docs also allow `file_url` for a public video). Only for apps that implemented Facebook Login for Business per the endpoint notes.
- **Access tokens**: Instagram Login tokens are long-lived but still need periodic refresh; Unified Login requires a Business Integration System User token via a Business portfolio. A desktop app must store tokens locally and handle re-auth.

Practical workaround for images: publish the image to a free static host first (section F) or a temporary tunnel, use that URL, then delete. That is a dependency, not a native capability.

---

## F. Free static hosting, programmatic deploys

### F.1 GitHub Pages — git push to a branch

- **Publish method (no API needed):** enable Pages for the repo with source = branch (e.g. `main`, folder `/` or `/docs`), then `git push`. Pages builds on push to that branch. One **user/org site** per account; project sites otherwise.
- **API alternative:** `POST /repos/{owner}/{repo}/pages` (create/configure site: `source.branch`, `source.path`), `PUT /repos/{owner}/{repo}/pages` (update, incl. `cname`, `https_enforced`), `POST /repos/{owner}/{repo}/pages/builds` (trigger a build from latest default-branch revision — "same effect as pushing a commit… without an additional commit"), `GET /repos/{owner}/{repo}/pages` (status, `html_url`, `cname`, `https_certificate`). Token scopes: classic PAT `repo`; fine-grained needs "Pages" repository permission (read for GET, write to create/build). Header: `Accept: application/vnd.github+json`, `Authorization: Bearer <token>`, `X-GitHub-Api-Version: 2026-03-10`.
- **Limits (hard facts):** published site ≤ **1 GB**; source repo recommended ≤ 1 GB; **soft bandwidth 100 GB/month**; **soft 10 builds/hour** (does not apply when building via a custom Actions workflow); deploy timeout **10 minutes**; 429s possible under rate limiting.
- **Policy restriction:** "GitHub Pages is not intended for or allowed to be used as a free web-hosting service to run your online business, e-commerce site, or any other website that is primarily directed at… commercial transactions or providing commercial software as a service." A personal local tool's marketing page is fine; a commercial product site is not.
- Availability: public repos on Free; private repos need Pro/Team/Enterprise.

Sources: [GitHub Pages limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits), [REST API for Pages](https://docs.github.com/en/rest/pages/pages).

### F.2 Cloudflare Pages — Direct Upload

- **Documented path:** `npx wrangler pages project create` then `npx wrangler pages deploy <dir>` (needs `CLOUDFLARE_API_TOKEN` from the dashboard; `wrangler login` for interactive). Deploys a single folder of assets; **zip files are not supported by Wrangler** (drag-and-drop in the dashboard accepts a zip).
- **REST:** the same page documents the project-update call shape, `PATCH https://api.cloudflare.com/client/v4/accounts/{account_id}/pages/projects/{project_name}` with `Authorization: Bearer <API_TOKEN>`. The deployment-creation endpoint (`POST /accounts/{account_id}/pages/projects/{project_name}/deployments`, multipart) is what Wrangler calls; **[UNVERIFIED]** its exact multipart field names — read the [Cloudflare API reference for Pages deployments](https://developers.cloudflare.com/api/) before writing a raw-HTTP deployer, or just shell out to Wrangler and set the token as an env var.
- **Free-plan limits:** **500 builds/month** (1 concurrent; builds only for Git-integrated projects), **20,000 files**, **25 MiB max per file**, **100 custom domains per project**, **100 projects per account**, unlimited preview deployments, unlimited site users. New-account project creation is throttled during the first 48 hours.
- Static asset serving and bandwidth have no documented per-request cap on the Free plan (functions/Workers requests count against Workers quotas).

Sources: [Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/), [Limits](https://developers.cloudflare.com/pages/platform/limits/).

### F.3 Netlify — Deploy API

- **Base:** `https://api.netlify.com/api/v1/`, auth header `Authorization: Bearer <PERSONAL_ACCESS_TOKEN>` (Applications → Personal access tokens; OAuth2 for public integrations). Add a real `User-Agent`.
- **Create site:** `POST /api/v1/sites` → object with `id`, `name`, `url`, `admin_url`. **Create + deploy in one call:** `POST /api/v1/sites` with `Content-Type: application/zip` and the zip as body.
- **Deploy existing site:** `POST /api/v1/sites/{site_id}/deploys` with either (a) JSON digest `{"files":{"/index.html":"<sha1>", ...}}` → response lists `required` hashes → `PUT /api/v1/deploys/{deploy_id}/files/{path}` with raw bytes, or (b) `Content-Type: application/zip` + `--data-binary @site.zip` (limit **25,000 files per zip extraction**; always upload one complete zip per site). Poll `GET /api/v1/deploys/{deploy_id}` until `state == "ready"`; `"draft": true` for non-published deploys.
- **Rate limits:** **500 requests/min** generally; **deploys: 3/min and 100/day**. Headers `X-RateLimit-Limit/Remaining/Reset`.
- **Free plan (current, credit-based):** **$0**, **300 credits/month**. Metered: **15 credits per production deploy**, **20 credits per GB bandwidth**, plus compute/AI. So a free account affords ≈ **20 production deploys/month** if bandwidth is ~0, or e.g. 10 deploys + 7.5 GB. Unlimited deploy previews and custom domains with SSL are included.

Sources: [Get started with the Netlify API](https://docs.netlify.com/api/get-started/), [Pricing](https://www.netlify.com/pricing/).

### F.4 Vercel — Hobby is non-commercial

- Hobby is free but: "As stated in the fair use guidelines, **the Hobby plan restricts users to non-commercial, personal use only**." Commercial use requires Pro ($20/user/month per the pricing page).
- Hobby included usage (per month): 100 GB fast data transfer, 4 CPU-hrs active CPU, 360 GB-hrs provisioned memory, 1,000,000 CDN requests, 1,000,000 function invocations, **100 deployments/day**, 200 projects, 50 domains/project.
- Exceeding Hobby limits generally pauses the feature until the 30-day cycle resets.
- No first-class "upload a zip via REST" deploy API documented here (deploys go through CLI/git or `POST /v13/deployments` with file hashes — **[UNVERIFIED]** for a local app; not researched deeply because the commercial-use restriction already rules it out for a product).

Sources: [Vercel Hobby plan](https://vercel.com/docs/plans/hobby).

### F.5 Custom domains — free on all four; the domain itself is the money gate

GitHub Pages (`cname` field / CNAME file + enforced HTTPS), Cloudflare Pages (100 custom domains/project on Free), Netlify (custom domains + SSL included in Free), and Vercel (50 domains/project on Hobby) all support custom domains at no platform cost. **Buying the domain and DNS is the paid action** — classify as money-gated, not app-review-gated. Free option: use the platform subdomain (`*.github.io`, `*.pages.dev`, `*.netlify.app`, `*.vercel.app`).

---

## G. Anti-abuse constraints for the "no spam" rule

### G.1 Email (Gmail)

Verified requirements from [Gmail's Email sender guidelines](https://support.google.com/a/answer/81126) (apply to all senders to Gmail accounts since 1 Feb 2024):

- Authenticate: **SPF or DKIM** (all senders); **SPF + DKIM + DMARC** if sending > 5,000/day to Gmail.
- Valid forward/reverse DNS (PTR) on sending domains/IPs; **TLS** for transmission.
- **RFC 5322**-format messages; don't impersonate Gmail `From:` headers; for direct email the From domain must align with SPF or DKIM.
- Keep Postmaster Tools spam rate **< 0.3%** (0.30% for bulk).
- **"Marketing messages and subscribed messages must support one-click unsubscribe, and include a clearly visible unsubscribe link in the message body."**
- Gmail API hard cap: **500 recipients per message**.

Engineering obligations implied: explicit opt-in before the first outbound marketing/reply-all message; a stored unsubscribe flag honored before every send; a visible unsubscribe line + `List-Unsubscribe`/`List-Unsubscribe-Post` headers on anything recurring; no re-adding an unsubscribed address; per-recipient cooldown (e.g. no more than 1 automated email per address per N days); a global daily send cap well under Gmail's account limits.

**[UNVERIFIED]** US CAN-SPAM specifics (opt-out honored within 10 business days, physical postal address in commercial email, no deceptive subject/headers) come from the FTC guide [CAN-SPAM Act: A Compliance Guide for Business](https://www.ftc.gov/business-guidance/resources/can-spam-act-compliance-guide-business) — I did not fetch that page in this session; have a human confirm the exact wording before encoding it as a legal requirement.

### G.2 X

- `help.x.com` blocks automated fetches (**HTTP 403**), so the policy text below is from the linked policy pages, not quoted: [automation rules](https://help.x.com/en/rules-and-policies/twitter-automation), [platform manipulation and spam](https://help.x.com/en/rules-and-policies/platform-manipulation), [developer agreement](https://developer.x.com/en/developer-terms/agreement-and-policy).
- Enforceable API-level constraints already documented: **100 posts / 15 min / user** and **10,000 / 24 h / app**; posting identical or near-identical text repeatedly, @-mention spam, and aggressive following are policy violations even when under the rate limit.
- Local guardrails to implement: dedupe text per account (e.g. reject if normalized text matches any of the last 30 posts), minimum interval between posts, hard daily cap the user sets, reply only to posts that @-mentioned the account or that the user explicitly selects, never auto-follow/unfollow, no auto-DM.

### G.3 LinkedIn

- The [User Agreement](https://www.linkedin.com/legal/user-agreement) prohibits scraping and unauthorized automation; using the documented Posts API with the member's own token **is** sanctioned automation.
- Rate limits are unpublished and daily (00:00 UTC); stay conservative (e.g. ≤ a few posts/day for a personal account), never batch-post identical commentary, never automate connection invites or messages through unofficial means.
- App-level: keep to the scopes you were granted; posting as an organization without Community Management approval is a policy violation, not just a 403.

### G.4 Instagram / Meta

- Publishing must go through `/media` + `/media_publish`; the enforced cap is reported by `content_publishing_limit` (see the 50-vs-100 conflict). Meta's [Platform Terms](https://developers.facebook.com/terms/) and [Instagram Platform Policy](https://developers.facebook.com/docs/instagram-platform/policy) govern content; no incentivized, misleading, or repetitive posting.
- Local guardrails: require a human approval step per post (a "confirm publish" UI), enforce the quota from the API response, and never auto-comment or auto-DM.

### G.5 Cross-cutting "no spam" defaults worth encoding

| Control | Suggested default |
|---|---|
| Outbound email | opt-in only; 1 per address per 7 days; global cap e.g. 50/day; unsubscribe line + headers on any recurring mail |
| Social posts | human-approved draft, not autonomous; 1–3/day/account; dedupe window ≥ 30 posts |
| Replies/comments | only to explicit inbound mentions or user-selected threads; never bulk |
| Unsubscribe/opt-out | honored immediately at send time, stored permanently, exported/auditable |
| Kill switch | a single toggle that halts all outbound actions; log every send with reason and consent source |

---

## Decision summary

| Integration | What we can fully implement now | Blocked on user credentials | Blocked on app review / paid tier | Money-gate classification |
|---|---|---|---|---|
| **DeepSeek** | Full client: chat, streaming SSE, tool calls, strict-mode (beta), JSON mode, retries for 429/5xx, `user_id` isolation. Everything local. | API key + funded prepaid balance (402 otherwise) | Nothing — no review, no app registration | **Paid API from first call.** No free tier documented. Cheap at Flash prices ($0.15/$0.60 per 1M off-peak cache-miss/output). |
| **Gmail** | Loopback+PKCE desktop OAuth, `messages.list` polling, metadata fetch, `messages.modify` triage, MIME+base64url `messages.send`, threading headers, backoff. | Google Cloud project, Desktop OAuth client, one-time consent; **re-consent every 7 days while in Testing** | Full production use of `gmail.modify` (restricted) needs verification (+ CASA if "server access"); "personal use" exception exists but is undocumented procedurally. No payment needed under the 80M/day billing threshold. | **Free today**, but Google has announced billing details "later in 2026" → treat as a future money gate. Restricted-scope verification is the real blocker, not money. |
| **X** | OAuth 2.0 PKCE + `offline.access` refresh, `POST /2/tweets` (text, reply, media), v2 media upload, 429 handling, local dedupe. | X developer account + app + user consent; a **saved payment card / credits** | **Quote posts require Enterprise**; no free posting tier — every request is billed ($0.015/post, $0.200 with URL). No app review documented for standard posting. | **Paid, hard gate.** One-off $20 promo credits only; zero balance blocks all calls. |
| **LinkedIn** | 3-legged OAuth (secret-based; code paste for local), text + image posts via `/rest/posts` + Images API, version header `202610`, 60-day token with reconnect flow. | LinkedIn app, "Share on LinkedIn" + "Sign in with LinkedIn using OpenID Connect" products, member consent; **HTTPS redirect required** (no loopback documented) | **Nothing for member posting** — `w_member_social` is an open self-service permission. Company-page posting needs Community Management approval (out of scope). No refresh token without MDP approval → re-auth every 60 days. | **Free.** No paid tier involved. Only friction is the 60-day re-consent and the HTTPS redirect. |
| **Instagram** | Publish flow for **one professional account you admin** at Standard Access: container → status → `media_publish`, carousels (≤20), reels via resumable upload, quota check from `content_publishing_limit`. | IG Business/Creator account, Meta app with Instagram product, login flow, long-lived token (Page **not** required with Instagram/Unified Login); PPA if the Page requires it | Serving other people's accounts needs **Advanced Access = App Review** (+ Business Verification where required). Images need a publicly fetchable URL — no binary image upload. | **Free**, but images force a hosting dependency (use §F). Video/reels can stay fully local. |
| **GitHub Pages** | Enable Pages via API/CLI, `git push` to the publish branch, trigger builds via `POST /pages/builds`, custom domain + enforced HTTPS. | GitHub account + PAT (`repo` / Pages write) | Nothing paid; but **ToS forbids commercial/SaaS use** of Pages | **Free**, subject to a policy gate (non-commercial). Custom domain costs only the registrar fee. |
| **Cloudflare Pages** | Wrangler direct upload with `CLOUDFLARE_API_TOKEN` (or dashboard drag-and-drop); unlimited static requests; custom domains. | Cloudflare account + API token + account id | None for static sites; 500 builds/mo, 20k files, 25 MiB/file | **Free.** Best fit for machine-generated static deploys. |
| **Netlify** | `POST /api/v1/sites` + zip deploy + poll `state=ready`; digest method if incremental uploads are needed. | Netlify PAT (or OAuth app) | None for static; **300 credits/month** ≈ 20 production deploys | **Free tier metered by credits** → effectively a soft money gate after ~20 deploys/mo or ~15 GB. |
| **Vercel** | Deploy via CLI/git; Hobby limits are generous for a personal site. | Vercel token/account | **Commercial use requires Pro ($20/user/mo)** — Hobby is personal/non-commercial only by policy | **Money-gated by policy** for any commercial product; free only for personal use. |

**Bottom line for the lead engineer:** only DeepSeek, Gmail (Testing-mode), LinkedIn, and Instagram (own account) can be built end-to-end with zero payment. X is unusable without credits, Vercel is unusable for a commercial product on Hobby, and Instagram image posting is impossible without a public image URL — GitHub Pages/Cloudflare Pages is the natural free host for that one missing piece.

---

## Verification log (what was actually fetched vs. not)

**Fetched successfully and quoted above**
- `api-docs.deepseek.com`: `/` (quick start), `/api/create-chat-completion/`, `/quick_start/pricing/` (**trailing slash required** — without it the site returns the quick-start page), `/quick_start/rate_limit`, `/quick_start/error_codes`, `/guides/tool_calls`, `/guides/json_mode/`.
- `developers.google.com`: `/identity/protocols/oauth2/native-app`, `/workspace/gmail/api/auth/scopes`, `/workspace/gmail/api/reference/quota`, `/workspace/gmail/api/guides/sending`, REST refs for `users.messages` list/get/send/modify, `/identity/protocols/oauth2/production-readiness/overview`, `/identity/protocols/oauth2/production-readiness/restricted-scope-verification`. (The quota page came back in Vietnamese without `?hl=en`; numbers are identical.)
- `docs.x.com`: `/fundamentals/authentication/oauth-2-0/user-access-token`, `/fundamentals/authentication/oauth-2-0/authorization-code`, `/x-api/posts/create-post`, `/x-api/media/introduction`, `/x-api/fundamentals/rate-limits`, `/x-api/introduction`, `/x-api/getting-started/pricing`.
- `learn.microsoft.com`: 3-legged OAuth, getting access, refresh tokens, Posts API, Images API, versioning, rate limiting.
- `developers.facebook.com`: the HTML pages are fully client-rendered (the fetch returns only a bootloader payload), but the site publishes **Markdown twins** — discovered via `/llms.txt` → `/documentation/instagram-platform/llms.txt`. Fetched `/documentation/instagram-platform/content-publishing.md`, `.../overview.md`, `.../instagram-graph-api/reference/ig-user/content_publishing_limit.md`.
- `developers.cloudflare.com` (direct upload, limits), `docs.netlify.com/api/get-started/`, `netlify.com/pricing`, `vercel.com/docs/plans/hobby`, `docs.github.com` (Pages limits, Pages REST API), `support.google.com/a/answer/81126`.

**Failed / could not verify**
- `help.x.com` → **HTTP 403** (Cloudflare challenge). X automation/platform-manipulation policy wording is therefore **not quoted**; the URLs are given for a human to read.
- `learn.microsoft.com/.../shared/authentication/pkce` → **404** (evidence that LinkedIn does not document PKCE).
- `developers.facebook.com/documentation/development/access-levels.md` → **404**; exact App Review / Business Verification wording unverified.
- `developers.cloudflare.com` Pages **deployments** REST multipart fields — not shown on the direct-upload page (only the project PATCH call); use Wrangler or check the API reference.
- Gmail's per-account *daily sending* cap and CAN-SPAM specifics — not on the fetched pages; explicitly flagged above.
- `web_search` was flaky (several calls returned empty results); discovery was therefore done with direct fetches of known official URLs, which is also why every claim above rests on a fetched page rather than a snippet.

**Facts that conflict with the original research brief** (call these out to whoever wrote it):
1. DeepSeek model ids are `deepseek-flash` / `deepseek-v4-pro`, not `deepseek-chat` / `deepseek-reasoner`.
2. Gmail's per-user quota is documented **per minute** (6,000), and the daily figure (80M) is a *billing threshold*, not a request limit.
3. X has **no tier/monthly-post-cap model anymore** — it is pay-per-usage, and quote posts need Enterprise.
4. LinkedIn member posting needs **no app review**; `w_member_social` is an open permission. It does not document PKCE and does require client secret + HTTPS redirect.
5. Instagram **does not require a Facebook Page** (Instagram Login / Unified Login), and the 24-hour publishing cap is documented as **100** in one place and **50** in another on the same page — the old "25" figure is no longer in the docs.
