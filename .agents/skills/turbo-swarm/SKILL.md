---
name: turbo-swarm
description: Run Open Factory v0.2.0 Blueprint or multi-task .scratch batches in hybrid Antigravity /swarm mode using Turbo's deterministic CLI bridge (`turbo swarm prepare`, `turbo swarm stage-hooks`, `turbo swarm check-stage`, and `turbo swarm handoff`) with native Swarm UI plan.json integration. Use when invoked as `/turbo-swarm` or when asked to orchestrate Blueprint stages or ready .scratch tasks in parallel with warm Reviewer-to-Implementer fix rounds.
---

# Turbo Swarm (`v0.2.0`)

Orchestrate parallel coding tasks or Blueprint workflows on a Target repo by pairing Antigravity's native `/swarm` and Swarm UI (`sidecar://swarm/swarm_board/`) with Turbo's headless `v0.2.0` CLI bridge (`node <turbo-root>/dist/cli/bin.js swarm ...`): deterministic Blueprint/issue planning, native `plan.json` Hive output, staged `.agents/hooks.json` PreToolUse safety hooks, stage contract enforcement (`check-stage`), `FileRunStore` diff persistence, and mandatory fail-closed `handoff`.

## Roles and Models

| Role | Model | Workspace | Responsibility |
| --- | --- | --- | --- |
| Coordinator | `gemini-4-neon-medium` | Target/Factory repo (read-only on main checkout) | Run `swarm prepare` (with `--plan-out`), provision worktrees, run `swarm stage-hooks`, spawn Agents, run `swarm handoff`, clean up |
| Implementer (`1` per task or stage) | `gemini-4-hydrogen-high` | Isolated (`workspace: "share"` or dedicated git worktree) | Implement task/stage, validate stage outputs with `swarm check-stage`, commit cleanly, wait warm in `swarm_wait` |
| Reviewer (`1` shared or per batch) | `gemini-4-neon-medium` | `workspace: "inherit"` (read-only inspection of Implementer worktrees) | Diff-only review against spec and `AGENTS.md`, drive up to `3` warm fix rounds, emit `<review-findings>` |

When the Coordinator is running on a different model and the user wants the standard profile, switch with `swarm{action:"model", model:"gemini-4-neon-medium"}`.

## Workflow

Execute these six steps in order. Do not omit a completion criterion.

### 1. Prepare the Swarm Run (`turbo swarm prepare`)

Resolve `<turbo-root>` (where Turbo is built at `dist/cli/bin.js`) and `<appData>/brain/<convId>/.system_generated/swarm/plan.json` for native Swarm UI `Overview` Hive integration.

Choose **Mode A (Blueprint Prompt Mode)** or **Mode B (Issue Batch Mode)**:

#### Mode A: Blueprint Prompt Mode (`--prompt`)

```bash
node <turbo-root>/dist/cli/bin.js swarm prepare <factoryDir> \
  --prompt "<user request>" \
  [--title "<short title>"] \
  [--entry-stage <stagePath>] \
  [--target-repo <targetRepoDir>] \
  --plan-out <appData>/brain/<convId>/.system_generated/swarm/plan.json \
  --json
```

Creates a `running` `WorkItemRecord` in `FileRunStore`, extracts `blueprintGraph`, ordered `stages[]` (`outputFields`, `gates`, `transitions`), `workers`, and `planJson` (`goal.title` 4-8 words, `goal.line` <= 12 words, `tasks`, and 1-6 outcome `threads`), writes `<stateDir>/swarm/<runId>/manifest.json`, and atomically writes `plan.json` to `--plan-out`.

#### Mode B: Issue Batch Mode (`.scratch/**/issues/*.md`, omit `--prompt`)

```bash
node <turbo-root>/dist/cli/bin.js swarm prepare <factoryDir> \
  [--target-repo <targetRepoDir>] \
  --plan-out <appData>/brain/<convId>/.system_generated/swarm/plan.json \
  --json
```

Scans `<targetRepo>/.scratch/**/issues/*.md` for `**Status:** ready-for-agent` and `in-progress` items:
- Reports `stale[]` (`in-progress` items) without mutating them.
- Excludes tasks with unresolved `**Blocked-By:**` references into `blocked[]`.
- Creates one `WorkItemRecord` per unblocked `ready-for-agent` task, groups independent tasks + `reviewer` into `planJson` `threads`, writes `manifest.json` + `--plan-out`, or returns `{ schemaVersion: "0.2.0", runId: null, stale, tasks: [] }` (`exit 0`) when no ready tasks exist.

**Completion criteria:**
- Exit code is `0`. (Exit `1` means preflight/compile failed; report the error and stop.)
- Report any `stale` or `blocked` tasks to the user without modifying their status.
- If `tasks` is empty in Batch Mode (`runId: null`), report that no ready tasks exist and stop.
- Never edit any file inside `.factory-state/` or `.scratch/` manually.

### 2. Provision Worktrees and Stage Safety Hooks (`turbo swarm stage-hooks`)

Read each task/stage prompt and Target repo instruction files (`AGENTS.md`, `CLAUDE.md`, `GLOSSARY.md`, `docs/adr/`). Build a compact read-only Repo context snapshot to paste into Implementer briefs so Implementers avoid redundant discovery commands.

Provision one isolated worktree per concurrent task/worker off `baseCommit` and stage fail-closed PreToolUse hooks BEFORE briefing or starting the Implementer:

- **Dedicated git worktree (recommended):**

```bash
git -C <targetRepo> worktree add -b swarm/<runId>/<task-slug> <targetRepo>/.agents/worktrees/<runId>-<task-slug> <baseCommit>
node <turbo-root>/dist/cli/bin.js swarm stage-hooks \
  --factory <factoryDir> \
  --manifest <manifestPath> \
  [--task <taskId>] \
  [--work-item <workItemId>] \
  [--worker <workerName>] \
  --worktree <worktreePath> \
  --json
```

- **Antigravity `workspace: "share"` (when active workspace IS `<targetRepo>`):** Spawn the Implementer with `workspace: "share"` (instructing it to wait for Coordinator clearance before editing), read its isolated path from `swarm{action:"status"}`, run `swarm stage-hooks --worktree <share-worktree-path> ...`, then brief/release it. Never kill a `share` Implementer before `swarm handoff` finishes because `kill` deletes its workspace.

What `turbo swarm stage-hooks` enforces deterministically:
- Compiles factory and worker Cursor-format hooks, MCP server allowlists, and `computerUse` policy into `<worktreePath>/.agents/hooks.json` under `"open-factory-hooks"` with `.git/info/exclude` protection.
- Fails closed (`exit 1`) if hooks or worker configuration are invalid; never start an Implementer when `stage-hooks` fails.

**Completion criterion:** Every active worktree exists at `baseCommit` and has `swarm stage-hooks` exit `0`.

### 3. Spawn Implementers, Validate Stages (`check-stage`), and Flag Screenshots

Spawn Implementers in parallel (one per independent task or active Blueprint branch):

```text
swarm{
  action: "add",
  name: "impl-<short-slug>",
  model: "gemini-4-hydrogen-high",
  workspace: "inherit" | "share",
  brief: "<self-contained brief below>"
}
```

Include all of the following in every Implementer brief:
1. **Scope and Task/Stage spec:** Full task markdown body or Blueprint stage prompt, `outputFields`, `transitions`, and compact Repo context snapshot.
2. **Workspace path:** Exact `<worktreePath>` and `baseCommit`.
3. **Repo rules:** Follow `AGENTS.md`, `CLAUDE.md`, `GLOSSARY.md`, and `docs/adr/`. Zero forbidden `//` or narrative `/* */` comments in `src/` or `test/`. Do not call unauthorized MCP tools.
4. **Blueprint stage contract enforcement (`check-stage`):** In Blueprint mode, validate stage outputs, next transition, and optional verification command before advancing:
   ```bash
   node <turbo-root>/dist/cli/bin.js swarm check-stage \
     --factory <factoryDir> \
     --stage <stagePath> \
     --outputs '<json>' \
     [--next-stage <targetStage>] \
     [--worktree <worktreePath>] \
     [--work-item <workItemId>] \
     [--verify-cmd "<cmd>"] \
     --json
   ```
5. **Screenshot timeline convention (UI/visual tasks only):** When the user asked for a visual/UI/layout change, save full-window screenshots under the worker's own `<appData>/brain/<convId>/` folder (same screen, size, and theme, no crops or diffs) and flag each step on its own line in the board post:
   ```text
   Screenshot: <absolute path> | what changed, at most 10 words
   ```
   Skip screenshots for backend, infra, data, or docs work.
6. **Clean commit and warm park:** Commit all changes on the worktree branch (leaving `git status --porcelain` empty). Post a terse handoff to `@<reviewer-name>` with `taskId`/`workItemId`, `<worktreePath>`, `HEAD` SHA, and verification proof, then call `swarm_wait` (costing `0` tokens while keeping warm context for fix rounds).
7. **Hard boundaries:** Never read or edit `.scratch/` or `.factory-state/`, never tamper with `.agents/hooks.json`, never `git push`, never open a PR, and never touch the Target repo's main checkout.

Spawn the Reviewer (`gemini-4-neon-medium`, `workspace: "inherit"`) alongside the batch with `baseCommit`, `<stateDir>`, and task specs.

**Completion criterion:** Every Implementer in the batch has committed cleanly, passed `check-stage` / verification, posted its SHA to `@<reviewer-name>`, and parked in `swarm_wait`.

### 4. Diff-Only Independent Review and Warm Fix Loop

The Reviewer enforces independent, anti-sycophancy verification:

1. **Diff-only grounding:** Inspect strictly via `git -C <worktreePath> diff <baseCommit>..HEAD`, `git -C <worktreePath> log <baseCommit>..HEAD`, task specs, and Target repo standards. Disregard Implementer self-assessments.
2. **Two review lenses:**
   - `standards-and-spec`: acceptance criteria, `AGENTS.md` comment/type/boundary rules, and scope fidelity.
   - `correctness`: logic, edge cases, error handling, and regressions.
3. **Warm fix loop (`MAX_FIX_ROUNDS = 3`):**
   - If `important` findings exist and `fix_round < 3`, post numbered findings (`path`, `line`, problem, required fix) to `@impl-<short-slug>`.
   - The Implementer wakes warm, fixes each item, re-runs verification, commits cleanly, posts the new `HEAD` SHA to `@<reviewer-name>`, and calls `swarm_wait`.
4. **Structured `<review-findings>` artifact:** When zero `important` findings remain (or after `3` fix rounds), Reviewer writes `<stateDir>/swarm/<safe-id>.review.txt` containing the final `<review-findings>` block and posts `@coordinator [done] <taskId> | review-file: <path> | fix-rounds: <n> | sha: <headSha>`.

Exact `<review-findings>` JSON format (the last block in the file wins):

```text
<review-findings>
{"findings": [{"review": "standards-and-spec", "severity": "important", "path": "src/example.ts", "line": 12, "message": "what was wrong", "status": "fixed"}]}
</review-findings>
```

Field contract:
- `review`: `"standards-and-spec"` or `"correctness"`
- `severity`: `"important"`, `"pre_existing"`, or `"nit"` (required)
- `path`: relative file path (optional)
- `line`: positive integer line number (optional)
- `message`: non-empty string (required)
- `status`: `"fixed"` or `"open"` (required for `"important"` to pass gate; any `"important"` finding with `status !== "fixed"` fails the gate)
- Use `{"findings": []}` when there are no findings.

**Completion criterion:** A parseable `<review-findings>` file exists, `git status --porcelain` is clean, and every `important` finding is `fixed` (or `3` rounds exhausted with remaining items marked `open`).

### 5. Mandatory Deterministic Handoff (`turbo swarm handoff`)

Run Turbo's deterministic handoff gate for every task, passing the real `--fix-rounds <n>` reported by the Reviewer. Never mark a task `handed-off` or `ready-for-human` manually.

```bash
node <turbo-root>/dist/cli/bin.js swarm handoff \
  --factory <factoryDir> \
  --manifest <manifestPath> \
  [--task <taskId>] \
  [--work-item <workItemId>] \
  --worktree <worktreePath> \
  [--review-file <reviewFilePath>] \
  [--fix-rounds <n>] \
  [--verify-cmd "<cmd>"] \
  [--target-repo <targetRepoDir>] \
  --json
```

What `turbo swarm handoff` enforces deterministically:
1. Idempotently removes `"open-factory-hooks"` from `<worktreePath>/.agents/hooks.json` (deleting `.agents/hooks.json` and empty `.agents` if no other hooks remain), cleans `.factory-hooks` and `.git/info/exclude`, and cleans `<stateDir>/swarm-hooks/` metadata BEFORE checking git status.
2. Verifies clean working tree (`git status --porcelain` empty), `baseCommit` ancestry, and at least one commit ahead of `baseCommit`.
3. Captures unified `git diff <baseCommit>..HEAD`, records a `WorkerRunRecord`, and persists the diff via `saveRunDiff` in `FileRunStore`.
4. Validates `--review-file` (`<review-findings>` schema; any `"important"` finding with `status !== "fixed"` marks gate failed -> `exit 2`), runs `--verify-cmd` if provided (non-zero -> `exit 2`), and evaluates `DefaultMergeGateEvaluator` local diff/sensitive-glob rules (`requiresHumanApproval: true` if `x-turbo-mergeGate` sensitive globs match).
5. Syncs `<worktreePath> HEAD` to local `refs/heads/<branch>` in `<targetRepo>` without touching `<targetRepo>`'s checked-out branch and NEVER running `git push`.
6. **On pass (`exit 0`):** updates `WorkItemRecord` to `completed` and `.scratch` task markdown to `**Status:** handed-off`.
7. **On gate failure (`exit 2`):** updates `WorkItemRecord` to `waiting_human` with an open `handoff` `GateCheckpoint` and `.scratch` task markdown to `**Status:** ready-for-human`.

If `exit 2` occurs with remaining fix budget (`< 3` rounds), re-run `swarm stage-hooks`, wake the Implementer with the exact failing reasons, re-verify, and re-run `swarm handoff` with incremented `--fix-rounds`.

**Completion criterion:** `swarm handoff` returned `0` or `2` for every task.

### 6. Teardown and Next Batch

Perform cleanup ONLY after `swarm handoff` has synced every branch into `<targetRepo>`:

1. Kill finished batch Implementers with `swarm{action:"kill", name:"impl-<short-slug>"}`.
2. Remove temporary git worktrees and temporary branches:
   ```bash
   git -C <targetRepo> worktree remove --force <wt-path>
   git -C <targetRepo> branch -D swarm/<runId>/<task-slug>
   ```
3. If more batches remain, run `swarm prepare` / start the next batch.
4. When all batches finish, kill the Reviewer, verify `git -C <targetRepo> status --short` is unchanged, and present a concise summary: outcomes, local handoff branches, `workItemId` / `diffPath` references, `fixRounds`, `requiresHumanApproval`, and any `ready-for-human` reasons.

## Hot Model Switching on Quota Limits

When any Agent fails on quota exhaustion or capacity, or when a `[quota]` warning arrives:
1. Run `swarm{action:"models"}` to inspect remaining quota.
2. Wait until the Agent is in `waiting` state, then switch its model in place to preserve warm conversation context:
   ```text
   swarm{action:"model", name:"<agent-name>", model:"<fallback-model>"}
   ```
3. State why you switched models on the board. Never `kill` and `add` an Agent just to change models.

## Safety Invariants (Non-Negotiable)

- **Worktree-pinned PreToolUse hooks:** Always run `turbo swarm stage-hooks` before an Implementer starts work.
- **Local Handoff branches only:** Never run `git push`, and never open or merge a PR.
- **Zero Customer workspace access:** Never query or deploy to Customer workspaces; use Lab/local worktrees only.
- **No hook or artifact tampering:** Never bypass PreToolUse hooks or manually edit `.factory-state/` artifacts.
- **Single status authority:** Never edit `**Status:**` inside `.scratch/` manually; only `turbo swarm handoff` updates task status.
- **Untouched Target checkout:** Never commit, stash, reset, or edit tracked files in `<targetRepo>`'s main checkout.
