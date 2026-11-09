# Decision log

Newest first. Each decision records the context, the choice, and what it costs.
If a decision is reversed, add a new entry rather than editing history.

---

## D-019 — Drop X; post only on free channels; cap daily tokens

**Context.** The operator asked to remove X and keep running costs minimal.
**Choice.** Removed X entirely. Added Facebook Page, Bluesky and Telegram, all free. Added a persistent daily token budget that parks work instead of failing it.
**Cost.** No reach on X. Bluesky and Telegram credentials live in `.env` (not the encrypted token store) because they are static keys, not OAuth tokens.

---

## D-018 - Cost-quiet hours are enforced in code, not by hoping

**Context.** The operator forbids DeepSeek requests between 00:30-04:30 and
05:30-10:30 UTC. Those windows bracket DeepSeek's peak-price periods, so the
rule is a billing constraint, and a single accidental call at 02:00 would break
it.
**Decision.** Windows are configuration (`LLM_QUIET_HOURS`), parsed strictly
(a malformed value stops startup rather than silently disabling a cost rule).
Three enforcement points: the supervisor dispatches nothing inside a window; the
DeepSeek client rejects before any network call as a backstop; a task that hits
the boundary is parked at the first allowed minute with its claim attempt
reversed, so waiting does not consume retries. The rule applies every day, even
though DeepSeek's peak pricing is Mon-Fri only. The dashboard and doctor show the
windows and the resume time.
**Cost.** Up to nine hours a day of deliberately idle model time; in-flight
requests that began before the window are allowed to finish. `LLM_MODE=mock`
makes no API calls, so offline demos and the test suite run at any hour.

---

## D-017 - Progress is measured, not asserted

**Context.** An agent can claim a goal is met. A company that grades its own
homework will "scale" forever without achieving anything.
**Decision.** Goal progress is synced from the newest metric with that goal's
metric name; the Analyst may only complete a goal with evidence; a target that
looks reached queues an immediate review; the CEO sets the next staged goal, and
after two completed goals re-plans with a new plan version. Creation is bounded
(24 goals total, 6 tasks per call, 40 open) so scaling cannot become a runaway.
**Cost.** A goal with no instrumented metric never progresses; the fix is to
give it one, which the prompt and review flow surface.

## D-016 - OAuth: operator-owned apps, loopback where allowed, paste where not

**Context.** User-context APIs need OAuth, but shipping a shared client secret
in an open-source repo is a leak, and LinkedIn requires an HTTPS redirect that a
localhost app cannot honestly provide.
**Decision.** Each operator creates free developer apps and pastes client ids and
secrets into `.env`. The wizard shows the exact redirect URI. Google, X and Meta
use the loopback callback; LinkedIn uses a paste-the-redirect flow. Tokens are
AES-256-GCM encrypted locally, refreshed 2 minutes before expiry, and deleted on
disconnect. The dashboard never receives token material.
**Cost.** A few minutes of console setup per provider, and a 60-day reconnect for
LinkedIn (no refresh token without MDP approval), plus weekly reconnects for
Gmail while the Google app is in Testing mode. Both are surfaced in the UI.

---

## D-015 - Deploy targets: local first, Netlify second, GitHub Pages rejected

**Context.** The product site needs a free host. GitHub Pages terms prohibit
commercial use, and Cloudflare Pages' direct-upload REST fields are not
documented well enough to ship unverified.
**Decision.** The app serves company sites itself at `/sites/<slug>/` (a real
deployment, zero credentials) and implements the Netlify free-plan API
(create site, upload zip) behind `NETLIFY_AUTH_TOKEN`. Netlify is exercised in
tests against a fake server. Cloudflare Pages and GitHub Pages are documented
TODOs, not half-built adapters.
**Cost.** Remote deploys require one token; the default demo is localhost-only.

---

## D-013 - X posting is a money action, so it goes through the approval queue

**Context.** As of the researched docs, X is pay-per-use: roughly $0.015 per
text post and $0.20 per post containing a URL, with no free tier. Posting is
therefore spending, even though it looks like marketing.
**Decision.** `social.post` for X declares `cost: money` with the per-post
estimate; the guard files an approval before anything is sent. LinkedIn and
Instagram publish at no API cost and are gated only by their connection state.
**Cost.** X requires a human approval per post (or per approved batch) unless
the operator accepts a delegated budget later. That friction is correct given
the hard rule.

## D-014 - Model ids follow the current DeepSeek lineup

**Context.** Current DeepSeek docs list `deepseek-flash` and `deepseek-v4-pro`;
`deepseek-chat`/`deepseek-reasoner` are not listed and are unusable as defaults.
**Decision.** Default `LLM_MODEL=deepseek-flash`; `LLM_MODEL_STRATEGY` is
configurable so the operator can spend more on the CEO/Analyst if they want.
DeepSeek is pay-as-you-go with no free tier; a 402 is surfaced as a clear,
non-retryable error rather than a silent loop.
**Cost.** Inference is the operator's configured backend spend, not an
agent-initiated purchase, so it is not routed through the money gate; that
assumption is stated in the README and settings.

---

## D-012 - Instagram is documented-blocked for a local-only app

**Context.** Instagram content publishing requires a publicly reachable image
URL. A laptop on a home network cannot host one without a tunnel or paid host.
**Decision.** Implement the client and the posting flow behind a
`publicImageBaseUrl` setting. If unset, the tool returns a structured
`configuration_required` result and the dashboard explains the constraint.
Never fake a publish. **Cost.** Instagram is the weakest integration in v1;
documented as such in the README and dashboard.

## D-011 — OAuth client credentials come from the operator, not a bundled app

**Context.** Shipping one OAuth client id/secret in an open-source repo is a
secret leak and a rate-limit disaster.
**Decision.** Each operator creates their own free developer apps. The dashboard
wizard links to the exact console pages and shows which redirect URI to paste,
derived from `HOST`/`PORT`. Tokens are stored encrypted in
`data/secrets/oauth.json`. **Cost.** A 10-minute setup per provider; clearly
documented in README step 4 and the wizard.

## D-010 — Local static hosting is the default "deploy"

**Context.** The success criterion is a working product site on a free host.
Real remote deploys need tokens the build environment must not assume.
**Decision.** The Engineer always produces a self-contained static site under
`workspace/sites/<slug>/`, served by the app at `/sites/<slug>/` — a genuine
deployment to a genuine HTTP server, linkable from the dashboard. Remote
free-tier providers (GitHub Pages, Cloudflare Pages, Netlify) are adapters that
activate when the operator supplies tokens; paid features route to the money
gate. **Cost.** "Deployed" means locally until tokens exist; we say so plainly.

## D-009 — Task leases rather than a daemon lock

**Context.** Crashes and restarts must not strand work or duplicate it.
**Decision.** Tasks are claimed inside `BEGIN IMMEDIATE` with a
`lease_until` timestamp renewed each agent step. The supervisor requeues expired
leases on every tick, so recovery needs no signal handlers. **Cost.** A task can
run twice if a step exceeds the lease; side effects are protected by the action
ledger's dedupe keys.

## D-008 — Spending is not a tool that can execute

**Context.** Prompt-level instructions ("do not spend money") are not a safety
gate; models drift.
**Decision.** Tools whose declaration carries `cost: money` are routed through
`SpendGuard`, which either returns an `approval_required` result or, with a
single-use token bound to an approved request, permits exactly one execution.
`ALLOW_SPEND` does not bypass the hard limit. **Cost.** Agents cannot "just
try" a paid API tier; they spend a step waiting for a human.

## D-007 — Encrypt the token store, do not rely on file permissions alone

**Context.** Windows ACLs are not reliably configured by a Node app, and the
repo may be copied.
**Decision.** OAuth tokens are AES-256-GCM encrypted with a key generated at
first run into `data/secrets/key` (gitignored). The dashboard never returns
token material. **Cost.** Losing `data/secrets/key` means re-running the OAuth
wizard; stated in README troubleshooting.

## D-006 — One process, in-process agents, semaphore concurrency

**Context.** "Max 2 agents, never freeze the laptop." Per-agent OS processes
cost ~40-80 MB each and complicate supervision on Windows.
**Decision.** Agents are async functions in the orchestrator process; LLM work is
I/O-bound. Real OS child processes are used only for shell/build work, capped at
one at a time, killed on timeout, spawned at below-normal priority. Heap is
capped at the computed budget. **Cost.** A blocking bug inside a tool affects
the whole app; therefore tools have hard timeouts and bounded I/O.

## D-005 — Zero runtime dependencies

**Context.** The laptop, RAM cap and the need to run with one command on
Windows. Better-sqlite3 and PnP need native toolchains; frameworks add RSS.
**Decision.** `node:sqlite`, `node:http`, global `fetch`, `node:test`, and
Node's native TypeScript type stripping (no build step). package.json has empty
dependencies. **Cost.** Experimental `node:sqlite` warning on stderr; no ORM;
we hand-write small, reviewed SQL.

## D-004 — DeepSeek via its OpenAI-compatible API, configurable base URL

**Context.** The harness (DSH) runs DeepSeek, but OpenPolsia must be a
standalone, reproducible app.
**Decision.** Default `LLM_BASE_URL=https://api.deepseek.com` with
`DEEPSEEK_API_KEY` from `.env`; any OpenAI-compatible gateway (including a
local one) can be substituted by changing the URL. A deterministic MockProvider
serves tests and offline demos. **Cost.** The operator must supply a key; there
is no hidden fallback that pretends to think.

## D-003 — Build on rea's primitives, not on its product surface

**Context.** rea (MIT) is a reverse-engineering MCP/CLI server: strong
infrastructure (node:sqlite provider, owned-process supervision, bounded output,
error contracts, layering) and no product layer (no agent loop, queue,
approvals, dashboard, OAuth).
**Decision.** Keep `rea-base/` as the upstream reference (not committed; see
D-002). Adapt the genuinely reusable primitives into `vendor/rea/` with MIT
attribution, and follow its architectural discipline. Build the business layer
ourselves. **Cost.** ~15% of the codebase is adapted rather than imported; the
alternative was pulling a 1000-package build into a RAM-capped laptop app.

## D-002 — rea-base is vendored-outside-git, referenced by script

**Context.** The clone is ~8k files with native binaries and symlinked
node_modules; committing it bloats the repo and breaks Windows clones.
**Decision.** `rea-base/` is gitignored; `scripts/bootstrap-rea.mjs` clones it
when someone wants to inspect or update the base. The app does not need it at
runtime. **Cost.** Reviewers must run one optional script to see the upstream;
the analysis doc and vendor attribution make the lineage auditable.

## D-001 — Approval policy for the build process

**Context.** The operator set the harness to "never ask for approval" and
instructed: do not ask questions unless blocked.
**Decision.** Make reasonable choices, record them here, mark anything
unfinished as TODO, and never simulate a capability that is not implemented.
**Cost.** Some product choices (naming, visual style, default cadences) are
mine; each is easy to change in one place.
