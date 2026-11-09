# rea v6.8.0 — engineering analysis for OpenPolsia

Read-only analysis of `rea-base` (git clone of https://github.com/morluto/rea at package version 6.8.0, MIT). No dependency install, build, or test was run: the checkout has no `node_modules` and no `dist`. Every claim below comes from files opened in this session.

Notation: **observed** means read directly in a file named next to the claim; **inferred** means reasoned from a pattern or from an absence found by search; **measured** means counted with a command in this checkout. Line numbers are from v6.8.0 and will drift upstream.

**Bottom line.** rea is a rigorous, schema-bound tool-execution substrate with unusually strong resource ownership, not an orchestrator. For OpenPolsia the reusable value is in five extraction targets (bounded execution, error/JSON core, SQLite snapshot reads, owned-resource scope, test/boundary tooling); the queue, model layer, approvals, dashboard, scheduler, token store, and messaging are greenfield. Estimated extraction cost is roughly 9-12 engineer-days (author estimate, see section 7). Do not adopt the tool catalog or the provider integrations.

---

## 1. What rea is

rea is a local-only reverse-engineering tool shipped as one TypeScript ESM package that serves two adapters over the same application layer: an MCP server (stdio by default, streamable HTTP only with `--http`) and a one-shot CLI ([cli.ts](rea-base/src/cli.ts)). The MCP surface is a large, schema-bound tool catalog — 160 distinct tool names are declared across the contract modules — that inspects binaries, application bundles, APKs, firmware, packet captures, SQLite snapshots, browsers, and desktop applications. Each successful operation returns an Evidence record (subject + provider identity + parameters + result + locations + limitations + unknowns) instead of a bare answer, and every tool declares a zod input schema, a zod output schema, effects, annotations, and examples in `src/contracts/`. Provider engines (Ghidra, Hopper, IDA, JEB, Kuna, JADX, adb, tshark, sigrok) are optional and brought by the caller; static format readers are bundled.

**What it is not.** It has no agent loop, no planner, no task or job queue, no durable agent state, no LLM client, no model router, no token or cost accounting, no money movement, no approval workflow for actions, no human inbox, no operational dashboard, no scheduler, no OAuth token store, no agent-to-agent messaging, and no multi-tenant or per-user rate-limit governor. The reasoning agent lives outside the process; rea answers MCP calls and exits. The closest thing to orchestration is `guided_workflows`, which only *renders* prompt text (its schema comment says "rendering never executes a workflow", `src/contracts/guidedWorkflowSchemas.ts`).

---

## 2. Runtime and dependency surface (measured)

| Measure | Value | Evidence |
| --- | --- | --- |
| Runtime | Node.js ESM (`"type": "module"`), TypeScript 7.0.2 dev compiler | [package.json](rea-base/package.json) |
| Engines | `^22.23.4 \|\| ^24.22.1 \|\| >=26.12.1`; `.nvmrc` 24.22.1; npm 11.16.0 | [package.json](rea-base/package.json) |
| Source size | 4,070 `.ts` files under `src/`, 38,474,377 bytes (~36.7 MiB) | file count |
| Tests | 2,245 `.ts` files under `tests/` (boundary alone: 1,462 `*.test.ts`) | file count |
| Scripts | 557 files under `scripts/`; 239 npm scripts in one [package.json](rea-base/package.json) | file count |
| Bridges | 39 files under `bridge/` (Python, Java, Swift, C#), shipped in the package | `package.json#files` |
| Dependencies | 42 runtime, 29 dev, 1 optional (`frida`), all exact-pinned | [package.json](rea-base/package.json) |
| CLI framework | `incur@0.6.1`; **no** express/fastify/koa/hono import anywhere in `src/` | grep (0 matches) |
| HTTP | `node:http` only, in the MCP listener and environment server | [serveStreamableHttp.ts](rea-base/src/server/http/serveStreamableHttp.ts) |
| SQLite | `node:sqlite` `DatabaseSync`, exactly 3 files, only in the SQLite adapter | [SqliteDatabaseInspection.ts](rea-base/src/sqlite/SqliteDatabaseInspection.ts) |
| Schema/validation | `zod@4.6.6` used for contracts, config, worker replies, output checks | grep across `src/` |
| MCP | `@modelcontextprotocol/server@2.3.1` (+ `client` for JEB/IDA bridging) | [package.json](rea-base/package.json) |
| Logging | `pino@10.4.0`; no metrics or tracing dependency | [package.json](rea-base/package.json), [logger.ts](rea-base/src/logger.ts) |

**Build steps (no bundler for the runtime).** `npm run build` runs Turbo task `artifacts:skills`; `npm run compile` deletes `dist`, runs `tsc -p tsconfig.build.json` via `scripts/run-typescript.mjs`, records catalog digests and the MCP catalog, then runs `scripts/bundle-runtime.mjs`. [tsconfig.json](rea-base/tsconfig.json) is strict plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `module/moduleResolution: NodeNext`. Turborepo caches only tasks with declared inputs/outputs ([turbo.json](rea-base/turbo.json)), and the compiler identity is part of the cache key.

**Package-size concerns (inferred from `package.json#files` plus measured source).** The published tarball ships `dist`, `skills`, [install.sh](rea-base/install.sh), `licenses`, prebuilt bridge sources, and Windows native artifacts (`native/windows/build/rea-windows-x64.node` is listed even though it is not built in this checkout). `playwright-core`, `@lydell/node-pty`, `@xterm/headless`, `openpgp`, `isomorphic-git`, `graphql`, protobuf/msgpack/cbor codecs, and `evmole` (WASM) are runtime dependencies, with `frida` optional and its install script allow-listed. The engine floor is aggressive (Node 22.23+/24.22+/26.12+), and the SQLite tool additionally needs the native `DatabaseSync.limits` API, documented as Node 24.15+ or 26+ ([docs/index.md](rea-base/docs/index.md), and the refusal text in `SqliteDatabaseInspection.ts`). The engine range and that tool requirement do not match; the README table is the honest source.

---

## 3. Architecture

### 3.1 Layering rules and dependency direction

| Layer | Owns | May import |
| --- | --- | --- |
| `src/domain/` | pure contracts, schemas, selection, Evidence algebra | zod, `node:` builtins only |
| `src/contracts/` | public tool in/out schemas, effects, examples, catalog order | domain |
| `src/application/` | shared CLI/MCP workflows, session/router, evidence ledger | domain, contracts, process, filesystem, artifacts |
| `src/server/`, `src/cli/`, `src/main/` | MCP translation, CLI translation, transport | application, contracts, composition |
| `src/composition/` | the only construction site for providers and capability lifetimes | every adapter |
| `src/<engine>/` | provider adapters (ghidra, hopper, sqlite, browser, …) | domain, process, filesystem |
| `src/process/`, `src/filesystem/`, `src/windows/` | owned processes, private roots, stable reads | domain + native |

The direction is inward and enforced mechanically, not by convention: [module-boundaries.mjs](rea-base/scripts/lib/module-boundaries.mjs) (112 lines) resolves every relative import (including type-only imports and re-exports) and fails when `domain`/`contracts` import another layer, when `application` imports `composition`, when `application`/`server` construct migrated providers, or when `process/capture` and `src/artifacts/javascript` reach adapters. [verify-module-boundaries.mjs](rea-base/scripts/verify-module-boundaries.mjs) runs it over `src/`, and `npm run lint` includes it. A second guard, [architecture-guards.mjs](rea-base/scripts/verify/architecture-guards.mjs), pins narrower invariants (no `localeCompare` in domain, no NUL-joined composite keys, no inline `prlimit` ceilings, no bespoke AST walkers). [capability-composition.md](rea-base/docs/capability-composition.md) states the same rules in prose, and [AGENTS.md](rea-base/AGENTS.md) encodes them for contributors.

[architecture.mermaid](rea-base/docs/architecture/architecture.mermaid) is the readable map: CLI and MCP adapters converge on `src/application/`, providers are wired in `src/composition/`, and process/filesystem ownership sits below every adapter. Composition is split into static declarations ([capabilityDeclarations.ts](rea-base/src/composition/capabilityDeclarations.ts), safe to read without loading schemas) and runtime bindings ([capabilityServices.ts](rea-base/src/composition/capabilityServices.ts), constructed only when the MCP runtime needs them). This is why MCP startup can advertise 160 tool schemas without loading Ghidra or Playwright.

### 3.2 How MCP tools are registered and validated

1. Each tool is declared once as a `ToolContract` in `src/contracts/**/*ToolContracts.ts`: name,
   title, description, kind, zod `inputSchema` and `outputSchema`, `effects`, derived annotations, `returnsTargetContent`, and examples ([toolContractTypes.ts](rea-base/src/contracts/toolContractTypes.ts)).
2. All contracts are concatenated into one ordered `TOOL_CONTRACTS` array in
   [toolContracts.ts](rea-base/src/contracts/toolContracts.ts); `toolContract(name)` returns the exact literal type and throws on a missing name. Registration families are typed maps, so a handler cannot bind to an undeclared contract without a type error ([capability-composition.md](rea-base/docs/capability-composition.md)).
3. `registerXTool(s)` in `src/server/` binds a service to that contract through
   `createEvidenceToolHandler` -> `runEvidenceToolOperation` ([contractToolHandler.ts](rea-base/src/server/contractToolHandler.ts)): optional-provider refusal, admission, logging, execution with `signal` and `progress`, then Evidence recording and delivery. [registerSqliteTools.ts](rea-base/src/server/registerSqliteTools.ts) is a minimal example.
4. `EvidenceMcpServerCore.registerTool` ([EvidenceMcpServerCore.ts](rea-base/src/server/EvidenceMcpServerCore.ts)) adds the
   server-wide policy: optional compact advertised input schema, captured input validation, output-schema profile, family gating (`registered.disable()` for out-of-scope families), an `AsyncLocalStorage` settings scope per accepted operation, and catalog identity digests.
5. Delivery is budgeted: `ToolResultDelivery` ([ToolResultDelivery.ts](rea-base/src/server/ToolResultDelivery.ts)) subtracts a
   1 KiB envelope from the configured maximum response bytes, re-encodes, and — when a complete response does not fit — returns a typed refusal with a continuation hint rather than a truncated success. `ErrorEvidenceTransport` retains oversized error Evidence so a transport refusal does not erase the analysis.

Validation is deliberately doubled: the MCP SDK/JSON Schema validates the wire shape, and the handler (or retained-summary wrapper) re-parses with the canonical zod schema so `detail`/`view` can be stripped before the provider sees them. Output is re-parsed by its owner — for SQLite, `SqliteDatabaseService.inspect` compares the parsed report back against the caller selection and fails with `AnalysisOutputError` if identity, table, row limit, or worker budget changed ([SqliteDatabaseService.ts](rea-base/src/application/sqlite/SqliteDatabaseService.ts)). Contracts, not catalog order, select handlers and schemas.

### 3.3 Error contract

Expected failures use `Result<T, E>` ([result.ts](rea-base/src/domain/result.ts)); exceptions are reserved for violations of internal assumptions. `AnalysisError` ([analysisErrorBase.ts](rea-base/src/domain/analysisErrorBase.ts)) is an abstract base with a fixed 27-tag union (input, access denied, artifact changed, output, capability unavailable, unsupported target, cancelled, timeout, resource constraint, provider selection/adapter, browser, artifact/process-capture, evidence integrity/file, unknown registry, Hopper variants, configuration, no-binary-open, binary-target). One base class carries: `operation`, frozen `diagnostics` (JSON only, `structuredClone`d), `capturedOutput`, `cleanup`/cleanup dependencies, `partialObservation`, an optional `limit`, and remediation text distinct from the message.

`projectAnalysisError` ([analysisErrorProjection.ts](rea-base/src/domain/analysisErrorProjection.ts)) converts any typed failure into an exhaustive, secret-safe projection: stable tag, category, user message, remediation action, details, secondary failures, and retained partial observations. It takes a caller lifetime (`continuing` for MCP, `invocation` for one-shot CLI) because a remediation that says "update the setting on this connection" is false after the CLI process has closed. Provider boundaries map raw causes once: [SqliteDatabaseFailures.ts](rea-base/src/sqlite/SqliteDatabaseFailures.ts) maps `OwnedCommandFailure` reasons (timeout/cancelled/output-limit/process), `EBUSY` (Windows sharing violation) to a retryable capability-unavailable error that names the busy file-set member, `EACCES` to access denied, and everything else to `ProviderAdapterError` with phase diagnostics. Cleanup failures compose (`ProviderCleanupError` plus `bindCleanupDependencies`) instead of replacing the primary cause. The result schema is generated into [error-contract.schema.json](rea-base/docs/error-contract.schema.json); `npm run docs:check` verifies it, and the authored classification inventory in [user-visible-errors.csv](rea-base/docs/user-visible-errors.csv) is checked as documentation.

### 3.4 Configuration resolution

Launch configuration is parsed once at the boundary. [environment.ts](rea-base/src/config/environment.ts) declares a zod object over `REA_*` variables with named defaults imported from domain constant owners, absolute path refinements, and cross-field rules in `parseEnvironment` (for example, a Ghidra checkpoint directory cannot be combined with project/seed/language overrides; a compiler spec requires a language id). `parseEnvironment` returns `Result<Environment, ConfigurationError>`; an invalid value is a typed failure that names the setting and the constraint and never falls back to a default. `parseConfig` ([parseConfig.ts](rea-base/src/config/parseConfig.ts)) then composes `AppConfig`, including Hopper launcher discovery and policy objects that carry both the value and its source (`setting` vs `default`).

Runtime-adjustable budgets are a separate owner: `AnalysisSettings` ([AnalysisSettings.ts](rea-base/src/application/AnalysisSettings.ts)) holds launch defaults plus immutable override revisions, and `run()` installs an accepted-operation snapshot in `AsyncLocalStorage`, so an operation that was admitted before an update keeps its revision. The design rationale, naming rules (named constant + unit, floor/maximum, application point, restart requirement) and the fixed-vs-configurable distinction are documented in [limits-and-recovery.md](rea-base/docs/design/limits-and-recovery.md).

### 3.5 Process supervision, timeouts, cancellation

There are two supervised execution paths. Short commands use [ExecFileOutput.ts](rea-base/src/process/ExecFileOutput.ts): shell-free `spawn`/`execFile`, byte-bounded capture, a `stopSignal` mode that only settles after the pipes close, a 5 s stop grace before `SIGKILL`, and spawn-errno classification (`EAGAIN/EMFILE/ENFILE/ENOMEM` are host-capacity failures, not command failures). Long-lived provider processes use `OwnedCommand.runOwnedCommand` plus `ProviderProcessSupervisor` ([OwnedCommand.ts](rea-base/src/process/OwnedCommand.ts), [ProviderProcess.ts](rea-base/src/process/ProviderProcess.ts)): `timeoutMs | null`, `diagnosticBytes`, stdin mode, optional stdout sink, optional `acceptNonZeroExit`, completion observation before awaiting cleanup, and a `retainCleanup` callback so an unresolved process tree stays owned and retryable.

Deadlines are absolute, not per-phase: `ProviderStartupDeadline` ([ProviderDeadline.ts](rea-base/src/process/ProviderDeadline.ts)) records `performance.now() + timeoutMs`, exposes a composite abort signal for caller cancellation or timeout, reports `remainingMs()`, and re-arms its timer if a timer fires early. `waitForAbortable` ([AbortablePromise.ts](rea-base/src/process/AbortablePromise.ts)) races any promise against the signal without assuming the producer observes cancellation, and always removes its listener. On interruption, `OwnedCommand` classifies the first real cause (cancelled, timeout, output limit, or process failure observed before interruption) so a kill does not rewrite a failure that already happened; cleanup failure is then composed as a cleanup error with the retained owner.

Ownership is a first-class concept. `ProcessOwnership*` records run ids, process groups, and platform identity observations; cleanup proves the group is gone before reporting it released, and the codebase repeatedly states that a PID plus executable path does not establish ownership after exit or reuse ([AGENTS.md](rea-base/AGENTS.md), [ProcessOwnership.ts](rea-base/src/process/ProcessOwnership.ts)). Linux producers are wrapped with `prlimit` soft=hard ceilings from one owner ([LinuxResourceLimits.ts](rea-base/src/process/LinuxResourceLimits.ts) clamps against `/proc/self/limits` before spawn); Windows uses Job Objects and a native DACL addon ([WindowsOwnedProcess.ts](rea-base/src/windows/WindowsOwnedProcess.ts), [process.cc](rea-base/native/windows/src/process.cc)). Cancellation flows from `context.mcpReq.signal` through `ExecutionOptions.signal` into provider workers; the SQLite worker additionally strips ambient `NODE_OPTIONS` and runs with `--max-old-space-size=256`.

### 3.6 SQLite provider design

This is the most directly reusable subsystem for a business orchestrator. Its invariants:

- **The source is never opened by SQLite.** `captureSqliteDatabaseSnapshot`
  ([SqliteDatabaseSnapshot.ts](rea-base/src/sqlite/SqliteDatabaseSnapshot.ts)) reads the database and its `-wal` sibling into a private runtime root, verifies the file set is stable before and after with BigInt stat identity, rejects an active rollback journal, and caps the combined input at 256 MiB.
- **The worker owns one private connection.** `SqliteDatabaseWorkerExecution.ts` writes
  `request.json` and expects `reply.json` (both `wx`, mode 0600) in the private root, launches `node --max-old-space-size=256` under `runOwnedCommand`, and reads the reply as a bounded stable artifact. `SqliteDatabaseInspection.ts` opens the snapshot with `readOnly: true`, `allowExtension: false`, `readBigInts`, double-quoted string literals off, `timeout: 0` (no busy wait — the file is private), and `limits.length`/`limits.sqlLength` at 16 MiB, then sets `trusted_schema=OFF`, `query_only=ON`, `mmap_size=0`, `cell_size_check=ON` inside a transaction.
- **Limits are explicit and layered** ([SqliteDatabaseLimits.ts](rea-base/src/sqlite/SqliteDatabaseLimits.ts)): 2 concurrent
  inspections, 256 MiB combined input, 16 MiB complete JSON reply, 1 MiB diagnostics, 256 MiB JS heap for the worker, and a caller-selectable `worker_timeout_ms` (30 s default, 2^31-1 max) enforced by the parent.
- **No caller SQL.** Identifiers are quoted, only ordinary tables are read, row order is
  discovered (rowid alias or primary key/collation) before an offset is allowed, and row paging publishes `next_row_offset` only when the order is stated. `OutputBudget` charges encoded bytes before decoding/projection, so a row cannot be materialized past the reply budget.
- **Cleanup is retryable.** `SqliteDatabaseProvider.close()` joins in-flight inspections, closes
  the artifact scope, then retries retained worker/root owners; a failed cleanup is a typed `ProviderCleanupError` with the exact resources, never a silent success.

Busy handling is scoped to the source read: a Windows `EBUSY` (another process holds the database without read sharing) becomes a retryable `AnalysisCapabilityUnavailableError` naming the busy file (database, `-wal`, or `-journal`), while an active journal is an input error with a remedy (offline export). The provider also documents what it does not do: no deleted-record recovery, no uncommitted WAL tail, no encrypted databases, no full integrity verification (`limitations` array in `SqliteDatabaseInspection.ts`).

### 3.7 CLI UX

The executable is [rea.mjs](rea-base/scripts/rea.mjs), a dispatcher that decides `mcp`, `mcp --http`, `mcp doctor`, or one-shot CLI *before* importing the CLI framework, so MCP stdio startup does not pay for CLI parsing. One-shot commands are registered through `incur` ([cli.ts](rea-base/src/cli.ts)) with shared application workflows. Output defaults to TOON on a terminal; `--json`, `--jsonl`, `--yaml`, `--format md|csv|tsv`, `--filter-output`, `--full-output`, `--token-limit`/`--token-offset` (tokenx estimation, [tokenWindow.ts](rea-base/src/cli/tokenWindow.ts)), `--evidence_output`, and `--timings` are global flags. Exit status is contractual: 0 completed (partial evidence allowed), 1 could not complete, 128+N for signals; long-running `mcp --http` exits 130/143 after cleanup ([cli.md](rea-base/docs/getting-started/cli.md)). A closed pipe exits 141 without a spurious failure; CLI resources are closed on both the success and dispatch-failure paths. Setup is the only interactive approval point ([interactiveSetup.ts](rea-base/src/cli/interactiveSetup.ts) uses a confirm prompt over planned file changes, with backups), which is a configuration gate, not a runtime action approval.

### 3.8 Test lanes

[test-projects.mjs](rea-base/scripts/lib/test-projects.mjs) is the single owner of test-file-to-project mapping. There are twelve Vitest projects in two groups. Source lanes (no build): `domain`, `services`, `adapters`, `composition`, `conformance`, `evaluation`. Built lanes (against `dist`): `boundary`, `cli-boundary`, `process-boundary`, `mcp-boundary`, `acceptance`, `process-global`. A test file is owned by exactly one project, and `projectForTest()` throws on zero or multiple owners. [vitest.config.ts](rea-base/vitest.config.ts) then gives each project a runtime policy: threads with shared module graph for pure/composition/mcp lanes, forks for boundary/acceptance/process lanes, `maxWorkers = min(2, availableParallelism())`, `fileParallelism: false` for process-boundary, a 512 MiB heap for cli-boundary, a custom runner ([processOwnershipRunner.ts](rea-base/tests/processOwnershipRunner.ts)) that cleans owned process families, an optional history-based sequencer, and coverage thresholds (65/60/60/68 globally, 80 for domain, 85 for contracts).

The split is semantic, not cosmetic: source lanes test pure logic and workflow seams; boundary lanes exercise public CLI/MCP behavior against the built runtime; `process-global` exists for file mocks and process-global state; conformance lanes use recording providers to check contract cases. Real-toolchain verification (Hopper, Ghidra, IDA, JEB, adb, tshark, sigrok, Playwright, Frida) lives in ~40 `verify:*` scripts, deliberately outside the default suite. A typical boundary test asserts the real kernel boundary: [resourceLimits.test.ts](rea-base/tests/boundary/signals/resourceLimits.test.ts) imports `dist`, runs a synthetic producer under `prlimit`, and asserts the producer observed 1 GiB address space, 64 MiB file, and zero core limits, then asserts a lower inherited `prlimit` is preserved rather than raised.

---

## 4. Patterns worth reusing in a multi-agent business orchestrator

### 4.1 Bounded child output + absolute deadlines + abort race
[ExecFileOutput.ts](rea-base/src/process/ExecFileOutput.ts), [BoundedOutputExcerpt.ts](rea-base/src/process/BoundedOutputExcerpt.ts), [ProviderDeadline.ts](rea-base/src/process/ProviderDeadline.ts), [AbortablePromise.ts](rea-base/src/process/AbortablePromise.ts). The pattern is one deadline object for the whole multi-phase operation, bounded capture that counts bytes before decoding (head/tail with UTF-8-safe cuts), a stop escalation (signal, grace, kill), and a waiter that races a promise against cancellation while always removing its listener. Adapt it for every orchestrator task type (model call, tool call, payment, email) so a single absolute budget covers all phases and a late cancellation cannot turn a recorded failure into a timeout.

### 4.2 Owned-resource scope that retains failed cleanups
[ArtifactResourceScope.ts](rea-base/src/artifacts/ArtifactResourceScope.ts), [PrivateRuntimeRoot.ts](rea-base/src/process/PrivateRuntimeRoot.ts), [OwnedLease.ts](rea-base/src/process/OwnedLease.ts). A scope admits work only while open, tracks each owner with a close capability, retries cleanup before admitting new work, keeps failed owners for a later close, and returns typed cleanup observations instead of throwing away the primary failure. `OwnedLease` uses a bound local socket as a liveness proof, so a crashed owner leaves a stale socket that a later process can attribute and replace rather than guessing from a PID. Adapt this to browser sessions, outbound HTTP clients, temp files, and per-tenant workspace locks; it is the single best defense against zombie resources in a long-running agent runtime.

### 4.3 Structured error algebra with caller-safe projection
[analysisErrorBase.ts](rea-base/src/domain/analysisErrorBase.ts), [analysisErrorCore.ts](rea-base/src/domain/analysisErrorCore.ts), [analysisErrorProjection.ts](rea-base/src/domain/analysisErrorProjection.ts), [result.ts](rea-base/src/domain/result.ts). Expected failures are typed `Result` values; one base class carries operation, structured diagnostics, captured output, cleanup state, partial results, and remediation; a projection function renders an exhaustive, secret-safe shape for the transport. The caller-lifetime variant is the subtle part: the same failure projects differently for a continuing session and a one-shot invocation. Adapt the tag union to business failures (payment_declined, vendor_unavailable, policy_blocked) and keep the projection split between internal cause and user-facing remediation.

### 4.4 JSON value discipline
[jsonValue.ts](rea-base/src/domain/jsonValue.ts), [jsonSerialization.ts](rea-base/src/domain/jsonSerialization.ts), [immutableJson.ts](rea-base/src/domain/immutableJson.ts). The JSON boundary rejects non-finite numbers, proxies, accessors, symbol keys, non-plain prototypes, sparse arrays, cycles and nesting beyond 1,000; it validates iteratively with yields so a 1,000-deep document cannot overflow the stack; and it caches validation only for authenticated immutable snapshots. Serialization helpers count encoded bytes from parts without building a document-sized string. Adapt it as the wire format for task payloads, tool arguments, and LLM function-calling schemas in the orchestrator.

### 4.5 Copy-then-read SQLite discipline
[SqliteDatabaseProvider.ts](rea-base/src/sqlite/SqliteDatabaseProvider.ts), [SqliteDatabaseSnapshot.ts](rea-base/src/sqlite/SqliteDatabaseSnapshot.ts), [SqliteDatabaseInspection.ts](rea-base/src/sqlite/SqliteDatabaseInspection.ts), [SqliteDatabaseWorker.ts](rea-base/src/sqlite/SqliteDatabaseWorker.ts), [SqliteDatabaseWorkerExecution.ts](rea-base/src/sqlite/SqliteDatabaseWorkerExecution.ts). Snapshot the file set, verify stability, read a private copy through a read-only worker with `query_only`, `trusted_schema=OFF`, extension and `mmap` disabled, and hard column/SQL/JSON limits; never evaluate caller SQL. For business data this maps directly: the orchestrator should snapshot its own DB before long analytics or migrations, and expose paged, schema-validated reads with explicit budgets instead of arbitrary queries.

### 4.6 Explicit-budget configuration with invalid-is-failure
[environment.ts](rea-base/src/config/environment.ts), [parseConfig.ts](rea-base/src/config/parseConfig.ts), [mcpResponseBudget.ts](rea-base/src/config/mcpResponseBudget.ts), [AnalysisSettings.ts](rea-base/src/application/AnalysisSettings.ts), [limits-and-recovery.md](rea-base/docs/design/limits-and-recovery.md). Every knob is a named constant with a unit, a floor and a ceiling, an enforcement owner, and an application point (next operation, next worker, next startup); invalid input is a typed configuration failure with setting name and constraint, never a silent fallback; runtime overrides carry revisions and accepted operations keep their snapshot. Adapt it for concurrency, token budgets, spend caps, retry counts, and timeouts so every refusal can name the exact limit and the one action that changes it.

### 4.7 One tool-contract registry bound to schemas and handlers
[toolContracts.ts](rea-base/src/contracts/toolContracts.ts), [toolContractTypes.ts](rea-base/src/contracts/toolContractTypes.ts), [contractToolHandler.ts](rea-base/src/server/contractToolHandler.ts), [EvidenceMcpServerCore.ts](rea-base/src/server/EvidenceMcpServerCore.ts). A single ordered array is the source of truth for the public tool catalog; each entry owns its zod input/output schema, effects, annotations, and examples; typed registration maps prevent a handler from binding to an unknown name; the server applies catalog-wide policy (schema compaction, family scoping, budgeted delivery) in one place. Adapt it as the orchestrator tool registry so model tool definitions, validation, audit classification (read/write/money), and result budgeting cannot drift apart.

### 4.8 Test-lane ownership and a boundary guard script
[test-projects.mjs](rea-base/scripts/lib/test-projects.mjs), [vitest.config.ts](rea-base/vitest.config.ts), [processOwnershipRunner.ts](rea-base/tests/processOwnershipRunner.ts), [module-boundaries.mjs](rea-base/scripts/lib/module-boundaries.mjs). The lane model (pure source lanes vs built public-boundary lanes vs process-global) plus one-owner mapping gives fast feedback without losing end-to-end coverage, and the 112-line import-boundary checker enforces architecture without a heavy dependency. Adapt both even if OpenPolsia uses `node:test`: the lane split is a policy, not a Vitest feature, and the boundary checker can be a small dev script that fails CI on a forbidden import.

### 4.9 Process identity and cleanup proof (adopt selectively)
[ProcessOwnership.ts](rea-base/src/process/ProcessOwnership.ts), [OwnedCommand.ts](rea-base/src/process/OwnedCommand.ts), [LinuxResourceLimits.ts](rea-base/src/process/LinuxResourceLimits.ts), [WindowsOwnedProcess.ts](rea-base/src/windows/WindowsOwnedProcess.ts). Cleanup is not "kill and hope": the owner records a run id, process group, and platform identity, sweeps token descendants, proves termination, and refuses to claim a PID that could have been reused. Linux limits are pinned as soft=hard so a child cannot re-raise them. Adopt the Linux/`prlimit` half for worker sandboxing; the Windows half needs the native addon and should wait unless the deployment target requires it.

### 4.10 Retained, byte-budgeted Evidence ledger (concept only)
[InvestigationRecords.ts](rea-base/src/application/investigation/InvestigationRecords.ts), [InvestigationRetention.ts](rea-base/src/application/investigation/InvestigationRetention.ts). Results are retained immutably with identity, and retention is charged in bytes with an explicit refusal before the budget is exceeded; a failed publication keeps the observation rather than dropping it. Adapt the idea for agent traces and task artifacts: retain by identity, charge by bytes, refuse instead of evicting silently. Do not vendor this module — it is coupled to the Evidence schema and zod.

---

## 5. What falls short for our purpose

Each item is an observed absence or a concrete limitation, with the evidence that establishes it. Absolute negatives are grep-based over `src/`, [package.json](rea-base/package.json), and `docs/`.

1. **No orchestration loop.** [main.ts](rea-base/src/main.ts) starts a transport (`serveStdio`) and
   [createServer.ts](rea-base/src/server/createServer.ts) builds one server; nothing iterates over goals, tasks, or turns. `guided_workflows` only renders prompt text. The MCP client owns the loop.
2. **No durable job/task queue.** There is no queue dependency and no persistent work store.
   The only queue-like structures are in-memory: [HopperRequestQueue.ts](rea-base/src/hopper/HopperRequestQueue.ts) (a FIFO per provider connection) and static concurrency caps. A process exit loses all of it.
3. **No agent state or resumability.** Sessions are in-memory (`BinarySession`,
   `InvestigationRecords` with a byte budget). Saved analysis snapshots ([AnalysisSnapshotFiles.ts](rea-base/src/application/binary/AnalysisSnapshotFiles.ts)) are a caller-chosen file for replaying one analysis, not resumable orchestration state.
4. **No LLM client.** No model SDK is in [package.json](rea-base/package.json) and no completion call exists in
   `src/`. The only model identifier in `src/` is a default name for an external desktop judge ([appTaskScreen.ts](rea-base/src/domain/desktop/appTaskScreen.ts)), and the `verify:*-client` scripts launch third-party agent CLIs, not an in-repo client.
5. **No cost/token accounting.** `tokenx` is used only to slice CLI output into token windows
   ([tokenWindow.ts](rea-base/src/cli/tokenWindow.ts), [cliResultOutput.ts](rea-base/src/cli/cliResultOutput.ts)). There is no usage ledger, price table, or per-task spend attribution.
6. **No money or runtime approval gate.** The only approval is the interactive setup confirm
   for file writes ([interactiveSetup.ts](rea-base/src/cli/interactiveSetup.ts)). Tools execute when called; there is no policy engine, no spend limit, no two-person rule, no signed approval record.
7. **No human-in-the-loop inbox.** "Unknowns" in rea are analysis uncertainties in the
   Evidence ledger, not questions assigned to a person with a state machine and SLA.
8. **No HTTP dashboard.** `node:http` appears only in the MCP listener, the CDP endpoint
   helpers, and the RL environment server ([serveEnvironment.ts](rea-base/src/server/environment/serveEnvironment.ts)). `website/` and `docs/` are VitePress documentation, not an operations UI.
9. **No scheduling or cron.** The MCP server is passive and request-driven; there is no
   scheduler, no durable timer, and no wake-up path for delayed work.
10. **No OAuth/social token store.** The single `oauth` string in `src/` is a route-name regex
    in [javascriptRouteInventory.ts](rea-base/src/domain/javascript/javascriptRouteInventory.ts) (line 315), not an implementation.
11. **No multi-agent messaging.** MCP is client-to-server request/response. There is no A2A
    protocol, mailbox, agent registry, delegation, or message persistence.
12. **No rate-limit governor.** Only static admission caps exist (2 SQLite inspections, 8 HTTP
    dispatches, debugger session limits, process admission). A grep for rateLimit, rate limit, token bucket, and backoff returns one unrelated comment about a lower bound.
13. **Heavy optional integrations.** `playwright-core`, `frida` (optional + install script),
    `@lydell/node-pty`, `@xterm/headless`, `evmole` WASM, and a prebuilt Windows `.node` addon are in the dependency/packaging surface, alongside BYO Ghidra/Hopper/IDA/JEB/JDK/JADX/adb/tshark/sigrok. None of this compresses to a zero-dependency business app.
14. **Tool-catalog context tax.** 160 tool names with full zod schemas. rea mitigates it with
    compact input schemas, output-schema profiles, family scoping, and a hot/cold progressive catalog, but the default catalog is still a large slice of an agent context window.
15. **Platform coupling.** POSIX `prlimit`, `/proc`, Darwin helper compilation, Windows Job
    Objects/DACLs, and a native addon mean the ownership layer is not a portable library.

---

## 6. Gap table vs Polsia.ai needs

The Polsia capability column is **inferred** from the lead engineer brief (a multi-agent business orchestrator with durable work, approvals, money movement, human oversight, and dashboards). It is not taken from a Polsia product document; the web search was rate-limited and is not used as evidence.

| Polsia capability | rea today | Reuse/build decision |
| --- | --- | --- |
| Durable task/job queue with retries, leases, DLQ | none; in-memory FIFOs and static caps only | **Build.** Borrow the cleanup/error discipline in 4.2/4.3, not code. |
| Agent orchestration loop (plan, act, observe) | none; the external agent drives | **Build.** Keep rea as an execution-tool precedent, not a runtime. |
| Agent state, checkpoints, resumability | in-memory sessions; file snapshots unrelated | **Build.** Reuse identity/retention ideas (4.10) only. |
| LLM client, model routing, streaming | none | **Build.** Vendoring anything here would be new code. |
| Token/cost accounting and spend attribution | token estimation for CLI paging only | **Build.** Adopt the explicit-budget + projection style (4.3/4.6). |
| Money movement and approval gates | none (setup confirm only) | **Build.** Model refusals with the error algebra; no rea code. |
| Human-in-the-loop inbox (approve, answer, escalate) | none; unknowns are analysis facts | **Build.** Reuse the "partial observation is retained" idea for audit. |
| Operations dashboard / HTTP API | MCP HTTP + RL environment server only | **Build.** The listener hardening in `serveStreamableHttp.ts` is a reference, not a base. |
| Scheduling/cron and delayed work | none | **Build** (platform scheduler or new durable timer). |
| OAuth/social token store and refresh | none | **Build.** No rea code applies. |
| Multi-agent messaging and delegation | none | **Build.** The tool-contract registry (4.7) is the useful adjacent idea. |
| Rate-limit governor and backpressure | static admission caps only | **Build**, reusing bounded-concurrency patterns (4.1/4.2). |
| Sandboxed command/browser execution for business actions | strong: owned processes, prlimit, bounded capture | **Reuse code (vendor).** Extract 4.1/4.2/4.9 (Linux subset). |
| SQLite-backed business records | strong, read-only inspection discipline | **Reuse code (vendor).** Extract 4.5 for snapshot reads; write path stays ours. |
| Structured audit-grade errors and limits | strong: tags, projection, limit naming, cleanup composition | **Reuse code (vendor).** Extract 4.3/4.4/4.6, retag for business. |
| Architecture/dependency discipline at small scale | strong: boundary checker, lane model | **Reuse (dev tooling).** Extract 4.8; no runtime dependency. |

---

## 7. Extraction plan for the OpenPolsia zero-dependency Node app

Constraint: OpenPolsia is zero-dependency, so anything that imports `zod`, `pino`, the MCP SDK, or rea domain modules must be re-implemented around the pattern, not copied verbatim. All rea code is MIT ([LICENSE](rea-base/LICENSE), "Copyright (c) 2026 morluto"); there are no per-file SPDX headers in `src/` or `scripts/` (grep found only incidental matches), so vendored files must carry a NOTICE and a copy of the licence, not a header comment alone.

### 7.1 Vendored module A — bounded process execution (`process-exec`)
- Source: [ExecFileOutput.ts](rea-base/src/process/ExecFileOutput.ts), [ProviderDeadline.ts](rea-base/src/process/ProviderDeadline.ts),
  [AbortablePromise.ts](rea-base/src/process/AbortablePromise.ts), [BoundedOutputExcerpt.ts](rea-base/src/process/BoundedOutputExcerpt.ts).
- Keep: spawn-failure admission and host-capacity codes, bounded capture without Node
  `maxBuffer` destruction, stop-signal + 5 s grace + `SIGKILL`, lifetime pipe, absolute monotonic deadline with phase budget, abort race with listener removal, UTF-8-safe head/tail excerpt. These four files are ~680 lines total.
- Drop: the `AnalysisCapturedOutput` type import (inline a local type), Windows verbatim
  argument paths, and anything provider-specific. No third-party code is embedded.
- Effort: S (1 day). Risk: low. Tests: port the stop/timeout/output-limit cases from
  [ExecFileOutput.test.ts](rea-base/src/process/ExecFileOutput.test.ts) and [ProviderDeadline.test.ts](rea-base/src/process/ProviderDeadline.test.ts).

### 7.2 Vendored module B — error/result/JSON core (`contract-core`)
- Source: [result.ts](rea-base/src/domain/result.ts) (10 lines), [analysisErrorBase.ts](rea-base/src/domain/analysisErrorBase.ts),
  [analysisErrorCore.ts](rea-base/src/domain/analysisErrorCore.ts), [analysisErrorProjection.ts](rea-base/src/domain/analysisErrorProjection.ts), and the validator half of [jsonValue.ts](rea-base/src/domain/jsonValue.ts).
- Keep: `Result`, the single base error with diagnostics/captured context/partial result/
  cleanup, the stable tag union, the secret-safe projection, caller-lifetime split, and the iterative JSON validator with depth/size limits.
- Drop: the 27 analysis-specific tags (replace with ~10 business tags), provider-specific
  subclasses (Hopper, browser, evidence), zod-based JSON schema (`jsonValueSchema`), and the 1,103-line evidence-recovery branches of the projection. Budget the port at ~500 lines.
- Effort: M (2-3 days). Risk: medium — this is the module most likely to grow back into zod
  if not disciplined.

### 7.3 Vendored module C — SQLite snapshot-read discipline (`sqlite-snapshot`)
- Source: [SqliteDatabaseSnapshot.ts](rea-base/src/sqlite/SqliteDatabaseSnapshot.ts), [SqliteDatabaseInspection.ts](rea-base/src/sqlite/SqliteDatabaseInspection.ts),
  [SqliteDatabaseLimits.ts](rea-base/src/sqlite/SqliteDatabaseLimits.ts), [SqliteDatabaseWorker.ts](rea-base/src/sqlite/SqliteDatabaseWorker.ts), [SqliteDatabaseWorkerExecution.ts](rea-base/src/sqlite/SqliteDatabaseWorkerExecution.ts).
- Keep: private snapshot copy with before/after BigInt identity checks, WAL sidecar handling,
  inactive-journal refusal, read-only `DatabaseSync` with `query_only`/`trusted_schema=OFF`/ `mmap_size=0`/`cell_size_check=ON` and value/SQL limits, pre-decode `OutputBudget`, quoted identifiers, stated row order, worker reply-file protocol with `wx` 0600, `EBUSY` classification, and retained-cleanup retry.
- Drop: `ArtifactResourceScope`/`PrivateRuntimeRoot` coupling (use `mkdtemp` + `rm` locally),
  zod reply/report schemas (validate structural invariants by hand), the schema-fidelity extras of the 1,099-line inspection file if they are not needed, and the CLI/MCP adapters. The compression target is ~700-900 lines.
- Effort: L (3-5 days). Risk: medium-high; highest value if OpenPolsia stores business records
  in SQLite and needs safe analytics/export.

### 7.4 Vendored module D — resource scope and single-instance lease (`owned-resources`)
- Source: [ArtifactResourceScope.ts](rea-base/src/artifacts/ArtifactResourceScope.ts) (the owner list/retry/close semantics),
  the POSIX branch of [PrivateRuntimeRoot.ts](rea-base/src/process/PrivateRuntimeRoot.ts), and [OwnedLease.ts](rea-base/src/process/OwnedLease.ts).
- Keep: admit-while-open, per-owner close capability, failed-owner retention and retry,
  idempotent concurrent close, owner labels for diagnostics, `mkdtemp` 0700 root, and the socket-lease liveness proof (works on POSIX and Windows named pipes) for "only one orchestrator instance owns this workspace".
- Drop: the artifact-specific owner union (replace with browser/session/http/temp-file),
  Windows DACL runtime (use `mkdtemp` ACLs or a documented fallback), and every MCP/Evidence type. Target ~300 lines.
- Effort: M (2 days). Risk: low-medium; the `OwnedLease` recovery logic is subtle (serialize
  stale-socket replacement exactly as the source does).

### 7.5 Vendored module E — test lanes and boundary guard (dev tooling)
- Source: [test-projects.mjs](rea-base/scripts/lib/test-projects.mjs), the project policies in [vitest.config.ts](rea-base/vitest.config.ts),
  [processOwnershipRunner.ts](rea-base/tests/processOwnershipRunner.ts), [module-boundaries.mjs](rea-base/scripts/lib/module-boundaries.mjs), [verify-module-boundaries.mjs](rea-base/scripts/verify-module-boundaries.mjs).
- Keep: one-owner lane mapping, pure-vs-built-vs-process-global split, per-lane isolation/
  parallelism policy, cleanup runner for owned process families, and the 112-line import-boundary checker with layer rules.
- Drop: Vitest-specific options if OpenPolsia uses `node:test` (re-express as globs + runner
  flags), Turbo caching, and the 239-script surface. The boundary checker has no runtime dependency and can be adopted almost verbatim.
- Effort: S (1 day). Risk: low. Licence: MIT, attribution in a `NOTICE`/`THIRD_PARTY_NOTICES`
  entry naming morluto/rea v6.8.0.

### 7.6 Optional module F — tool-contract registry (only if OpenPolsia exposes LLM tools)
- Source: the shape of [toolContracts.ts](rea-base/src/contracts/toolContracts.ts) and [contractToolHandler.ts](rea-base/src/server/contractToolHandler.ts),
  not the 160 schemas.
- Keep: one ordered registry, per-tool input/output contract, effects/annotations, typed
  registration, budgeted delivery with continuation hints.
- Drop: all rea tool definitions, zod (use a local validator), MCP SDK types. Effort: M.

### 7.7 Do not vendor
`src/composition/**`, [createServer.ts](rea-base/src/server/createServer.ts), `bridge/**`, `native/**`, `src/ghidra/**`, `src/hopper/**`, `src/ida/**`, `src/jeb/**`, `src/browser/**`, `src/artifacts/**` (except the scope semantics above), and `third_party/**` (pwntools, wabt, evmole, pwndbg have their own licences and notices in [THIRD_PARTY_NOTICES.md](rea-base/THIRD_PARTY_NOTICES.md)), plus the generated catalog/verification artifacts. Also do not port the Windows native addon or its DACL guarantees unless the deployment target is Windows.

---

## 8. Risks and unknowns

- **Source-only evidence.** Nothing was executed: no `npm ci`, no build, no tests, no runtime
  measurement. Memory/time claims in rea docs are not reproduced here, and my byte counts are file sizes, not build output or tarball size.
- **Negative claims are grep-based.** "No queue", "no OAuth", "no dashboard" mean no such
  implementation was found in `src/`, `scripts/`, and [package.json](rea-base/package.json); a vendored or generated path could be missed. The strongest negatives (LLM client, money, approval) also have dependency-level evidence.
- **Polsia requirements are inferred.** The capability column in section 6 comes from the
  brief, not from a Polsia document; treat it as a working assumption to confirm with product.
- **Zero-dependency vs zod.** The cleanest rea code is zod-typed end to end. Extraction sets B
  and C explicitly require removing zod; the effort estimates assume that rewrite. If OpenPolsia relaxes "zero-dependency" to "no framework", vendoring becomes cheaper and less risky.
- **Node/native portability.** `node:sqlite` `DatabaseSync.limits` needs a recent Node; the
  package engine range and the SQLite tool requirement already disagree upstream. Verify the target runtime before adopting module C, and keep a fallback (spawn a sqlite CLI or read with a pure parser) if the deployment image is older.
- **Process ownership is the riskiest port.** The POSIX path uses `/proc`, process groups,
  prlimit and token sweeps; half-porting it can reintroduce PID-reuse bugs while looking correct. The Windows path needs a native addon the zero-dependency app should not carry. Recommend: vendor A fully, vendor the Linux half of 4.9 only if OpenPolsia runs untrusted commands.
- **Licence scope.** rea is MIT, but the repo bundles bridge code and third-party readers whose
  terms are in [THIRD_PARTY_NOTICES.md](rea-base/THIRD_PARTY_NOTICES.md); vendor only files authored by the project (the extraction list above is limited to those) and keep the MIT text plus attribution. Do not copy `licenses/` or `third_party/` wholesale.
- **Upstream churn.** `CHANGELOG.md` is 461 KB and releases are frequent; module internals
  changed in the 6.x line (for example SQLite worker/reply finalization). Pin the vendored source to a commit hash, not "v6.8.0 latest", and record the diff in the NOTICE.
- **Test-lane portability.** The lane model survives a runner change, but
  [processOwnershipRunner.ts](rea-base/tests/processOwnershipRunner.ts) and the history-based sequencer encode Vitest lifecycle assumptions; re-verify that cleanup still runs when a worker crashes, or the port can hide leaked processes.
- **Unknown: target OS and deployment shape.** If OpenPolsia runs as a single Linux container,
  most of the platform matrix (Darwin helpers, Windows Job Objects) is dead weight; if it runs on Windows desktops, the Windows paths in module A and the native addon question reopen.
- **Unknown: whether the rea Evidence model is wanted.** The Evidence/unknowns/provenance
  discipline is excellent for audit but is a schema and a culture. Adopting it partially (records without provenance) tends to produce the appearance of evidence without the guarantees.

---

*Prepared for the OpenPolsia lead engineer. Source: `rea-base` at v6.8.0, MIT. All file paths
are relative to the OpenPolsia workspace (`rea-base/...`).*