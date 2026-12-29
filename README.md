# OpenPolsia

Type one business idea. AI agents plan it, build a page and draft posts, and ask before spending. **[See what it does and get it](https://akshat-apps.vercel.app/openpolsia)**

**A local agent company that cannot spend your money without asking. The check is code, not a prompt.**

[![ci](https://github.com/Akshat-Agrawal18/openpolsia/actions/workflows/ci.yml/badge.svg)](https://github.com/Akshat-Agrawal18/openpolsia/actions/workflows/ci.yml)

Type one business idea. CEO, engineer, marketer, ops and analyst agents plan it, build a site, draft the launch posts and review the numbers. It is one Node process and one SQLite file, with zero npm dependencies. MIT licensed. Model tokens on your own API key are the one cost outside the approval gate; a daily token cap limits them.

![A typed idea becomes a company plan, a money question and a product site](docs/shots/demo.gif)

## Install (no setup)

1. Download one file from [the latest release](https://github.com/Akshat-Agrawal18/openpolsia/releases/latest): **[Windows](https://github.com/Akshat-Agrawal18/openpolsia/releases/latest/download/OpenPolsia-Setup.exe)** · **[Mac (Apple chip)](https://github.com/Akshat-Agrawal18/openpolsia/releases/latest/download/OpenPolsia-mac-apple-silicon.dmg)** · [Mac (Intel)](https://github.com/Akshat-Agrawal18/openpolsia/releases/latest/download/OpenPolsia-mac-intel.dmg) · [Linux](https://github.com/Akshat-Agrawal18/openpolsia/releases/latest/download/OpenPolsia-linux.deb)
2. Double-click it. On a Mac, drag OpenPolsia to Applications.
3. Open **OpenPolsia**. Your web browser shows it. Type your idea.

The first time, your computer may warn you because the app has no paid certificate. Windows: **More info**, then **Run anyway**. Mac: **System Settings → Privacy & Security → Open Anyway**. It starts in a free offline demo; add a model key on the screen for real work.

## Counting users

Once a day this app sends a random number so its maker can count users, with the kind of computer (Windows, Mac or Linux). Nothing else: no ideas, keys, names or files. It sends nothing until you have seen the notice on the screen, and nothing in the offline demo. Turn it off under **Grown-ups → This computer**, or set `DO_NOT_TRACK=1`.

## Run from the code

Try it without an API key (Node 22.18+ and git):

```sh
git clone https://github.com/Akshat-Agrawal18/openpolsia
cd openpolsia
npm run demo
```

Open http://127.0.0.1:4319 and type an idea. The demo uses an offline mock model that fills in templates. It shows the loop, not the quality of the output; for real work, add a key for any provider in [Model providers](#model-providers). The recording above is that demo with the waiting trimmed.

This is an independent project, not affiliated with Polsia.ai or with [janwilmake/openpolsia](https://github.com/janwilmake/openpolsia), a hosted service that runs through Claude.

---

## What it does

1. You type one idea in plain English on the local dashboard. That is the only input.
2. A **CEO** agent turns it into a company plan: positioning, product, market, and 1-3 measurable goals with milestones.
3. Specialist agents execute the plan without being told each step:
   - **Engineer** builds a self-contained product site, verifies it over HTTP, and deploys it (local host by default, Netlify free plan when a token is present).
   - **Marketer** writes launch copy and publishes within strict daily caps.
   - **Ops** reads, triages and replies to Gmail inside existing threads.
   - **Analyst** snapshots metrics, judges whether a goal is actually met, and recommends the next experiment.
4. It keeps going across restarts: SQLite state, a leased task queue, lease recovery, and a supervisor loop that resumes where it stopped.
5. When a goal is met, the CEO sets the next goal and, after two completed goals, re-plans with a new plan version. It keeps scaling.
6. Everything is visible in a local dashboard: activity feed, task board, metrics, logs, sites, and a pending-approvals inbox.

## The four guarantees

**Money gate.** Any action that spends money, commits to spending it, or adds a paid plan, domain, ad, API tier or subscription cannot run. It becomes an approval request with the cost, the reason and the free alternatives, and **only that task pauses**; everything else keeps working. Approving unblocks the task exactly once. The guard is code, not a prompt: a spending tool cannot reach its handler without a consumed, task-bound, kind-bound, cost-bounded approval.

**Resource watchdog.** The RAM budget is computed at startup: 40% of system RAM, with a 4 GB reserve, and it never demands more free RAM than the machine had when it started. The process runs with a V8 heap cap, one agent at a time by default (configurable), one build at a time, bounded tool output, and a watchdog that samples RSS, free RAM and CPU every few seconds. It throttles on pressure and resumes after three good samples. On the 15.65 GB development laptop the app idled at **~80 MB RSS** against a ~4.5 GB budget.

**Secrets.** Nothing is hardcoded. Configuration lives in `.env` (gitignored). OAuth tokens are AES-256-GCM encrypted in `data/secrets/` with a locally generated key; they never leave the machine and never reach the browser. Logs and events are redacted before they are written.

**No spam.** Daily send/post caps, a minimum interval between actions, one recipient per reply, replies only inside existing threads, deterministic de-duplication of any post or email that was already sent, and no bulk outreach. X is not supported: it bills per post, so OpenPolsia only publishes on free channels.

---

## Cost-quiet hours

With DeepSeek (the default provider), no request may **start** between **00:30–04:30** and **05:30–10:30 UTC**, every day. Those windows bracket DeepSeek's peak-price periods (01:00–04:00 and 06:00–10:00 UTC), so this is a billing rule as much as a scheduling one. Change it with `LLM_QUIET_HOURS` (comma-separated `HH:MM-HH:MM` UTC; empty or `off` disables it).

It is enforced in three layers:

1. **The supervisor does not dispatch.** Inside a window it still samples resources and recovers expired leases, but starts no agent, runs no cadence and enqueues no new work.
2. **The model client refuses.** `DeepSeekProvider` checks the window before every request and throws a distinct `LlmQuietHoursError`, so no code path — manual "run now", a resume after approval, a bug — can slip a request through.
3. **Work is parked, not failed.** A task that hits the boundary is requeued for the first allowed minute and its claim attempt is reversed, so waiting until 04:30 never consumes a retry or ends a task.

The dashboard says **"Your team is napping until ..."** with the resume time, and the diary under Grown-ups explains why; `doctor` prints the windows and whether they are open right now. Tasks, approvals and state are untouched and resume automatically.

Two honest details: a request that started just before a window opened is allowed to finish, and the rule applies **every day** even though DeepSeek's peak pricing is Mon–Fri only. The offline mock provider makes no API calls, so demos and tests ignore the schedule.

## Quick start (5 steps)

1. **Install Node 22.18+** (tested on 24.14). Nothing else: no Docker, no database server, no build step, and **no npm install** — the app has zero runtime dependencies.
2. **Create your config:**
   - Windows: `copy .env.example .env`
   - macOS/Linux: `cp .env.example .env`
   Then add your DeepSeek key: `DEEPSEEK_API_KEY=...`, or leave it empty and pick a provider on the first screen of the dashboard.
   No key yet? Run `npm run demo` to explore the loop with the deterministic offline provider. It is clearly labelled in the dashboard and never pretends to reason. Before switching to a real key, delete `data/` and `workspace/` to clear the demo company.
3. **Start everything with one command:**
   - Windows: `start.bat`
   - macOS/Linux: `make start`
   (both call `scripts/start.mjs`, which computes the RAM budget, caps the heap, lowers process priority on Windows, and restarts on crash)
4. **Open http://127.0.0.1:4319**, pick a brain if asked, type your idea, press **Start the company**.
5. **Optional:** open **Connect** and connect Gmail, a Facebook Page (+ Instagram) or LinkedIn with the built-in OAuth wizard, and add Bluesky / Telegram keys to `.env`. Add a `NETLIFY_AUTH_TOKEN` if you want public deploys.

`npm start` is the same as `make start`. `node src/main.ts doctor` prints the budget, the model status and which integration credentials are present. `node src/main.ts run-once` runs the queue to completion headlessly.

## The dashboard

It is made so that a child can use it: one question per screen, big buttons, plain words, and a button that reads the screen aloud with a voice installed on the computer.

| Home | Money |
| --- | --- |
| ![Home](docs/shots/dashboard-overview.png) | ![Money](docs/shots/dashboard-approvals.png) |
| Five team members show who is working, resting or waiting for you, with one sentence that says what is happening. Then your goals and what just happened. | Each spending request with its cost, the free alternatives, and Yes or No. Yes asks once more before anything is approved. |

| Connect | Grown-ups |
| --- | --- |
| ![Connect](docs/shots/dashboard-integrations.png) | ![Jobs](docs/shots/dashboard-tasks.png) |
| Gmail, LinkedIn, and Facebook with Instagram. Setup steps, redirect URI, scopes and caveats sit behind "Grown-up setup". | The job list with run-now, pause and retry, the diary, the plan and team memory, memory and safety rules, and logs. |

**Our work** previews your website (scripts switched off in the preview) and opens each draft. The **brain** button at the top switches AI provider while the app runs.

The Engineer's output is a real page, served by the same local server at `/sites/<slug>/`:

![Generated product site](docs/shots/site-demo.png)

Screenshots above were produced in `LLM_MODE=mock` so they are reproducible without spending a token; the header says "Pretend brain" to show it.

## Use it from your phone

There is an Android app. Everything keeps running on your laptop, and the phone reaches it over your own private Tailscale network. [How to set it up](phone/README.md).

## How it works

    idea ──► CEO plan ──► goals ──► decomposition ──► specialist tasks
                     ▲                                      │
                     │                                      ▼
              review / re-plan ◄── metrics ◄── agent runs (bounded tool loop)
                     ▲                                      │
                     └──────────── supervisor tick ◄────────┘

- One supervisor timer per process. Each tick samples resources, recovers expired task leases, does cadence work (plan, decompose, review, verify site, inbox poll) and dispatches up to the concurrency ceiling.
- Tasks are claimed inside a `BEGIN IMMEDIATE` transaction with a lease; every model turn renews the lease. A crash simply lets the lease expire and the task is requeued, so recovery needs no signal handling.
- Every agent run is a bounded tool loop: a step cap, a token budget, a wall-clock deadline, a strict final JSON report, and one repair attempt.
- External side effects (email sent, post published, deployment) go through an action ledger with a deterministic de-dupe key, so a retried task never sends twice.
- Goal progress comes from measured metrics, not from what an agent claims. A goal is marked met only with evidence, and the CEO then sets the next one.

## Repository layout

    src/core/          config, SQLite, migrations, queue, orchestrator, watchdog,
                       resources, money gate, approvals, LLM client, rate limits, events
    src/agents/        role prompts + the bounded tool-loop runner
    src/tools/         tool registry (role allowlists, money chokepoint) and tools
    src/integrations/  Gmail, Facebook Page, Instagram, LinkedIn, Bluesky, Telegram, deploy, zip, OAuth, token store
    src/dashboard/     dependency-free HTML/CSS/JS
    src/app.ts         loopback HTTP API, CSRF, OAuth callbacks, static hosting
    src/main.ts        serve | doctor | seed | tick | run-once
    tests/             unit + integration, fully offline (53 tests)
    docs/              rea analysis, spec, plan, decisions, integrations research, shots
    rea-base/          upstream base framework clone (not committed; see docs/decisions.md)

## Model providers

DeepSeek is the default. OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, Mistral, xAI, Together AI, Ollama, LM Studio and any other OpenAI-compatible server work too.

Set it in `.env` with `LLM_PROVIDER`, the provider's key and `LLM_MODEL`, or switch while the app runs through `POST /api/llm` (keys sent that way are encrypted under `data/secrets/` and never sent back). Only DeepSeek has a default model; for the others you pick one. The daily token cap applies to every provider, and price per token differs a lot between them. The clients are tested against recorded request shapes, not against each live service.

## How agents write and design

Extra prompt rules go only to the agent that needs them (`src/agents/style.ts`):

- Emails and posts: plain, human writing rules. No invented facts, no claiming to be a person, and code refuses to send text that still has a placeholder such as `[Name]`.
- Product pages: landing-page and copy rules, plus an accent colour picked to suit the subject.
- The engineer: build as little as works, and keep reports short.

To make emails and posts sound like you, put a few lines about how you write in `voice.md` next to this file (gitignored), or point `WRITING_VOICE_FILE` elsewhere.

Credits: the rules are rewritten from ideas in the operator's humanize skill, Anthropic frontend-design (Apache-2.0), Elaya landing-page-design (MIT), VectorLab ux-skills (MIT), no-slop-ui (MIT), [caveman](https://github.com/JuliusBrussee/caveman) (Apache-2.0) and [ponytail](https://github.com/DietrichGebert/ponytail) (MIT).

## Integrations

| Provider | State in the app | What you need | Cost |
| --- | --- | --- | --- |
| Gmail | Read, thread parse, triage (archive/read/star), threaded reply with MIME + base64url | Google Cloud project, Desktop OAuth client | Free under quotas; Testing mode expires refresh tokens weekly |
| Facebook Page | Page feed posts via the Page token resolved at send time, optional link preview | Meta app + a Facebook Page you admin | Free |
| Bluesky | App-password session + `createRecord` post | `BLUESKY_HANDLE`, `BLUESKY_APP_PASSWORD` | Free |
| Telegram | Bot `sendMessage` to your channel | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Free |
| LinkedIn | 3-legged OAuth with code paste, member posts via `/rest/posts` | LinkedIn app with "Share on LinkedIn" | Free; reconnect every 60 days |
| Instagram | Container + publish flow via the linked Page, refuses to run without a public HTTPS image | Same Meta app + IG professional account linked to the Page | Free; needs a public image host |
| Local host | Every built site is served at `/sites/<slug>/` | Nothing | Free |
| Netlify | Create site + zip upload on the free plan | `NETLIFY_AUTH_TOKEN` | Free plan |
| Cloudflare Pages / GitHub Pages | **TODO**, deliberately not half-built: Cloudflare's upload fields are unverified and GitHub Pages terms forbid commercial use | — | — |

The dashboard wizard shows the exact redirect URI to register and the scopes requested. OAuth requires the operator's own free developer apps — shipping a shared client secret in an open-source repo would be a leak.

## Configuration

All settings live in `.env`; every one has a safe default. The important ones:

| Key | Default | Meaning |
| --- | --- | --- |
| `LLM_PROVIDER` | `deepseek` | see [Model providers](#model-providers) |
| `LLM_MODE` | live | `mock` forces the offline demo (labelled) |
| `LLM_MODEL` / `LLM_MODEL_STRATEGY` | `deepseek-flash` on DeepSeek | model for specialists / CEO and Analyst |
| `WRITING_VOICE_FILE` | `voice.md` | your writing voice for emails and posts |
| `PORT` | `4319` | dashboard + API + OAuth callback |
| `RAM_CAP_PERCENT` | `40` | hard ceiling on the app's RAM |
| `FREE_RAM_RESERVE_GB` | `4` | agents pause while free RAM is below this; lower it if the watchdog stays "throttled" |
| `CPU_PAUSE_PERCENT` | `75` | watchdog pauses dispatch above this |
| `MAX_CONCURRENT_AGENTS` | `1` | parallel agents (lowered automatically when RAM is tight) |
| `MAX_AGENT_STEPS` | `8` | tool-loop step cap per task |
| `SPEND_HARD_LIMIT_USD` | `20` | above this, a spend is refused outright, not queued |
| `DAILY_EMAIL_SEND_CAP` / `DAILY_SOCIAL_POST_CAP` | `20` / `5` | anti-spam caps |
| `LLM_QUIET_HOURS` | `00:30-04:30,05:30-10:30` on DeepSeek, off elsewhere | UTC windows in which no model request may start |
| `REVIEW_INTERVAL_HOURS` | `12` | periodic review cadence |

## Testing

    npm test            # node:test cases, no network, no credentials
    npm run test:unit
    npm run test:integration
    node src/main.ts doctor

The suite covers the budget maths, watchdog hysteresis, atomic claims and lease recovery, approval single-use semantics, out-of-policy refusal, the full idea -> plan -> site -> content pipeline, site traversal safety and honest HTTP verification, the Netlify request shape, ZIP structure, encryption and token storage, PKCE, Gmail MIME/threading and parsing, Facebook/Instagram/LinkedIn/Bluesky/Telegram request contracts, the daily token budget, rate caps, goal-met scaling, quiet-hour boundaries (including the exact 00:30/04:30/05:30/10:30 minutes, overnight windows, and "no request while blocked"), scheduling deferral without retry loss, and the HTTP API with CSRF enforcement. Nothing touches a real inbox, account or model.

## Known limits and TODO

- **Cloudflare Pages and GitHub Pages deploys** are not implemented (see the table above). Netlify and the local host are.
- **Instagram** cannot publish without a publicly reachable HTTPS image; the tool refuses rather than fakes it.
- **LinkedIn** has no refresh token without Marketing Developer Platform approval, so the wizard asks you to reconnect every 60 days.
- **Gmail** in Testing mode expires refresh tokens after 7 days; the dashboard surfaces the failure and the fix.
- **X** was removed: it bills per post. Use the free channels instead.
- **Daily LLM budget**: `LLM_DAILY_TOKEN_BUDGET` (default 1.5M tokens/day) parks all agent work until 00:00 UTC once used.
- **A single company per instance.** Multi-company is a schema field away but not exposed.
- **No auth beyond loopback.** The server binds 127.0.0.1, rejects unknown Host headers, and requires a CSRF token for mutations. Do not expose it to a network without adding authentication.
- `node:sqlite` is still flagged experimental by Node; it is the same primitive the rea base framework uses, and it is isolated behind one small data layer.
- The offline mock provider is a template engine for tests and demos, not a model. The dashboard always labels it.

## Relationship to rea

While designing OpenPolsia, the MIT-licensed [rea](https://github.com/morluto/rea) framework was studied; the notes are in [docs/rea-analysis.md](docs/rea-analysis.md). rea is an MCP/CLI reverse-engineering tool server, not an agent runner. OpenPolsia borrows ideas from it on using `node:sqlite`, supervising processes with bounded output and deadlines, reporting errors, setting config limits and organising tests. It does not include or depend on rea's source files. [docs/decisions.md](docs/decisions.md) planned to adapt some of rea into `vendor/rea/`; that folder was never added to this repository. The agents, queue, approvals, dashboard and OAuth are new here.

Other documents: [spec](docs/spec.md), [plan](docs/plan.md), [verified API research](docs/integrations-research.md).

## Licence

MIT © 2026 Akshat Agrawal. See [LICENSE](LICENSE).
