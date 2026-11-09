# OpenPolsia — Build Plan

Derived from `docs/spec.md` and `docs/decisions.md`. Each stage ends with:
tests green, `CHANGELOG.md` updated, one local commit, and a short report.

## Guiding order

Stages are strictly ordered because later stages depend on earlier contracts:
the dashboard needs the state API, the specialists need the tool registry and
queue, integrations need the approval + rate-limit machinery.

## Stage 0 — Analysis of rea  ✅

Deliverable: `docs/rea-analysis.md`.
Done when: every architectural claim is traceable to a file in `rea-base/`, and
the gap table names what we must build ourselves.

## Stage 1 — Spec and plan  ✅

Deliverables: `docs/spec.md`, `docs/plan.md`, `docs/decisions.md`.
Done when: data model, loop, approval flow, watchdog and role contracts are
written down, and the decisions log covers every product choice made without
asking.

## Stage 2 — Core

Scope
- `src/core/config.ts` — env parsing, derived resource budget, validation.
- `src/core/db.ts` + `schema.ts` — SQLite open/pragmas/migrations.
- `src/core/queue.ts` — durable tasks with leases, retry/backoff, states.
- `src/core/company.ts` — companies, plans, goals, milestones.
- `src/core/events.ts` — activity feed + JSONL log with rotation.
- `src/core/resources.ts` + `watchdog.ts` — budget at startup, sampling,
  ok/throttled/critical state machine with hysteresis.
- `src/core/money.ts` — SpendGuard + approval requests (the only path to spend).
- `src/core/llm.ts` — DeepSeek (OpenAI-compatible) + deterministic Mock.
- `src/core/orchestrator.ts` — supervisor tick, cadence, dispatch, recovery.
- `src/agents/runner.ts` — bounded tool loop, lease heartbeat, JSON contract.
- `src/agents/roles.ts` — CEO prompt and tool allowlist.
- `src/tools/` — registry + company/task/memory/metrics/spend tools.
- `src/main.ts` — `serve | doctor | seed | tick | run-once`.

Acceptance
- [ ] One idea inserted, CEO produces a plan, goals and tasks, persisted.
- [ ] Kill -9 mid-run; restart requeues the task and does not duplicate work.
- [ ] Spending tool creates an approval and blocks only its own task.
- [ ] Watchdog throttles under a simulated low-memory sample and recovers.
- [ ] `node --test` green; no network calls in tests.

## Stage 3 — Dashboard and one-command start

Scope: `src/dashboard/` (overview, tasks, agents, approvals, integrations stub,
logs, settings), JSON API, CSRF, resource gauge, activity feed.
Start: `start.bat`, `make start`, `scripts/start.mjs` (budget-aware heap cap,
low priority, restart on crash with backoff).

Acceptance
- [ ] `start.bat` on a clean checkout reaches a working dashboard at
      http://127.0.0.1:4319 with one command.
- [ ] RAM gauge stays under the cap during the demo; state is visible.
- [ ] Approvals can be approved/rejected from the UI and unblock the task.
- [ ] Screenshots captured into `docs/shots/`.

## Stage 4 — Engineer and Marketer

Scope: site builder (templated, dependency-free static site), local hosting at
`/sites/<slug>/`, optional free-tier deploy adapters, content generation, post
drafts, deployment verification.

Acceptance
- [ ] Engineer turns a task into a working site with copy, served on localhost.
- [ ] Marketer produces launch content and queues posts behind caps.
- [ ] Deploy adapters are exercised against a local fake HTTP server in tests.
- [ ] A paid hosting feature produces an approval, never a purchase.

## Stage 5 — Gmail and social integrations

Scope: OAuth 2.0 flows with loopback redirect and PKCE where required, encrypted
token store, refresh, Gmail read/triage/reply, X and LinkedIn publishing,
Instagram behind the public-image constraint, rate governor, dedupe ledger,
integration wizard + "test connection".

Acceptance
- [ ] Wizard completes a real OAuth flow when credentials are present.
- [ ] Token refresh happens before expiry; revoked tokens mark disconnected.
- [ ] Sending is capped, deduped, and reply-only-in-thread by default.
- [ ] Every integration failure is actionable in the dashboard.

## Stage 6 — Self-scaling loop

Scope: metrics snapshots, Analyst review task, goal satisfaction judgement, CEO
next-goal + plan version bump, scaling policy (what "scale" means without
spending money: more channels, more content, more pages, better conversion),
guardrails that stop runaway task creation.

Acceptance
- [ ] Goal met -> review -> next goal -> new tasks, automatically.
- [ ] Task creation is bounded per cycle (no explosion) and audited.
- [ ] Plan versions are retained so the operator can see the trajectory.

## Cross-cutting test strategy

| Layer | How |
| --- | --- |
| Unit | pure functions: config budget maths, watchdog state machine, queue transitions, guard decisions, MIME builder, redaction |
| Integration | real SQLite in a temp dir, fake LLM, fake fetch: full tick + claim + approve + resume flows |
| Contract | tool JSON schemas validated against the tool registry; API responses against documented shapes |
| Live (opt-in) | `npm run test:live` hits DeepSeek only when a key is present, never in CI |

No test may touch the network, the operator's inbox, or a real platform account.

## Resource budget for the app itself

Measured target on the 15.65 GB dev laptop: idle RSS < 120 MB, one agent run
< 220 MB, peak under demo < 400 MB — far inside the 6.26 GB cap. Builds are
serialised; the heap cap is enforced from the computed budget.

## Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| `node:sqlite` is experimental and may change | Single thin data layer; it is the same primitive rea uses; pinning Node >= 22.18 documented |
| Model returns malformed JSON | schema validation + one repair attempt + visible failure |
| Runaway token cost | per-run token budget, per-task step cap, daily spend counter, dashboard cost |
| OAuth apps need review for some scopes | documented per provider; app works locally in testing mode |
| Platform ToS / anti-spam | caps, dedupe, reply-only default, no bulk; documented refusal paths |
| Windows process behaviour | no native deps, no signals needed (leases), child processes with timeouts |
