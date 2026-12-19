# Open Factory Runtime (`v0.2.0`)

Clean-slate TypeScript ESM Software Factory runtime implementing **Open Factory Spec v0.2.0** (`schemas/v0.2.0/*.schema.json`) with strict `ES2023` / `NodeNext` boundaries, fail-closed security hooks, declarative Blueprint orchestration, multi-forge PR delivery, and scorer/benchmark evaluation.

## Architecture Overview

Feature slices under `src/` import shared types and service interfaces strictly from [src/contracts/index.ts](file:///C:/Users/sanbo/Code/turbo/src/contracts/index.ts) with zero cross-slice imports. [src/index.ts](file:///C:/Users/sanbo/Code/turbo/src/index.ts) and [src/cli/index.ts](file:///C:/Users/sanbo/Code/turbo/src/cli/index.ts) form the composition root wiring every subsystem together:

| Slice | Responsibility | Key Entrypoints |
| --- | --- | --- |
| `compiler` | Schema validation, `warp/core` & `imports/` resolution, template & inheritance expansion | `createCompilerService`, `FactoryCompiler` |
| `hooks` | Fail-closed Cursor `hooks.json` engine, append-only `factory.hooks`, MCP allowlist guard, Claude/AGY shims | `createHookEngine`, `DefaultHookEngine` |
| `runners` | Isolated `local-worktree` & `docker` execution leases, scoped secrets, stale cleanup | `createRunnerManager`, `DefaultRunnerManager` |
| `harnesses` | Streaming JSONL drivers for `claude-code` and `agy` with transition/gate parsing | `createHarnessRegistry`, `DefaultHarnessRegistry` |
| `store` | Directory-per-work-item atomic JSON state, NDJSON event logs, gates, scores, metrics | `createRunStore`, `FileRunStore` |
| `engine` | Blueprint scope state machine, warm same-worker sessions, child runs, durable gates | `createBlueprintEngine`, `DefaultBlueprintEngine` |
| `triggers` / `api` | `<untrusted-event-payload>` routing, UTC cron scheduler, signed webhook ingress, `node:http` API | `createAutomationRouter`, `createCronScheduler`, `createWebhookIngress`, `createFactoryApiServer` |
| `forges` | GitHub & Azure DevOps non-force branch push, PR create/update, checks, comments | `createForgeRegistry`, `GitHubForgeAdapter`, `AzureDevOpsForgeAdapter` |
| `eval` | Deterministic-sampled classification scorers, 40-char SHA benchmarks, non-auto-merged self-improvement | `DefaultScorerEngine`, `DefaultBenchmarkRunner`, `DefaultSelfImprovementLoop` |

## Directory Layout

- `factory.yaml` — Root Factory manifest (`schemaVersion: "0.2.0"`), forges, repositories, secrets, append-only hooks, defaults, and Blueprint graph.
- `workers/<name>/worker.md` — Worker definitions (`foreman`, `researcher`, `task-worker`, `reviewer`, `qa-worker`).
- `skills/<name>/SKILL.md` — Shared Factory skills discovered alongside worker-local skills.
- `runners/<name>.yaml` — Execution sandbox definitions (`local-worktree`, `linux-docker`).
- `automations/<name>/automation.md` — Event and schedule triggers routing to a worker or Blueprint stage.
- `webhooks/<name>.yaml` — Cryptographic/token webhook ingress configurations (no embedded secrets).
- `scorers/<slug>/scorer.md` — Classification evaluation rubrics targeting tasks, stages, or workers.
- `benchmarks/<suite>/suite.yaml` & `tasks/<slug>.yaml` — Multi-configuration evaluation suites pinned to 40-character commit SHAs.
- `.cursor/hooks/` — Repository-scoped fail-closed pre-tool and shell execution guard (`hooks.json`, `guard.mjs`).
- `components/core/` — Bundled `warp/core` blueprint and worker components.
- `schemas/v0.2.0/` — Canonical JSON Schema 2020-12 definitions.

## Quick Start & CLI (`factory`)

```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
node dist/cli/bin.js validate .
```

All `factory` commands accept global `--factory <dir>` (default `.`), `--state-dir <dir>` (default `<factory>/.factory-state`), and `--json`:

- `factory validate [dir]` — Compile & validate the Factory tree, reporting counts for stages, workers, runners, hooks, automations, webhooks, scorers, and benchmarks.
- `factory run --prompt "<text>" [--title "<title>"] [--stage <stage>] [--worker <worker>] [--automation <name>]` — Execute a work item and evaluate eligible scorers upon completion.
- `factory resume --work-item <id> --gate <gateId> --answer "<text>" [--by <actor>]` — Resume a paused human or merge gate from disk state.
- `factory cancel --work-item <id> [--reason "<text>"]` — Cancel an active or paused work item.
- `factory trigger --provider <provider> --event <event> [--payload <json>]` — Dispatch an inbound event through `AutomationRouter`.
- `factory pr --forge <github|azure-devops> --owner <owner> --repo <repo> [--project <proj>] --head <branch> --base <branch> --title "<title>" [--body "<text>"] [--checkout <dir>] [--push]` — Safely push a branch (never force-pushing) and open or update a PR.
- `factory serve [--port <port>] [--host <host>]` — Start `FactoryApiServer` (`/healthz`, `POST /webhooks/:name`, `/api/v1/*`) and `CronScheduler` until `SIGINT`/`SIGTERM`.
- `factory inspect [--work-item <id>] [--metrics] [--gates]` — Inspect work items, worker runs, events, open gates, scores, or aggregate metrics.
- `factory score --work-item <id> [--scorer <slug>]` — Run classification scorers against a recorded work item.
- `factory bench --suite <slug> [--config <name>] [--task <slug>]` — Execute a 40-char SHA benchmark suite and emit a Markdown or JSON report.
- `factory self-improve [--scorer <slug>] [--min-failures <n>] [--open-pr]` — Propose Factory edits from failed scores on an isolated branch (never auto-merged).

## Execution & Safety Semantics

- **Blueprint Orchestration**: Root scope is orchestrated by the singleton `foreman`. Consecutive stages owned by the same worker reuse one warm `RunnerLease` and `resumeSession: true` harness conversation. Transitioning to a different worker spawns an isolated child `WorkerRunRecord` (`parentRunId`) with fresh runner/hooks/secrets and structured `inputs`/`outputs` handoff. Disconnected stages (such as `nightly_qa`) are unreachable from `start` and invoked explicitly by stage automations or benchmarks. Stage transitions enforce `maxStageVisits` (default `25`).
- **Fail-Closed Hooks**: `factory.hooks` are always appended after `worker.hooks` and deduplicated while preserving the stricter `strict` and `onAsk` policy (`deny` or `fail_run`). Missing strict sources, spawn errors, timeouts, malformed JSON, non-zero non-2 exits, `updated_input` tampering, or undeclared `mcpServers` fail closed. `claude-code` receives `--settings` shims and `agy` receives temporary `.agents/hooks.json` shims excluded via `.git/info/exclude` and removed on `dispose()`.
- **Runners & Forges**: `local-worktree` isolates checkouts on `factory/<workItemId>` worktrees; `docker` mounts the checkout inside a container with `--network none` when `denyAllEgress` is active and cleans up leaked containers on exit/stale sweeps. `GitHubForgeAdapter` and `AzureDevOpsForgeAdapter` disable force-push by default, support PAT/Bearer auth and `org/project` coordinates, and redact raw/base64 credentials from all error messages.
- **Webhooks & Cron**: `DefaultWebhookIngress` verifies bearer/URL tokens and HMAC signatures (`github`, `azure-devops`, `standard-webhooks`, `stripe`, `sentry`, `pagerduty`, `vercel`) using `timingSafeEqual`, enforces replay deduplication (`409`), and fences inbound payloads in `<untrusted-event-payload>` tags. `DefaultCronScheduler` evaluates UTC 5-field cron expressions, aliases, and `@every` intervals with per-slot deduplication.
