# Changelog

All notable changes to OpenPolsia. One section per build stage; the project
follows a stage-gated process (see docs/plan.md).

## Unreleased - Use it from your phone (2026-12-29)

### Added
- `phone/`: an Android app and a small link that lets it reach this computer over Tailscale. One scan to pair, nothing public, no change to the dashboard's own server.

## Unreleased - A dashboard a child can use (2026-12-29)

### Changed
- New dashboard: Home, Money, Our work and Connect, with the job list, diary, plan, resources and logs under Grown-ups. Old `#approvals`, `#integrations` and similar links still open the right screen.
- Saying yes to a purchase now asks once more.
- Light and dark follow the computer. Lexend font (SIL OFL) is bundled; the dashboard still loads nothing from the internet.

### Added
- First-run "pick a brain" screen for any provider, on top of `/api/llm`.
- Drafts can be read in the dashboard (`GET /api/content/<name>`).

### Fixed
- Text typed into the dashboard (a note, a pasted address) is no longer wiped by the two-second refresh.

## Unreleased - Any model provider, human writing, better pages (2026-12-29)

### Added
- Any model provider: DeepSeek, OpenAI, Anthropic, Gemini, OpenRouter, Groq, Mistral, xAI, Together, Ollama, LM Studio or a custom OpenAI-compatible server. `LLM_PROVIDER` in `.env`, or `/api/llm` while running.
- Writing rules for emails and posts, design and copy rules for product pages, least-work and short-report rules for the engineer. Each goes only to the agent that needs it.
- Optional `voice.md` for your own writing voice.
- Emails, posts and pages with unfilled placeholders are refused.

### Changed
- New product page design, five accent colours, plainer contact text.
- Tool names are sent with `_` instead of `.`, which several providers require.
- Quiet hours default to on only for DeepSeek.

### Fixed
- `npm start` without a model key crashed instead of starting the offline demo.

## 0.7.0 - Free channels and daily budget (2026-11-09)

### Removed
- X posting (pay-per-post). The `x` provider, client, env keys and money-gated flow are gone.

### Added
- Facebook Page posting through the Meta app; Instagram now publishes through the Page-linked IG account (fixes the old flow, which used the Facebook user id as the IG id).
- Bluesky and Telegram channels (free, configured in `.env`).
- `LLM_DAILY_TOKEN_BUDGET`: persistent per-UTC-day token cap; tasks are parked, not failed.

### Changed
- Cheaper defaults: 1 concurrent agent, review every 12 h, inbox poll every 15 min, 2048 max output tokens, $20 spend ceiling.
- Removed the `typecheck` npm script, which pointed to a missing file.

## Post-Stage 6 - Cost-quiet hours (2026-11-09)

### Added
- `LLM_QUIET_HOURS` (default `00:30-04:30,05:30-10:30` UTC): no DeepSeek
  request may start inside these windows. Parsed strictly at startup, with
  overnight-window support.
- Enforcement in three layers: the supervisor skips dispatch and cadence inside
  a window; `DeepSeekProvider` throws `LlmQuietHoursError` before any network
  call; the runner parks the task at the first allowed minute via
  `TaskQueue.defer`, reversing the claim attempt so waiting never burns a retry.
- Dashboard: "paused by clock" badge, an explanation banner with the resume
  time, and settings rows. `doctor` prints the windows and current state.
  `/api/health` exposes it; global system events now appear in the company feed.
- Tests: 52 total, adding exact boundary minutes (00:29/00:30/04:29:59/04:30/
  05:30/10:30), next-allowed computation, overnight wrapping, "no HTTP request
  while blocked", runner deferral without attempt loss, and orchestrator silence
  with a single event per window.

### Decisions
- Strict parsing and a client-level backstop (D-018).

## Stage 6 - Self-scaling loop (2026-11-09)

### Added
- Metric-driven goal progress: the supervisor syncs the current goal's value
  from the newest metric (fixed a real bug where `MAX(id)` on random text ids
  returned an arbitrary row; ordering now uses rowid).
- Goal judgement: when the target is reached, an Analyst review is queued
  immediately instead of waiting for the periodic cadence; the Analyst marks
  the goal met only with evidence.
- Next goal: the CEO sets a staged next goal (content wave, then early-access
  conversations), and after two completed goals re-plans with a new plan
  version (`company.set_plan`).
- Site verification cadence: a site that was built but never verified over HTTP
  is re-checked at most every two minutes, and again on every server restart.
- Guardrails: goal history capped at 24 with an explicit refusal, task creation
  capped at 6 per call and 40 open, follow-ups capped at 3 per run.
- Tests: self-scaling integration (goal met -> next goal -> decomposition),
  goal-progress sync, and the 24-goal guardrail. Suite now 45 tests.

### Decisions
- Progress is measured, not asserted (D-017).

## Stage 5 - Gmail and social integrations (2026-11-09)

### Added
- OAuth 2.0 manager (`src/core/integrations.ts`, `src/integrations/oauth.ts`,
  `providers.ts`): PKCE S256, loopback callbacks, a paste-the-redirect flow for
  LinkedIn (which requires HTTPS), state validation, token exchange, account
  lookup, transparent refresh 2 minutes before expiry, and disconnect.
- Encrypted token store: AES-256-GCM with a locally generated key, atomic
  writes, one record per provider, never exposed to the browser.
- Gmail client and tools: list/read with part decoding, RFC 2822 MIME with
  threading headers, base64url raw sends, label triage. Reply-only-in-thread,
  single recipient, daily cap and de-duplication enforced.
- Social clients and tools: X (`POST /2/tweets`, replies, 429/duplicate
  handling), LinkedIn (`/rest/posts` with `LinkedIn-Version`), Instagram
  (container + publish, refuses without a public HTTPS image), plus
  `social.status`.
- Rate governor: daily email/social caps and per-platform minimum intervals,
  backed by the action ledger.
- X posts are routed through the money gate because X bills per post.
- Dashboard Integrations wizard and `/oauth/:provider/callback` handling.
- Tests: crypto round-trip and tamper rejection, token store encryption,
  PKCE/authorize URL, token exchange and refresh, Gmail MIME/parse/send,
  X/LinkedIn/Instagram contracts, manager start/complete/refresh, rate caps,
  and the X money-gate path. Suite now 42 tests at this stage.

### TODO
- Cloudflare Pages upload (unverified API) and GitHub Pages (terms).

## Stage 4 - Engineer and Marketer (2026-11-09)

### Added
- Site builder (`src/tools/siteTools.ts`, `src/integrations/siteTemplate.ts`):
  `site.build` renders a self-contained, responsive HTML/CSS product page from
  real copy; `site.verify` checks the files and fetches the page over HTTP and
  reports failures instead of assuming success; `site.deploy` records a
  deployment and reuses identical builds.
- Free hosting: the app serves each company site at `/sites/<slug>/` (default
  deploy target, no credentials), plus a Netlify free-plan adapter
  (`src/integrations/deploy.ts`) using the documented create-site + zip-deploy
  API. A zero-dependency ZIP writer (STORE method, CRC-32) lives in
  `src/integrations/zip.ts` and is covered by tests.
- Marketer tool `content.draft` writes real launch copy to
  `workspace/content/` with frontmatter; nothing is published by it.
- Engineering flow: build -> verify -> deploy, with the verification result
  deciding whether the task reports done or blocked.
- Deployments table (schema v2), Sites panel on the dashboard, content-draft
  list, and a demo helper `scripts/demo-approvals.mjs` that exercises the
  money gate with two concrete requests.
- Tests: 28 total, adding site build/traversal safety, honest verification,
  deployment recording and reuse, Netlify request shape against a fake server,
  ZIP structure and content drafting.

### Decisions
- Local hosting is the default deployment; GitHub Pages is not implemented
  because its terms disallow commercial use (D-015).

### TODO
- Cloudflare Pages direct upload (API fields unverified) and GitHub Pages.

## Stage 3 - Dashboard (2026-11-09)

### Added
- Full local dashboard (`src/dashboard/`): overview with plan, goal progress,
  metrics, agent runs and company memory; activity feed; task board with
  run/pause/retry; approvals inbox with cost, reason, alternatives and
  approve/reject; sites; logs; settings. Vanilla JS, no build step, no CDN.
- Live resource panel (process RSS vs budget, free RAM, CPU, watchdog state and
  the reason it is holding back), model badge that flags offline mock mode, and
  a company-creation hero.
- Hash routing so every panel is deep-linkable; state polling every 2 s with
  signature-based re-render and scroll preservation.
- Watchdog corrected to enforce a reserve no larger than the free RAM at
  startup, so other applications cannot starve the loop forever.
- Screenshots in `docs/shots/`.
- `scripts/start.mjs` budget-aware launcher, `start.bat` and `Makefile`
  verified against the live app (RSS ~79 MB, watchdog ok, 2 agents).

## Stage 2 - Core (2026-11-09)

### Added
- Supervisor loop (`src/core/orchestrator.ts`): one timer per process, cadence
  work (plan, decompose, review, next goal, inbox poll), dispatch under a hard
  concurrency ceiling, lease recovery on every tick.
- Durable task queue on `node:sqlite` (`src/core/queue.ts`): atomic
  `BEGIN IMMEDIATE` claims, leases with heartbeat, exponential backoff,
  attempt ceilings, explicit states including `awaiting_approval` and `paused`.
- Persistent company state (`src/core/company.ts`): companies, plan versions,
  goals with metrics/targets, milestones, notes (agent memory), metrics,
  settings.
- CEO agent and prompt, plus role definitions and prompts for Engineer,
  Marketer, Ops and Analyst (`src/agents/roles.ts`).
- Bounded agent runner (`src/agents/runner.ts`): tool loop with a step cap, a
  token budget, lease renewal per step, watchdog abort support, one JSON repair
  attempt, and a strict final-report contract.
- Money gate (`src/core/money.ts`, `src/tools/registry.ts`): spending tools can
  never execute without a single-use, task-bound, kind-bound, cost-bounded
  operator approval. Out-of-policy amounts are refused without being queued.
- Resource watchdog (`src/core/resources.ts`, `src/core/watchdog.ts`): budget
  computed at startup from system RAM (40% cap, 4 GB reserve), sampling of RSS,
  free RAM and CPU, `ok`/`throttled`/`critical` states with hysteresis, abort on
  critical, resume after three good samples.
- DeepSeek client (`src/core/llm.ts`) over the OpenAI-compatible API with
  retries, `Retry-After`, timeouts, token accounting, 401/402 handling, plus a
  deterministic offline mock provider for tests and demos.
- CLI (`src/main.ts`): `serve | doctor | seed | tick | run-once`, with a
  budget-aware launcher (`scripts/start.mjs`), `start.bat` and a `Makefile`.
- HTTP API (`src/app.ts`): loopback-only, same-origin, CSRF-protected mutations,
  state/health/events/logs endpoints, company creation, task controls,
  approval decisions. Static dashboard shell.
- Tests: 21 node:test cases covering budget maths, watchdog hysteresis, queue
  claims/leases/backoff, approval single-use semantics, JSON extraction and
  redaction, transaction rollback, plus integration tests for the full idea ->
  plan -> tasks pipeline, crash recovery, the money gate and the HTTP API.

### Decisions
- Zero runtime dependencies; Node's native TypeScript execution (no build step).
- Models default to `deepseek-flash`; X posting is classified as spending.

### TODO
- Dashboard UI, deployment adapters, integrations, self-scaling review loop.

## Stage 1 - Spec and plan (2026-11-09)

### Added
- `docs/spec.md`: architecture, agent roles, data model, task loop, approval
  flow, watchdog, dashboard, failure semantics.
- `docs/plan.md`: stage-by-stage scope, acceptance criteria, test strategy.
- `docs/decisions.md`: ADR-style log of every decision made without asking.

## Stage 0 - Analysis of rea (2026-11-09)

### Added
- `docs/rea-analysis.md`: what the rea framework is, what to reuse, where it
  falls short for an autonomous company, and what must be built.
- `docs/integrations-research.md`: verified API facts for DeepSeek, Gmail, X,
  LinkedIn, Instagram and free-tier hosting.
