# OpenPolsia — Technical Specification

Status: Stage 1 (approved by the build process, continuing without waiting).
Owner: Akshat (operator). Implemented by the local DSH agent.

## 1. What this is

OpenPolsia is a local web application. The operator types one business idea in
plain English. From then on a small company of AI agents plans the business,
builds it, markets it, handles its inbox, reviews its metrics, and sets the next
goal — durably, across restarts, on a normal laptop.

It is a self-hosted, MIT-licensed alternative to Polsia.ai, using DeepSeek as
the model backend.

### Non-goals (explicit)

- Not a general chatbot and not a code IDE. It writes the company's website and
  copy, not arbitrary software.
- No local model hosting, no Docker required, no GPU.
- No silent spending of the operator's money. Ever.

## 2. Design constraints that drive everything

| Constraint | Consequence in the design |
| --- | --- |
| Must not freeze the laptop | Single Node process, zero native deps, heap cap, bounded output, serialised builds, watchdog with hysteresis |
| RAM cap 40% of system, keep 4 GB free | Budget computed at startup, effective budget reduced when the machine is already loaded, in-process agents (no per-agent OS processes) |
| At most 2 parallel agents (configurable) | Semaphore in the scheduler; the ceiling also drops when the watchdog throttles |
| No hardcoded secrets | .env + encrypted local token store under data/secrets/, both gitignored |
| Money gate | Spending tools do not exist as executable actions: they only emit approval requests |
| Free tiers only | Local static hosting is the default; paid-plan APIs are classified as money actions and gated |
| No spam | Per-company daily caps, reply-only-in-thread rule, dedupe keys, no bulk sends, rate-limit governor |

## 3. Runtime architecture

```
                 +---------------------------------------------+
   browser ----> |  HTTP server (node:http, 127.0.0.1)         |
  localhost      |  - static dashboard/                        |
                 |  - JSON API /api/*                          |
                 |  - OAuth callbacks /oauth/*                 |
                 +---------------------+-----------------------+
                                       |
                          +------------v-------------+
                          |  Supervisor (1 timer)     |
                          |  tick: watchdog, recovery,|
                          |  dispatch, CEO cadence    |
                          +------+-------------+------+
                                 |             |
                     +-----------v--+     +----v-------------------+
                     | TaskQueue    |     | ResourceWatchdog       |
                     | (SQLite)     |     | (os.freemem/rss/cpu)   |
                     +------+-------+     +------------------------+
                            |
              +-------------v--------------+
              | AgentRunner (max N in flight)|
              | CEO / Engineer / Marketer /   |
              | Ops / Analyst                 |
              +----+---------------+------+
                   |               |
        +----------v--+      +-----v----------------+
        | LLMClient   |      | ToolRegistry        |
        | DeepSeek    |      | - fs, site, shell   |
        | Mock        |      | - deploy, gmail,    |
        +-------------+      |   social            |
                             +-----+---------------+
                                   |
                        +----------v-----------+
                        | SpendGuard (money)   |
                        | RateGovernor         |
                        | ActionLedger (dedupe) |
                        +----------------------+
```

### Module boundaries (enforced by convention and reviewed each stage)

- `src/core/` — config, database, migrations, queue, watchdog, scheduler,
  orchestrator, llm, events, money, approvals, rate limits, redaction.
- `src/agents/` — role definitions, prompt builders, the bounded tool loop.
- `src/tools/` — capabilities the model can invoke. Tools never call the LLM.
- `src/integrations/` — external I/O: Gmail, X, LinkedIn, Instagram, deploy
  providers, OAuth. Pure API clients, independently unit-testable with a fake
  fetch.
- `src/dashboard/` — static assets only, no build step.
- `src/app.ts` — HTTP API surface. Thin: parse, authorise, delegate.
- `tests/` — unit + integration, all offline by default.

Dependency rule: integrations and tools do not import the agents or the HTTP
layer. Core imports nothing from agents/tools/integrations/dashboard.

### Zero-runtime-dependency stack

Node >= 22.18 (verified on 24.14). TypeScript sources are executed directly via
Node's type stripping — no build step, no bundler.

| Concern | Choice | Why |
| --- | --- | --- |
| State | `node:sqlite` (DatabaseSync, WAL) | Same primitive the rea base framework uses; no native compile on Windows |
| HTTP | `node:http` | No framework, ~2 MB RSS |
| Model calls | global `fetch` | No SDK, no transitive deps |
| Tests | `node:test` | Built in |
| Assets | hand-written HTML/CSS/JS | No React/Vite build, instant start |

## 4. Agent roles

| Agent | Responsibility | Tools | Writes |
| --- | --- | --- | --- |
| **CEO** | Turn the idea into a company plan (product, market, positioning, goals, milestones). After each review, set the next goal and re-plan. | none but `remember` | plans, goals, milestones, tasks |
| **Engineer** | Build the product site from a template, run local checks, prepare deploy, verify the URL. | fs, site builder, shell (allowlisted), deploy | workspace/sites/*, deployments |
| **Marketer** | Write the launch content and landing copy, schedule and publish posts within caps. | fs, social, deploy read | content, posts |
| **Ops** | Read and triage the inbox: classify, label, draft replies; send replies inside existing threads. | gmail | emails, labels |
| **Analyst** | Read metrics and activity, judge whether the current goal is met, propose the next goal and adjustments. | metrics read | metrics, review notes |

Every agent run is bounded: at most `MAX_AGENT_STEPS` model turns, a wall-clock
deadline, a token budget, and a lease renewal per step. An agent that cannot
finish reports partial progress — it never spins.

### Agent contract

The runner asks for a single JSON object at the end of the tool loop:

```json
{
  "status": "done | blocked | needs_approval | failed",
  "summary": "one-line human-readable outcome",
  "details": "what was produced, decisions, evidence",
  "next_actions": [{"title": "...", "agent": "engineer", "why": "..."}],
  "artifacts": [{"kind": "site|doc|post|email", "path": "..."}]
}
```

Invalid JSON is retried once with a repair prompt, then the task fails with a
visible error. Results are stored on the task and surfaced in the feed.

## 5. Data model (SQLite)

All tables carry `company_id` where meaningful; timestamps are ISO-8601 UTC.

```
companies(id, idea, name, mission, status, created_at)
plans(id, company_id, version, document_json, rationale, created_at)
goals(id, company_id, plan_id, seq, title, description, metric, target_value,
      status, created_at, met_at)
milestones(id, goal_id, title, description, status, due_at, created_at)
tasks(id, company_id, goal_id, agent, kind, title, description, status,
      priority, attempts, max_attempts, next_run_at, lease_until, approval_id,
      result_json, error, created_at, updated_at, finished_at)
agent_runs(id, company_id, task_id, agent, model, status, steps,
           tokens_in, tokens_out, started_at, ended_at, error)
events(id, company_id, at, level, agent, task_id, type, message, data_json)
approvals(id, company_id, task_id, agent, kind, title, description,
          cost_amount, cost_currency, recurring, alternatives, status,
          requested_at, decided_at, decision_note)
metrics(id, company_id, at, name, value, source, meta_json)
actions(id, company_id, kind, dedupe_key, status, external_id, created_at)
oauth_accounts(provider, account, scopes, expires_at, created_at, updated_at)
deployments(id, company_id, slug, provider, url, status, external_id, meta_json, created_at)
settings(key, value)             -- runtime tunables that survive restart
schema_migrations(version, applied_at)
```

Indexes on `tasks(status, next_run_at)`, `events(company_id, at)`,
`actions(dedupe_key)`, `approvals(status)`.

### Task states

`queued -> running -> done`
`queued -> running -> failed` (after max_attempts)
`queued|running -> awaiting_approval -> queued (once approved)`
`any -> paused` (operator or watchdog), `paused -> queued` on resume.
`any -> cancelled`.

## 6. Task loop

A single supervisor timer ticks every `TICK_MS` (default 3 s) and does, in order:

1. **Watchdog sample.** Update resource state; if throttled, stop dispatching new
   work and freeze the CEO cadence. Nothing is killed at the throttle level.
2. **Lease recovery.** Any `running` task whose `lease_until` has passed is
   requeued (attempts+1) or failed if exhausted — this is the crash-recovery path.
3. **Cadence work** (only when not throttled):
   - no company -> wait for the operator's idea;
   - company with no plan -> enqueue CEO `plan` task;
   - plan exists but no open goal -> enqueue CEO `next-goal`;
   - open goal with no tasks -> enqueue CEO `decompose` for that goal;
   - due review interval -> enqueue Analyst `review`;
   - inbox poll due and Gmail connected -> enqueue Ops `poll-inbox`.
4. **Dispatch.** While in-flight < `MAX_CONCURRENT_AGENTS`, claim the best queued
   task (priority desc, next_run_at asc) and start an AgentRunner.

Claiming is a single `BEGIN IMMEDIATE` transaction so two ticks can never take
the same task, and a second app instance is detected by a lock row.

### Idempotency and crash safety

Every externally visible side effect (sent email, published post, deployment)
writes an `actions` row with a deterministic `dedupe_key`
(e.g. `email:reply:<threadId>:<messageId>`). Before performing the effect the
tool checks the ledger; on restart nothing is sent twice. Task results are
written in the same transaction as the state transition.

## 7. Money gate

Money actions are not tools that can succeed. `SpendGuard.check()` is the single
chokepoint, wrapped around every tool whose declaration carries
`cost: "money"`:

```
guard(agent, intent) ->
  if ALLOW_SPEND and approved_for_this_action: allow once
  else: create approval request, task -> awaiting_approval, emit event,
        return { status: "approval_required", approvalId, guidance }
```

An approval request records **what**, **cost (amount + currency, recurring or
one-off)**, **why the agent thinks it is needed**, **free alternatives
considered**, and the task it blocks. Approving on the dashboard requeues only
that task with a single-use approval token; rejecting closes it with a note.
`ALLOW_SPEND=true` still creates an approval for anything above
`SPEND_HARD_LIMIT_USD`.

Taxonomy of gated intents: paid API tier, domain registration, ad spend,
subscription, paid hosting feature, any purchase. Free-tier actions are not
gated, but are still rate-limited and audited.

## 8. Resource watchdog

At startup: `total = os.totalmem()`, `free = os.freemem()`, cores.

```
budget        = min(total * RAM_CAP_PERCENT/100, total - reserve)
effective     = min(budget, max(256 MiB, free - 768 MiB))
heap cap      = effective (passed to node --max-old-space-size)
```

If `free < reserve` at startup, OpenPolsia starts in **conservative mode**:
one agent, longer tick, and a dashboard banner. On a 15.65 GB laptop the cap is
6.26 GB and the effective budget on a busy machine may be ~2 GB — by design.

Samples every `WATCHDOG_SAMPLE_MS`: process RSS, system free RAM, CPU load from
`os.cpus()` deltas. States:

| State | Enter when | Effect |
| --- | --- | --- |
| `ok` | rss < 75% budget, free > reserve | normal dispatch |
| `throttled` | rss > 90% budget OR free < reserve OR cpu > CPU_PAUSE_PERCENT | no new dispatch, cadence paused, in-flight allowed to finish |
| `critical` | rss > budget OR free < reserve/2 | in-flight model calls aborted, emergency GC + log |

Resume to `ok` after `WATCHDOG_RESUME_SAMPLES` consecutive good samples.
Every transition is an event and is shown in the dashboard.

Hard limits that back the watchdog: heap cap, bounded tool output (64 KB per
call, 8 MB per file), bounded prompt context (char budget), bounded DB growth,
log rotation, single build slot, child processes at below-normal priority on
Windows.

## 9. Dashboard

Single page, no framework, served from `src/dashboard/`. Sections:

1. **Overview** — company name/mission, current goal + progress, agent activity
   chart, resource gauge (RSS vs budget, free RAM), spend approvals pending.
2. **Tasks** — board by status with retry/run-now/pause.
3. **Agents** — live runs and a chronological activity feed with token cost.
4. **Approvals** — pending money requests: cost, reason, alternatives, approve /
   reject with note.
5. **Integrations** — OAuth wizard for Google/X/LinkedIn/Meta, connection state,
   deploy-provider tokens, and a "Test connection" button.
6. **Sites** — locally hosted builds with a link, plus remote deployment status.
7. **Logs** — filterable event stream.
8. **Settings** — concurrency, watchdog thresholds, model, review cadence.

Security posture: binds to 127.0.0.1, mutating requests require a CSRF token
issued with the page, no secrets are ever serialised to the client (redacted at
the API boundary), OAuth refresh tokens never leave the server.

## 10. Model client

`LLMClient.chat({messages, tools, json})` over an OpenAI-compatible
`/chat/completions`. Two providers:

- `DeepSeekProvider` — base URL configurable (`LLM_BASE_URL`), default
  `https://api.deepseek.com`, model `deepseek-chat`. Retries on 429/5xx with
  jittered backoff, respects `Retry-After`, hard timeout, token accounting.
- `MockProvider` — deterministic, offline, scripted by role and task text.

### Cost-quiet hours

`LLM_QUIET_HOURS` (default `00:30-04:30,05:30-10:30`) defines UTC windows in
which no model request may start. The supervisor skips dispatch and cadence
inside a window; `DeepSeekProvider` independently refuses with
`LlmQuietHoursError`, so no call path can bypass it. A task that hits the
boundary is requeued for the first allowed minute and its claim attempt is
reversed: waiting is not a failure. The dashboard and `doctor` show the windows,
the blocked state and the resume time. A request already in flight when the
window opens is allowed to finish.
  Used by every test and by `LLM_MODE=mock` demos. It is a test double, and the
  dashboard labels it as such; it is never presented as a working model.

## 11. Failure semantics

| Failure | Behaviour |
| --- | --- |
| Model 429/5xx | backoff, retry, then task backoff (does not fail the company) |
| Model returns bad JSON | one repair attempt, then task failed with the raw output kept |
| Tool throws | recorded on the run, the agent sees the error text and may adapt |
| Integration not connected | tool returns `not_connected` with setup guidance; task blocked, not failed |
| Process crash | leases expire, tasks requeue on next start |
| Disk/DB error | event at `error` level, supervisor backoff, dashboard banner |
| Watchdog critical | abort in-flight, no new work, resume when recovered |

## 12. Integrations

Four OAuth providers, one encrypted token store, and a deliberately small
surface per provider.

| Provider | Flow | Scopes | Notes |
| --- | --- | --- | --- |
| Google / Gmail | loopback + PKCE S256 | `gmail.modify`, `openid`, `email` | Testing mode expires refresh tokens in 7 days; the UI explains the reconnect |
| X | loopback + PKCE S256 | `tweet.read`, `tweet.write`, `users.read`, `offline.access` | Posting is pay-per-use, so it is a money action (D-013) |
| LinkedIn | paste-the-redirect (HTTPS required) | `w_member_social`, `openid`, `profile`, `email` | No refresh token without MDP approval; reconnect every 60 days |
| Instagram | loopback | `instagram_basic`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement` | Images must be fetched from a public HTTPS URL |

Rules that apply to every integration:

- credentials come from the operator's own apps in `.env`; nothing is bundled;
- tokens are encrypted at rest with a locally generated AES-256-GCM key and are
  never serialised to the browser;
- access tokens refresh 2 minutes before expiry when a refresh token exists;
- a missing or expired connection returns an actionable `not_connected` result
  instead of retrying or pretending;
- every send or publish passes the rate governor and the action ledger first.

## 13. Self-scaling

The loop never invents progress:

1. the supervisor syncs each goal's `current_value` from the newest metric that
   carries the goal's metric name;
2. if the value reaches the target, an Analyst review is queued immediately;
3. the Analyst marks the goal met only with evidence;
4. with no open goal, the CEO sets the next staged goal (or re-plans with a new
   plan version after two completed goals), and decomposition queues new work;
5. creation is bounded: 24 goals, 6 tasks per call, 40 open tasks, 3 follow-ups
   per run, and a full stop if the queue is saturated.

## 14. Out of scope for v1 (tracked as TODO)

- Multi-tenant / remote access.
- Real payments (outbound only ever proposes spend; no card handling).
- Instagram publishing without a public image host.
- Autonomous domain purchase (always an approval).
- Model fine-tuning, local models.
