# Changelog

All notable changes to OpenPolsia. One section per build stage; the project
follows a stage-gated process (see docs/plan.md).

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
