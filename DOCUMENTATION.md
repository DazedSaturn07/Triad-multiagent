# Triad documentation

## Contents

1. [Overview](#1-overview)
2. [Architecture](#2-architecture)
3. [Providers](#3-providers)
4. [Task execution](#4-task-execution)
5. [Data model](#5-data-model)
6. [State machines](#6-state-machines)
7. [Shared context](#7-shared-context)
8. [Git integration](#8-git-integration)
9. [Security model](#9-security-model)
10. [IPC API](#10-ipc-api)
11. [Desktop application](#11-desktop-application)
12. [Operations](#12-operations)
13. [Testing](#13-testing)
14. [Architecture decisions](#14-architecture-decisions)
15. [Status](#15-status)
16. [Changelog](#16-changelog)

## 1. Overview

Triad coordinates AI coding agents on one local Git repository. A mission moves through five stages:

1. **Plan.** A provider decomposes the request into a dependency graph of tasks with acceptance criteria. If no provider returns a valid plan, a built-in planner produces one.
2. **Critique.** Two independent reviews examine the plan, one for architecture and security and one for integration and testability.
3. **Approve.** The user approves a plan revision. Nothing runs before approval.
4. **Execute.** Each task runs in its own worktree, branched from a pinned commit, on an available provider.
5. **Integrate.** Each finished task is reviewed, previewed against the target branch, and merged only after the user approves it.

Agents never share memory. Facts move between them through versioned records in SQLite and through Git commits. An agent's statement remains a proposal until code, a commit, or a user decision confirms it.

**Out of scope:** cloud sync, multi-user operation, embeddings and vector search, pushing to remotes, deployment, and automation of tools without a supported CLI or API.

## 2. Architecture

```text
Renderer (React 19, Tailwind CSS 4)       sandboxed, no Node access
   │  typed IPC, validated with Zod in both directions
Electron main process                      key store, adapter registry, config
   │
TriadOrchestrator (packages/core)
   ├─ state machines and DAG scheduler     configurable per-mission concurrency
   ├─ planner and two critics
   ├─ context packet builder               budgeted, hashed, staleness-checked
   ├─ diff reviewer and path policy
   ├─ SqliteTriadRepository (packages/storage)
   ├─ GitWorktreeManager (packages/git)
   └─ adapter registry (packages/adapters) CLI, API, and mock adapters
```

| Package              | Responsibility                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `packages/contracts` | Zod schemas and types for every payload, the IPC contract, ANSI stripping, secret redaction, and worker path validation.       |
| `packages/core`      | Orchestrator, state machines, DAG validation, scheduling, planning, critiques, context packets, diff review, metrics, exports. |
| `packages/storage`   | `node:sqlite` driver, versioned migrations, transactional repository.                                                          |
| `packages/git`       | `git` subprocess wrapper with `shell: false`, worktree lifecycle, merge previews, serialized integration, commits for workers. |
| `packages/adapters`  | CLI adapters, the API model adapter, the mock adapter, process supervision, output parsers, failure classification, registry.  |
| `packages/testing`   | Git fixtures, integration tests, the live smoke script, and the license report script.                                         |
| `apps/desktop`       | Electron main process, encrypted key store, preload bridge, IPC router, and the React application.                             |

`core` depends only on the ports in `packages/core/src/ports.ts` (`TriadRepository`, `GitPort`, `AdapterPort`). It has no dependency on Electron, the database driver, or any provider.

Workspaces are listed in dependency order in the root `package.json` because `npm run build --workspaces` builds them in the listed order. New packages must be added after the packages they depend on.

## 3. Providers

A provider is any configured source of model work. Each enabled provider becomes one adapter in the registry. The registry is rebuilt whenever provider settings change, and runs already in progress keep their adapter until they finish.

### 3.1 Provider types

| Type  | Examples                                                           | How it works                                                                                             |
| ----- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| CLI   | Codex CLI, Claude Code, Antigravity CLI                            | Triad launches the CLI headless in the task worktree. The CLI edits files itself.                        |
| API   | OpenAI, Anthropic, Gemini API, OpenRouter, Groq, Mistral, DeepSeek | Triad sends the task and a repository snapshot over HTTPS and applies the returned file contents.        |
| Local | Ollama, LM Studio, vLLM, llama.cpp                                 | Same as API, against an OpenAI-compatible server on loopback or a private network. Keys are optional.    |
| Mock  | Built-in                                                           | A supervised Node process that writes and commits a deterministic file. Used for offline runs and tests. |

### 3.2 CLI invocation

| CLI                 | Command                                                                                      | Read-only      | Write                |
| ------------------- | -------------------------------------------------------------------------------------------- | -------------- | -------------------- |
| Codex CLI           | `codex exec --json --color never --skip-git-repo-check [-m model] -C <worktree> -s <mode> -` | `-s read-only` | `-s workspace-write` |
| Claude Code         | `claude -p --output-format stream-json --verbose --permission-mode <mode> [--model model]`   | `plan`         | `acceptEdits`        |
| Antigravity CLI     | `agy --input-format stream-json --output-format stream-json --mode <mode> [--model model]`   | `plan`         | `accept-edits`       |
| Gemini CLI (legacy) | `gemini -p "…" -o stream-json --approval-mode <mode> [-m model]`                             | `plan`         | `auto_edit`          |

All prompts are sent on stdin, which avoids the 32,767-character command-line limit on Windows. Gemini CLI appends its `-p` argument to stdin input. Every process is spawned with `shell: false`; Windows `.cmd` shims are resolved to their Node entry point.

A model field in Settings overrides the CLI's configured default. When it is empty, the CLI uses its own configuration. For Codex, probing also reads `codex debug models` and lists the models the CLI offers.

Subscription sign-in uses a provider CLI process supervised by the Electron main process. The renderer can open a validated authorization page or submit an authorization code to that process. Each managed account has its own CLI configuration and credentials. Codex uses `CODEX_HOME`, Claude uses `CLAUDE_CONFIG_DIR`, and Antigravity 1.5.28 or later uses CLI-managed credential files under a separate home directory. The Accounts screen shows the sign-in status, provides sign-out, and controls whether the account is available for mission work.

### 3.3 API protocols

| Protocol           | Requests                                                                 | Authentication                                      |
| ------------------ | ------------------------------------------------------------------------ | --------------------------------------------------- |
| OpenAI-compatible  | `GET {base}/models`, `POST {base}/chat/completions`                      | `Authorization: Bearer <key>`, optional on loopback |
| Anthropic Messages | `GET {base}/models?limit=1000`, `POST {base}/messages` with `max_tokens` | `x-api-key`, `anthropic-version: 2023-06-01`        |

OpenAI-protocol requests carry no `max_tokens` or `temperature`. Reasoning models reject both, and servers default to the model's limit. Anthropic requests send `max_tokens` because the API requires it; the value is configurable per provider (default 16,384).

Base URLs must use `https`. Plain `http` is accepted only for loopback and private IPv4 addresses (`10/8`, `172.16/12`, `192.168/16`, `127/8`). Credentials, query strings, and fragments in the URL are rejected.

| Preset        | Base URL                                                  | Key variable         |
| ------------- | --------------------------------------------------------- | -------------------- |
| OpenAI        | `https://api.openai.com/v1`                               | `OPENAI_API_KEY`     |
| Anthropic     | `https://api.anthropic.com/v1`                            | `ANTHROPIC_API_KEY`  |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY`     |
| OpenRouter    | `https://openrouter.ai/api/v1`                            | `OPENROUTER_API_KEY` |
| Groq          | `https://api.groq.com/openai/v1`                          | `GROQ_API_KEY`       |
| Mistral       | `https://api.mistral.ai/v1`                               | `MISTRAL_API_KEY`    |
| DeepSeek      | `https://api.deepseek.com`                                | `DEEPSEEK_API_KEY`   |
| Ollama        | `http://127.0.0.1:11434/v1`                               | none                 |
| LM Studio     | `http://127.0.0.1:1234/v1`                                | none                 |

### 3.4 API keys

A key can come from two places. A key stored in Settings takes precedence over the environment variable named in the provider's settings.

Stored keys are encrypted with Electron `safeStorage` (DPAPI on Windows, Keychain on macOS, the desktop keyring on Linux) and kept in `secrets.json` in the app data directory. Triad uses the asynchronous `safeStorage` API; the synchronous one is deprecated in Electron 45 and removed in 46. On Linux without a keyring, `safeStorage` falls back to a fixed password, so Triad refuses to store keys there. Keys are never sent to the renderer, written to the database, or included in logs and exports. Removing a provider deletes its stored key.

### 3.5 Readiness checks

| Check | What it does                                                                                                                   |
| ----- | ------------------------------------------------------------------------------------------------------------------------------ |
| Probe | CLI: `--version` and `--help`. API: `GET /models`. Confirms the tool or endpoint exists and lists models. Uses no model quota. |
| Test  | Sends one short read-only prompt and expects `TRIAD_OK` in the reply. Confirms sign-in, key, and model. Uses a few tokens.     |

Probe and test results are cached per provider. A test, or any real run, that fails with `auth_required`, `model_unavailable`, or `binary_missing` marks the provider unusable until it passes a probe or test again.

### 3.6 Scheduling

- The planner assigns each task one of the available provider ids, or `auto`. The built-in planner spreads tasks round-robin across available providers.
- At dispatch, a task runs on its preferred provider if that provider is available. Otherwise the least busy available provider runs it.
- Planning and critiques use the available providers in configuration order. With one provider, it fills every role.
- When nothing has been probed yet, planning and starting a mission probe first.

## 4. Task execution

1. The scheduler leases ready tasks inside a transaction, honoring dependencies and the concurrency limit.
2. Git creates `triad/<mission>/<task>` in `<repo>/.triad/worktrees/` from the pinned base commit.
3. The context builder assembles the task packet and stores its manifest as a content-addressed artifact.
4. The selected adapter runs. CLI agents edit the worktree directly. API models return complete file contents, which the adapter validates and writes.
5. If the worker left changes uncommitted, Triad commits them (see section 8). A run that changed nothing fails with `invalid_output`.
6. The diff reviewer checks the commit, changed files, protected paths, and the worker's report. A worker-reported failing test blocks the task; when the same command was run more than once, its last run counts.
7. Approved tasks wait in the integration queue for the user.

### 4.1 API worker contract

API models receive the task packet, a list of repository files (up to 400), and the contents of files matching the task's file hints plus common manifests (up to 60,000 characters). They must reply with one JSON object:

```json
{
  "summary": "string",
  "files": [{ "path": "src/a.ts", "action": "write", "content": "complete file" }],
  "blockers": [],
  "unresolvedRisks": [],
  "proposedContext": [{ "kind": "note", "title": "string", "body": "string" }]
}
```

Before writing anything, every path is normalized and checked. Absolute paths, drive letters, `..`, `.git`, `.triad`, protected files, trailing dots or spaces, and symlink escapes are refused. If any path is refused, no file is written. Limits are 60 files per reply, 1 MB per file, and 8 MB in total. API workers cannot run commands, so their reports never contain test results.

### 4.2 Failure classes

| Class                   | Meaning                                                     |
| ----------------------- | ----------------------------------------------------------- |
| `binary_missing`        | CLI not found                                               |
| `auth_required`         | Not signed in, key rejected, or account tier not supported  |
| `model_unavailable`     | The provider rejected or does not offer the requested model |
| `quota_or_rate_limit`   | Rate limit, quota, or insufficient credit                   |
| `timeout`               | Run exceeded the timeout                                    |
| `cancelled`             | Cancelled by the user                                       |
| `invalid_output`        | No changes, or a reply that does not follow the contract    |
| `unsafe_action`         | Protected path, disallowed path, or too many changed files  |
| `git_conflict`          | Merge conflict                                              |
| `test_failed`           | Rejected by review or integration checks                    |
| `unknown_process_state` | Triad exited while the run was active                       |
| `internal_error`        | Anything else                                               |

Failure messages are taken from the provider's own error output (JSON error messages, `reasonMessage` fields, or the first relevant stderr line), with plugin and MCP noise filtered out.

## 5. Data model

SQLite with WAL, foreign keys, UUID identifiers, and ISO 8601 UTC timestamps.

| Table                | Contents                                                                      |
| -------------------- | ----------------------------------------------------------------------------- |
| `projects`           | Repository path, name, default branch                                         |
| `missions`           | Prompt, status, approved plan revision                                        |
| `plans`              | Versioned plan JSON, Markdown, critiques                                      |
| `tasks`              | Objective, acceptance criteria, status, provider preference, branch, base SHA |
| `task_dependencies`  | DAG edges; cycles rejected at write time                                      |
| `task_attempts`      | Adapter, PID, session, exit code, failure class, idempotency key              |
| `events`             | Append-only ledger, unique per mission and sequence                           |
| `context_records`    | Versioned facts with provenance, hash, and verification status                |
| `decisions`          | Versioned architecture decisions                                              |
| `artifacts`          | Content-addressed files under `<repo>/.triad/artifacts/`                      |
| `approvals`          | Approval requests and resolutions                                             |
| `merge_attempts`     | SHAs before and after, conflicts, check results                               |
| `agent_capabilities` | Latest probe or test result per provider                                      |

| Migration | Change                                                          |
| --------- | --------------------------------------------------------------- |
| 1         | All tables and indexes                                          |
| 2         | FTS5 index on context records, with sync triggers               |
| 3         | Rebuilds the FTS index for records created before migration 2   |
| 4         | Mission provider assignments (`missions.providers_json`)        |
| 5         | Event query indexes (`created_at, type` and `mission_id, type`) |

## 6. State machines

Each transition runs in a transaction with its event. Invalid transitions roll back. The matrices are in `packages/core/src/state-machine.ts`.

- **Mission:** `draft → planning → awaiting_approval → executing → reviewing → completed`. Active states can become `paused`, `failed`, or `cancelled`.
- **Task:** `backlog → ready → leased → running → review → integration → done`. Tasks can become `blocked`, `failed`, or `cancelled`; retries return them to `ready`. A task is `done` only after its merge.
- **Run:** `queued → starting → running → succeeded | failed | timed_out | cancelled | unknown`.

## 7. Shared context

- **Authoritative:** approved requirements, decisions, commits, verified results.
- **Working:** critique findings and worker proposals, stored as `proposed`.
- **Ephemeral:** transcripts and debug output, pruned after `logRetentionDays` (default 7).

Each packet freezes the approved plan revision and records the decision watermark. A new decision revision makes packets built on the old one stale; running workers on stale packets are cancelled, their tasks are blocked, and integration re-checks staleness before merging.

## 8. Git integration

- **Previews** use `git merge-tree --write-tree`, which shows conflicts and target drift without touching any working tree.
- **Integration** runs one task at a time in a temporary worktree. It verifies the reviewed commit and expected target SHA, runs `git diff --check`, and fast-forwards the target only on success. Conflicts block; Triad never uses `-X theirs`, `--force`, or automatic resolution.
- **Commits for workers.** API models delegate commits to Triad, and provider permissions can prevent CLI workers from writing the Git index. Triad uses the repository's identity or `Triad <triad@localhost>` when none is set. Triad's Git commands disable hooks and signing. Triad refuses to commit if any changed path is protected or more than 1,000 files changed. Changes that disappear after line-ending normalization are treated as no change.
- **Cleanup** removes only worktrees Triad created, refuses dirty ones, and keeps failed worktrees for inspection.

## 9. Security model

**Threats considered:** prompt injection in repository files, destructive commands, secret exfiltration, terminal escape sequences, path traversal, malicious IPC, orphaned processes, shell injection, and credential leakage.

**Controls:**

- CLI sign-in stays inside each CLI. Triad never reads login files, tokens, or cookies.
- API keys are encrypted at rest and never leave the main process.
- Electron runs with `contextIsolation`, `sandbox`, no Node integration, a restrictive CSP, and blocked navigation and window creation. The preload bridge exposes an allowlist of channels.
- IPC payloads are validated in both directions. Errors are structured and sanitized.
- Child processes use argument arrays with `shell: false`.
- Protected paths: `.env*`, `.ssh/`, SSH private keys, `.aws/credentials`, `.npmrc`, `.git/config`.
- Triad disables hooks, filesystem monitors, external diffs, signing, and network protocols in its own Git subprocesses. Locally configured Git filters and merge drivers can still run. Use a trusted Git configuration.
- Output is stripped of ANSI escapes and redacted for common key formats before storage or display.
- No telemetry, no push, no deployment.

The provider's permission mode governs commands run by a CLI agent. Triad's protected-path checks apply to file edits and integration. Use an OS-level sandbox to run untrusted code.

## 10. IPC API

Channels are defined once in `packages/contracts/src/ipc.ts` with request and response schemas.

| Area        | Channels                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Accounts    | `accounts.start`, `accounts.status`, `accounts.list`, `accounts.setEnabled`, `accounts.remove`, `accounts.openBrowser`, `accounts.code`, `accounts.cancel`, `accounts.install`, `accounts.installHelp` |
| Projects    | `project.open`, `project.initialize`, `project.list`, `project.deleteData`                                                                                                                             |
| Providers   | `providers.status`, `providers.probe`, `providers.test`                                                                                                                                                |
| API keys    | `secrets.status`, `secrets.set`, `secrets.clear`                                                                                                                                                       |
| Missions    | `mission.create`, `mission.list`, `mission.plan`, `mission.approvePlan`, `mission.start`, `mission.pause`, `mission.cancel`, `mission.get`, `mission.metrics`, `mission.export`                        |
| Tasks       | `task.retry`, `task.cancel`                                                                                                                                                                            |
| Governance  | `approval.resolve`, `decision.record`, `context.list`                                                                                                                                                  |
| Integration | `integration.preview`, `integration.approve`                                                                                                                                                           |
| Events      | `events.subscribe`, `events.unsubscribe`                                                                                                                                                               |
| System      | `config.get`, `config.update`, `system.backup`, `system.pruneLogs`                                                                                                                                     |

`secrets.set` accepts keys only for configured API providers, and no channel returns a key. All 43 channels are allowlisted identically in the preload bridge, IPC schema contract, and router. Errors have the form `{ code, message, retryable, details? }`. Event sequences are monotonic per mission; the renderer deduplicates by event id and keeps the latest 500.

## 11. Desktop application

Eight screens, reachable with `Alt+1` to `Alt+8`: Setup, Mission, Plan Review, Command, Task Detail, Context, Integration, Settings.

- **Setup** lists every provider with its status, model, probe message, and a Test button.
- **Settings** edits providers (enable, executable, model, base URL, protocol, key variable, stored key), execution limits, theme, backups, and exports.
- **Task Detail** shows the provider's own error message and a recommended next action for each failure class.

Dark and light themes share one set of design tokens in `apps/desktop/src/renderer/index.css`. Shared components are in `components/ui.tsx`. The interface supports keyboard navigation and honors `prefers-reduced-motion`.

## 12. Operations

| Item           | Location                                                      |
| -------------- | ------------------------------------------------------------- |
| Database       | `%APPDATA%\@triad\desktop\triad-data\triad.db`                |
| Configuration  | `%APPDATA%\@triad\desktop\triad-data\config.json`             |
| Encrypted keys | `%APPDATA%\@triad\desktop\triad-data\secrets.json`            |
| Backups        | `%APPDATA%\@triad\desktop\triad-data\backups\`                |
| Per-repository | `<repo>\.triad\` (worktrees, artifacts, integration, exports) |

- **Startup** runs migrations, marks attempts whose process is gone as `unknown`, blocks their tasks, and records a recovery event. In-process API runs end with the app and are reconciled the same way.
- **Backups** use SQLite's online backup API. Migrations upgrade older backups on open.
- **Runtime** uses the built-in `node:sqlite` module. CI tests Node.js 22, and the Electron smoke test exercises Electron's bundled Node.js 24 runtime.
- **Exports** are scrubbed JSON or Markdown reports including local metrics.
- **Metrics** are task duration p50/p95, attempts and retries, failure classes, verification pass rate, merge conflicts, context packet size, and provider availability. Triad does not estimate token use or cost.

## 13. Testing

| Command                    | Coverage                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `npm test`                 | Schemas, redaction, planning, review, CLI protocol, API requests, IPC, credential storage, downloads, and metrics.               |
| `npm run test:integration` | SQLite and restore, worktree isolation, integration gates, scheduling and failover, and a mission driven by a local API fixture. |
| `npm run test:coverage`    | Unit-test coverage report.                                                                                                       |
| `npm run test:e2e`         | A mock mission inside Electron's Node runtime: four approved merges, metrics, exports, backup.                                   |
| `npm run test:live`        | Opt-in read-only and write checks against the providers configured in the app.                                                   |

CI (`.github/workflows/ci.yml`) runs install, build, lint, format check, typecheck, and all three automated suites on Windows and Ubuntu.

## 14. Architecture decisions

**ADR-001 Platform.** Windows 11 is the verified platform. Electron with Vite, packaged by electron-builder.

**ADR-002 Approvals.** Plan execution and every merge to the target branch require explicit approval. Pushing is disabled. Command safety inside CLI sessions is delegated to each provider CLI's permission mode.

**ADR-003 No shell.** `shell: true` is never used. Windows `.cmd` shims run through `process.execPath`.

**ADR-004 `node:sqlite`.** `better-sqlite3` built for system Node fails inside Electron, and rebuilding it for Electron breaks the test runner. `node:sqlite` works in both and supports WAL, foreign keys, FTS5, and online backup.

**ADR-005 No agent framework or vector store.** Triad supervises external tools and Git worktrees. A deterministic state machine over SQLite is smaller and easier to audit. FTS5 covers retrieval.

**ADR-006 Provider-agnostic execution.** Any subset of providers must work, including a single one. API models return whole files instead of patches because models produce exact patches unreliably. Triad commits for workers that cannot, so every provider passes the same review and merge gates.

**ADR-007 Keys in the OS key store.** Keys are encrypted with `safeStorage` rather than kept in configuration, and environment variables remain available for headless use.

## 15. Status

Triad 0.1.1 passed 81 unit tests, 29 integration tests, and a mock mission in Electron 45.8.2 on Windows 11. The local build used Node 24.23.0, npm 11.21.3, and Git 2.56.1. Lint, formatting, and type checks passed. Both production and full dependency audits reported zero known vulnerabilities. The five production npm packages use MIT or ISC licenses.

**Live provider results (24 November 2026):**

| Provider              | Result                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex CLI 0.154.0     | With model `gpt-5.6-sol`: live smoke read and write passed, and a two-task mission completed end to end (live plan, two critiques, two merges). The default model in the local Codex configuration, `gpt-6.2-sol`, is rejected for ChatGPT accounts and is reported as `model_unavailable`. |
| Gemini CLI 0.64.0     | Google stopped serving Gemini CLI requests for individual Google accounts on 18 June 2026 (`UNSUPPORTED_CLIENT`). The CLI still accepts Gemini API keys; the Google Gemini API preset is the alternative. Reported as `auth_required`.                                                      |
| Claude Code           | Not installed on the test machine.                                                                                                                                                                                                                                                          |
| Hosted and local APIs | Verified against local servers implementing the OpenAI-compatible and Anthropic protocols. Not yet run against a hosted API or a real local model server.                                                                                                                                   |

The [CI workflow](https://github.com/DazedSaturn07/Triad-multiagent/actions/workflows/ci.yml) shows Windows and Ubuntu results for each commit. It runs automated tests, audits, and static checks. Live provider checks and desktop installation tests are separate.

**Open items:** live checks of hosted APIs and Ollama or LM Studio, Claude Code, code signing, clean-machine installation, an accessibility audit, and macOS and Linux verification.

## 16. Changelog

### 0.1.1

- Updated Electron to 45.8.2 and unified the renderer and test tooling on Vite 8.4.6.
- Replaced slow regular expressions in protected path checks, ownership comparisons, and Git branch naming. The planner and scheduler now agree on equivalent directory hints.
- Prevented truncated worktree branch names from ending in a reserved `.lock` suffix.

- In-app subscription sign-in, named Codex and Claude profiles, and connection tests.
- Project switching and initialization, variable mission teams, configurable concurrency, and editable task assignments.
- Persistent appearance and sidebar preferences, a dedicated reviewer option, and a Windows distribution workflow.

- Providers are now configurable: any mix of CLI agents, OpenAI-compatible APIs, the Anthropic API, and local model servers, with presets for common services.
- API keys can be stored with OS encryption or read from environment variables.
- Added a per-provider Test action and the `providers.test` channel.
- Tasks are assigned to available providers and fail over when a provider becomes unusable.
- Triad commits changes for workers that cannot commit, with hooks and signing disabled and protected paths enforced.
- Added a per-provider model override for CLI agents.
- Added the `model_unavailable` failure class and readable provider error messages.
- Prompts for Gemini CLI are sent on stdin, removing a Windows command-line length limit.
- The reviewer judges each repeated test command by its last run.
- Live smoke checks now use the providers configured in the app, with per-provider model overrides.
- Licensed under Apache-2.0.

### 0.1.0

- Local metrics, backup and restore tests, migration 3, dependency audit and license reporting, and the redesigned interface.
- Initial Windows build: contracts, orchestrator, SQLite storage, worktree isolation, Codex, Claude Code, Gemini CLI, and mock adapters, and the eight-screen desktop application.
