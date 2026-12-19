# Open Factory Runtime (`v0.2.0`)

Clean-slate TypeScript ESM Software Factory runtime implementing **Open Factory Spec v0.2.0** (`schemas/v0.2.0/*.schema.json`) with strict `ES2023` / `NodeNext` boundaries, fail-closed security hooks, declarative Blueprint orchestration, multi-forge GitHub & Azure DevOps PR delivery, Microsoft Teams gate notifications, MCP server tooling, and scorer/benchmark evaluation.

## Architecture Overview

Feature slices under `src/` import shared types and service interfaces strictly from [src/contracts/index.ts](file:///C:/Users/sanbo/Code/turbo/src/contracts/index.ts) with zero cross-slice imports. [src/index.ts](file:///C:/Users/sanbo/Code/turbo/src/index.ts) and [src/cli/index.ts](file:///C:/Users/sanbo/Code/turbo/src/cli/index.ts) form the composition root wiring every subsystem together:

| Slice | Responsibility | Key Entrypoints |
| --- | --- | --- |
| `compiler` | Schema validation, `warp/core` & `imports/` resolution, template & inheritance expansion | `createCompilerService`, `FactoryCompiler` |
| `hooks` | Fail-closed Cursor `hooks.json` engine, append-only `factory.hooks`, MCP allowlist & `computerUse` guard | `createHookEngine`, `DefaultHookEngine` |
| `runners` | Isolated `local-worktree` & `docker` execution leases, `--env-file` secrets, remote auto-clone, prewarm pool | `createRunnerManager`, `DefaultRunnerManager` |
| `harnesses` | Streaming JSONL drivers for `claude-code`, `agy`, `codex`, and `custom` with `<factory-spawn>` & directive parsing | `createHarnessRegistry`, `DefaultHarnessRegistry` |
| `store` | Directory-per-work-item atomic JSON state, NDJSON event logs, transcripts, diffs, gates, scores, metrics | `createRunStore`, `FileRunStore` |
| `engine` | Blueprint scope state machine, output field validation, warm sessions, child fan-out, `askForeman`, durable gates | `createBlueprintEngine`, `DefaultBlueprintEngine` |
| `triggers` / `api` | `<untrusted-event-payload>` routing, disk-backed cron & webhook idempotency, Bearer-authed headless `node:http` API | `createAutomationRouter`, `createCronScheduler`, `createWebhookIngress`, `createFactoryApiServer` |
| `forges` | GitHub & Azure DevOps non-force branch push, PR create/update, branch health, `DefaultMergeGateEvaluator` | `createForgeRegistry`, `createMergeGateEvaluator` |
| `integrations` | Issue trackers (`linear`, `jira`, `github`, `azure-devops`) & `DefaultNotificationDispatcher` (Teams + Forge comments) | `createIssueTrackerRegistry`, `createNotificationDispatcher` |
| `mcp` | Stdio JSON-RPC 2.0 MCP server exposing run inspection, metrics, and issue tracker tools | `createFactoryMcpServer`, `FactoryMcpServer` |
| `eval` | Hooked classification scorers with trace/diff excerpts, `DefaultBenchmarkCurator`, 40-char SHA benchmarks, self-improvement | `DefaultScorerEngine`, `DefaultBenchmarkRunner`, `DefaultBenchmarkCurator`, `DefaultSelfImprovementLoop` |
| `observability` | Sentry telemetry reporter and span instrumentation | `initSentryTelemetryFromEnv`, `createSentryTelemetryReporter` |

## Directory Layout

- `factory.yaml` — Root Factory manifest (`schemaVersion: "0.2.0"`), forges, repositories, secrets, append-only hooks, defaults, integrations, and Blueprint graph.
- `workers/<name>/worker.md` — Worker definitions (`foreman`, `researcher`, `task-worker`, `reviewer`, `qa-worker`).
- `skills/<name>/SKILL.md` — Shared Factory skills discovered alongside `warp/core` and worker-local skills.
- `runners/<name>.yaml` — Execution sandbox definitions (`local-worktree`, `linux-docker`).
- `automations/<name>/automation.md` — Event and schedule triggers routing to a worker or Blueprint stage.
- `webhooks/<name>.yaml` — Cryptographic/token webhook ingress configurations (no embedded secrets).
- `scorers/<slug>/scorer.md` — Classification evaluation rubrics targeting tasks, stages, or workers.
- `benchmarks/<suite>/suite.yaml` & `tasks/<slug>.yaml` — Multi-configuration evaluation suites pinned to 40-character commit SHAs (including `benchmarks/web-dashboard-ab/`).
- `.cursor/hooks/` — Repository-scoped fail-closed pre-tool and shell execution guard (`hooks.json`, `guard.mjs`).
- `components/core/` — Bundled `warp/core` blueprint, workers, and 5 core skills.
- `templates/` — Starter factory templates (`engineering`, `growth`, `markdown-app`).
- `schemas/v0.2.0/` — Canonical JSON Schema 2020-12 definitions.

## Quick Start & Dual CLI (`turbo` / `factory`)

```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
node dist/cli/bin.js validate .
```

The CLI installs both `turbo` and `factory` binaries. All commands accept global `--factory <dir>` (default `.`), `--state-dir <dir>` (default `<factory>/.factory-state`), repeatable `--repo-path <owner/name=dir>`, and `--json`:

- `turbo init [dir] [--name <slug>] [--template engineering|growth|markdown-app] [--preset high-quality|cost-efficient] [--forge github|azure-devops]` — Scaffold a new Factory from a bundled starter template.
- `turbo validate [dir]` — Compile & validate the Factory tree, reporting counts for stages, workers, runners, hooks, automations, webhooks, scorers, and benchmarks.
- `turbo visualize [--format mermaid|dot|json] [--output <file>]` — Render the compiled Blueprint graph in Mermaid, Graphviz DOT, or JSON.
- `turbo run --prompt "<text>" [--title "<title>"] [--stage <stage>] [--worker <worker>] [--automation <name>]` — Execute a work item and evaluate eligible scorers upon completion.
- `turbo resume --work-item <id> --gate <gateId> --answer "<text>" [--by <actor>]` — Resume a paused human or merge gate from disk state.
- `turbo followup --work-item <id> --prompt "<text>" [--author <actor>]` — Send a live follow-up steering prompt to resume an active/last worker's warm session.
- `turbo ask --work-item <id> --question "<text>"` — Ask the foreman a read-only question about an active or completed work item.
- `turbo cancel --work-item <id> [--reason "<text>"]` — Cancel an active or paused work item.
- `turbo trigger --provider <provider> --event <event> [--payload <json>]` — Dispatch an inbound event through `AutomationRouter`.
- `turbo pr --forge <github|azure-devops> --owner <owner> --repo <repo> [--project <proj>] --head <branch> --base <branch> --title "<title>" [--body "<text>"] [--checkout <dir>] [--push]` — Safely push a branch (never force-pushing) and open or update a PR.
- `turbo pr-merge --forge <github|azure-devops> --owner <owner> --repo <repo> [--project <proj>] --pr <number> [--method <merge|squash|rebase>] [--title "<text>"] [--evaluate-gate] [--checkout <dir>]` — Merge an open PR directly or evaluate `MergeGatePolicy` before merging.
- `turbo serve [--port <port>] [--host <host>] [--allow-unauthenticated]` — Start the headless `FactoryApiServer` (default port `8080`, `TURBO_API_TOKEN` Bearer auth, non-loopback fail-closed guard) and disk-persisted `CronScheduler` until `SIGINT`/`SIGTERM`.
- `turbo mcp` — Start the stdio JSON-RPC 2.0 `FactoryMcpServer` wired to `FileRunStore` and `DefaultIssueTrackerRegistry`.
- `turbo inspect [--work-item <id>] [--metrics] [--gates]` — Inspect work items, worker runs, events, open gates, scores, or aggregate metrics.
- `turbo score --work-item <id> [--scorer <slug>]` — Run classification scorers against a recorded work item.
- `turbo bench --suite <slug> [--config <name>] [--task <slug>]` — Execute a 40-char SHA benchmark suite and emit a Markdown or JSON report.
- `turbo bench curate --suite <slug> [--sample <n>] [--limit <k>] [--commit-sha <sha40>]` — Mine historical completed work items into a schema-valid 40-char SHA benchmark suite.
- `turbo component <list|validate|eject> [target]` — List bundled/imported components, validate `warp-factory-component-exports.yaml`, or eject `components/core` locally.
- `turbo self-improve [--scorer <slug>] [--min-failures <n>] [--open-pr]` — Propose Factory edits from failed scores on an isolated branch (never auto-merged).
- `turbo swarm <prepare|stage-hooks|check-stage|handoff>` — Bridge Blueprints and `.scratch` batches to Antigravity `/swarm` and the native Swarm UI with zero Web Server overhead.

## Antigravity `/swarm` + Swarm UI Integration (Headless Bridge)

Turbo stays 100% headless (no embedded web UI server) and pairs with Antigravity's native `/swarm` and Swarm UI (`sidecar://swarm/swarm_board/`) via four deterministic subcommands:

```powershell
node dist/cli/bin.js swarm prepare . --prompt "Implement feature X" --plan-out <appData>/brain/<convId>/.system_generated/swarm/plan.json --json
node dist/cli/bin.js swarm stage-hooks --factory . --manifest <manifestPath> --worktree <wtDir> --json
node dist/cli/bin.js swarm check-stage --factory . --stage work.triage --outputs '{"goal":"change","next":"implement","findings":"ok"}' --next-stage implement --json
node dist/cli/bin.js swarm handoff --factory . --manifest <manifestPath> --worktree <wtDir> --review-file <reviewPath> --fix-rounds 0 --json
```

- **Blueprint `--prompt` mode** generates a `WorkItemRecord`, extracts stages/transitions/`outputFields` via `buildBlueprintGraph`, and writes `plan.json` for Swarm UI's `Overview` Hive.
- **`.scratch/**/issues/*.md` batch mode** discovers unblocked `ready-for-agent` tasks and stale `in-progress` items without mutating main checkouts.
- **`stage-hooks` / `handoff`** enforce worktree-pinned `.agents/hooks.json` guards during execution, unstage them idempotently before git checks, persist `git diff` into `FileRunStore`, validate `<review-findings>`, evaluate `x-turbo-mergeGate` sensitive globs, and sync local `refs/heads/<branch>` without pushing.

## Docker Deployment

Copy `.env.example` to `.env`, set `TURBO_API_TOKEN` and any integration credentials (`TEAMS_WEBHOOK_URL`, `GITHUB_TOKEN`, `AZURE_DEVOPS_EXT_PAT`), and start the containerized runtime:

```powershell
docker compose up --build -d
```

The multi-stage `Dockerfile` runs as non-root user `turbo` on port `8080` with `tini`, `git`, `ca-certificates`, and a `HEALTHCHECK` against `http://127.0.0.1:8080/healthz`.

## Progressive Guides

- [Building Blueprints & Components](file:///C:/Users/sanbo/Code/turbo/docs/building-blueprints.md)
- [Evals, Benchmarks & Self-Improvement](file:///C:/Users/sanbo/Code/turbo/docs/evals-and-benchmarks.md)
- [Open Factory Glossary](file:///C:/Users/sanbo/Code/turbo/GLOSSARY.md)

## Verified Software Factory Scenarios (Pillars S1–S7)

Run the 7 behavioral scenario suites and packaging verification via:

```powershell
npm.cmd run test:scenarios
npm.cmd run prove:scenarios
npm.cmd run prove:packaging
```
