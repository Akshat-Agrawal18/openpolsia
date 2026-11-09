# Changelog

All notable changes to OpenPolsia. One section per build stage; the project
follows a stage-gated process (see docs/plan.md).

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
