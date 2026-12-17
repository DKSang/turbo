---
name: turbo-swarm
description: Run a multi-task Turbo batch in hybrid Antigravity Swarm mode using Turbo's deterministic CLI bridge (`turbo swarm prepare`, `turbo swarm stage-hooks`, read-only `self-check`, and `turbo swarm handoff`). Use when invoked as `/turbo-swarm` or when asked to run ready Turbo tasks in parallel with warm Reviewer-to-Implementer fix rounds.
---

# Turbo Swarm

Orchestrate parallel coding tasks on a Target repo by pairing Antigravity Swarm (isolated workspaces, live UI, warm fix context, hot model switching) with Turbo's deterministic CLI bridge (Guardrail baseline, staged PreToolUse safety hooks, read-only `self-check`, ADR-0002 Task run record, and mandatory final gate).

## Roles and Models

| Role | Model | Workspace | Responsibility |
| --- | --- | --- | --- |
| Coordinator | `gemini-4-neon-medium` | Target repo or Turbo root (read-only on Target checkout) | Run `swarm prepare`, plan non-conflicting batches, stage hooks via `swarm stage-hooks`, spawn Agents, run `swarm handoff`, clean up |
| Implementer (`1` per task) | `gemini-4-hydrogen-high` | Isolated (`workspace: "share"` or dedicated git worktree) | Implement one Task, run `self-check` until `0` new errors, commit cleanly, wait warm for review fixes |
| Reviewer (`1` shared or per batch) | `gemini-4-neon-medium` | `workspace: "inherit"` (read-only inspection of Implementer worktrees) | Diff-only review against Task spec and repo standards, drive up to `3` warm fix rounds, emit `<review-findings>` |

When the Coordinator is running on a different model and the user wants the standard profile, switch with `swarm{action:"model", model:"gemini-4-neon-medium"}`.

## Workflow

Execute these six steps in order. Do not omit a completion criterion.

### 1. Prepare the Swarm Run

Resolve `<turbo-root>` (where Turbo is built at `dist/src/bin.js`) and `<target-repo>` (must contain `.scratch/<feature>/issues/*.md` with `**Status:** ready-for-agent`).

Run:

```bash
node <turbo-root>/dist/src/bin.js swarm prepare <target-repo>
```

Or from `<turbo-root>`:

```bash
npm run turbo -- swarm prepare <target-repo>
```

Inspect the JSON manifest written to stdout and `<manifestPath>`:

- `schemaVersion` (`1`), `runId`, `runDir`, `manifestPath`, `repoRoot`, `baseBranch`, `baseCommit`, `preparedAt`
- `baselinePath`, `baselineCached`, `baselineSummary`
- `stale[]`: `{ taskId, relPath, branch, branchExists, lastRun? }`
- `tasks[]`: `{ taskId, title, taskPath, relPath, branch, blockedBy, resolvedBlockers, selfCheckSpecPath, selfCheckCommand, policyPath, denialLog }`

**Completion criteria:**
- Exit code is `0`. (Exit `1` means preflight failed; report the error and stop.)
- Report any `stale` tasks to the user without modifying their status.
- If `tasks` is empty (`runId: null`), report that no ready tasks exist and stop.
- Record `manifestPath`, `runDir`, `baseCommit`, and every task entry. Never edit any file inside `.turbo/` or `.scratch/`.

### 2. Plan Batches, Provision Worktrees, and Stage Safety Hooks

Read each task's markdown file (`task.taskPath`) and optional Target repo instruction files (`AGENTS.md`, `CLAUDE.md`, `GLOSSARY.md`, `docs/adr/`). Build a compact read-only Repo context snapshot (top-level layout, present instruction files, key tools) to paste into Implementer briefs so Implementers avoid discovery commands.

Group `tasks` into ordered **batches**:
- Place tasks that are independent (no shared `blockedBy`, no shared Lab workspace or overlapping target files) in the same batch to run in parallel.
- Place any task after every task in `resolvedBlockers` and wait for its prerequisite batch to finish handoff before starting it.

Provision one isolated worktree per task in the active batch and stage PreToolUse safety hooks right after creating each Implementer worktree and before briefing the Implementer:

- **Mode A — Dedicated git worktree (recommended whenever `<target-repo>` is local or external):** Create one git worktree per task off `baseCommit` on a temporary branch so the Target repo's main checkout stays untouched, then stage hooks immediately before spawning the Implementer:

```bash
git -C <target-repo> worktree add -b swarm/<runId>/<task-slug> <target-repo>/.agents/worktrees/<runId>-<task-slug> <baseCommit>
node <turbo-root>/dist/src/bin.js swarm stage-hooks \
  --manifest <manifestPath> \
  --task <taskId> \
  --worktree <target-repo>/.agents/worktrees/<runId>-<task-slug>
```

Spawn Implementers with `workspace: "inherit"` and instruct each Implementer to operate strictly inside its assigned worktree path. (Using a temporary branch lets `swarm handoff` cleanly fast-forward or update `refs/heads/<task.branch>` in `<target-repo>`.)

- **Mode B — Antigravity `workspace: "share"` (when active workspace IS `<target-repo>`):** Spawn each Implementer with `workspace: "share"` (telling it to wait for Coordinator clearance before editing), read its isolated workspace path from `swarm{action:"status"}`, run `turbo swarm stage-hooks --manifest <manifestPath> --task <taskId> --worktree <share-worktree-path>` on that path, then brief/release the Implementer to begin work. Pass that workspace path to the Reviewer and `swarm handoff`. Never kill a `share` Implementer before `swarm handoff` finishes because `kill` deletes its workspace.

What `turbo swarm stage-hooks` enforces deterministically:
- Compiles the task's session safety policy pinned to that exact `<worktreePath>` via `harness/core/turbo_hook.py`.
- Stages git-excluded `<worktreePath>/.agents/hooks.json` wired to `harness/core/agy_hook.py` (recording denials to `task.denialLog`) and writes `.agy-settings.json` outside the worktree.
- Fails closed (exit `1`) if the policy cannot be compiled; do not brief or start an Implementer when `stage-hooks` fails.

**Completion criterion:** Every task in the current batch has an isolated worktree at `baseCommit`, staged PreToolUse hooks from `turbo swarm stage-hooks` (exit `0`), and a non-conflicting batch assignment.

### 3. Spawn Implementers and Run Self-Check

For each task in the active batch (after `turbo swarm stage-hooks` succeeds on its worktree), spawn an Implementer in parallel:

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
1. **Scope and full Task text:** Paste the complete markdown body of `task.taskPath` inline plus the compact Repo context snapshot.
2. **Workspace path:** Exact worktree path and `baseCommit`.
3. **Coding and repo rules:** Follow the Target repo's `AGENTS.md`, `CLAUDE.md`, `GLOSSARY.md`, and `docs/adr/`. Write zero forbidden code comments (put intent in names, types, and tests; tool directives and exported API `/** */` doc comments excepted). Do not use MCP tools.
4. **Mandatory `self-check` gate:** Run the exact `task.selfCheckCommand` inside the task worktree (diff-scoped against the staged Guardrail baseline) and fix every new error until it prints `self-check: PASS` (`0` new errors). Ignore pre-existing findings.
5. **Clean commit and warm park:** Commit all changes on the worktree branch with a clear commit message (leaving `git status --porcelain` empty). Post a terse handoff to `@<reviewer-name>` containing only: `taskId`, worktree path, `HEAD` commit SHA, and `self-check: PASS`. Then call `swarm_wait` (costing `0` tokens while keeping warm context for any Reviewer fix round).
6. **Hard boundaries:** Never read or edit `.scratch/` or `.turbo/`, never tamper with `.agents/hooks.json`, never `git push`, never open a PR, never access Customer workspaces, never touch the Target repo's main checkout.

Spawn the Reviewer (`gemini-4-neon-medium`, `workspace: "inherit"`) alongside or right after the batch starts, giving it:
- `baseCommit`, `runDir`, and the full Task specs for the batch.
- Exact review instructions from Step 4.

**Completion criterion:** Every Implementer in the batch has committed cleanly, passed `self-check`, posted its SHA to `@<reviewer-name>`, and parked in `swarm_wait`.

### 4. Diff-Only Independent Review and Warm Fix Loop

The Reviewer (`gemini-4-neon-medium`) enforces independent, anti-sycophancy verification:

1. **Diff-only grounding:** Inspect changes strictly via `git -C <worktree> diff <baseCommit>..HEAD`, `git -C <worktree> log <baseCommit>..HEAD`, the full Task spec, and the Target repo's standards (`AGENTS.md`, `CLAUDE.md`, `GLOSSARY.md`, `docs/adr/`). Disregard any prose summary or self-assessment posted by the Implementer on the board.
2. **Two review lenses:**
   - `standards-and-spec`: verify every acceptance criterion, doc/naming/comment/evidence hygiene rule, and scope exclusion.
   - `correctness`: verify factual/logical accuracy, edge cases, link integrity, and regressions.
3. **Warm fix loop (`MAX_FIX_ROUNDS = 3`):**
   - When `important` findings exist and `fix_round < 3`, do not edit the worktree directly. Post a numbered list of concrete `important` findings (each with `path`, `line`, problem, and required fix) to `@impl-<short-slug>`.
   - The waiting Implementer wakes with warm context, fixes each item, re-runs `task.selfCheckCommand` until `self-check: PASS`, commits the fix cleanly, posts the new `HEAD` SHA to `@<reviewer-name>`, and returns to `swarm_wait`.
   - Reviewer re-inspects `git -C <worktree> diff <prevSha>..HEAD` and confirms the full `git -C <worktree> diff <baseCommit>..HEAD` resolves every `important` finding.
4. **Structured `<review-findings>` artifact:** When zero `important` findings remain (or after `3` fix rounds), Reviewer writes `<runDir>/swarm/<fileSafe-taskId>.review.txt` containing the final `<review-findings>` block and posts `@coordinator [done] <taskId> | review-file: <path> | fix-rounds: <n> | sha: <headSha>`.

Exact `<review-findings>` JSON format (parsed by `src/review.ts`; the last block in the file wins):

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
- `status`: `"fixed"` (resolved and committed during warm fix rounds) or `"open"` (left for human; added to `open_items` in the Handoff summary)
- Use `{"findings": []}` when there are no findings.

**Completion criterion:** A parseable `<review-findings>` file exists for the task, `git status --porcelain` in the task worktree is clean, and every `important` finding is `fixed` (or `3` rounds exhausted and remaining items recorded as `open`).

### 5. Mandatory Deterministic Handoff

The Coordinator unconditionally runs Turbo's deterministic handoff gate for every task, passing the real `--fix-rounds <n>` count reported by the Reviewer. Never mark a Task `handed-off` or `ready-for-human` manually, and never waive a guardrail error.

```bash
node <turbo-root>/dist/src/bin.js swarm handoff \
  --manifest <manifestPath> \
  --task <taskId> \
  --worktree <worktreePath> \
  --review-file <reviewFilePath> \
  --fix-rounds <n>
```

What `turbo swarm handoff` enforces deterministically:
1. Removes Turbo's staged `.agents/hooks.json` entry from `<worktreePath>`, then checks clean working tree, `baseCommit` ancestry, and at least one commit beyond `baseCommit`.
2. Runs the full two-layer differential Guardrail gate (`turbo` + `repo` layers) against the staged `baseline.json` (ignoring pre-existing findings, failing on any new error).
3. Reads the task's hook `denialLog`, records `--fix-rounds` (default `0`), and parses `--review-file`.
4. **On pass (exit `0`):** writes the empty Handoff branch summary commit, syncs `refs/heads/<task.branch>` into `<target-repo>`, writes and schema-validates the ADR-0002 `Task run record` (`harness/validate_run_record.py`), and updates the task file to `**Status:** handed-off`.
5. **On gate failure (exit `2`):** syncs any Implementer commits to `refs/heads/<task.branch>` (no summary commit, branch preserved intact), writes and validates the `Task run record`, and updates the task file to `**Status:** ready-for-human` with the exact failing findings.

Check exit code and JSON output (`outcome`, `branch`, `evidencePath`, `handoffCommit`, `newErrors`, `hookDenials`, `fixRounds`, `validated: true`).

- If exit `2` occurs due to a new guardrail error and the task has remaining fix budget (`< 3` total rounds), re-run `turbo swarm stage-hooks` on `<worktreePath>`, wake the waiting Implementer with the exact failing findings, re-verify, and re-run `swarm handoff` with the incremented `--fix-rounds` count — otherwise keep the `ready-for-human` outcome and report it clearly to the user.

**Completion criterion:** `swarm handoff` returned `0` or `2` with `validated: true` for every task in the batch.

### 6. Teardown and Next Batch

Perform cleanup ONLY after `swarm handoff` has synced every branch into `<target-repo>`:

1. Kill finished batch Implementers with `swarm{action:"kill", name:"impl-<short-slug>"}`.
2. In dedicated git worktree mode, remove temporary worktrees and temporary branches:
   ```bash
   git -C <target-repo> worktree remove --force <wt-path>
   git -C <target-repo> branch -D swarm/<runId>/<task-slug>
   ```
3. If more batches remain, start the next batch (Step 2) — holding back (`Held back`) any task whose blocker ended in `ready-for-human` (keep its status as `ready-for-agent` and report the reason).
4. When all batches finish, kill the Reviewer (`swarm{action:"kill", name:"<reviewer-name>"}`), verify `git -C <target-repo> status --short` is unchanged, and present a concise summary: task outcomes, Handoff branch names, `Task run record` paths, `fix_rounds`, hook denials, held-back tasks, and any `ready-for-human` reasons.

## Hot Model Switching on Quota Limits

When any Agent fails on quota exhaustion or capacity, or when a `[quota]` low-quota warning arrives:
1. Run `swarm{action:"models"}` to inspect remaining quota.
2. Wait until the Agent is in `waiting` state, then switch its model in place to keep its warm conversation:
   ```text
   swarm{action:"model", name:"<agent-name>", model:"<fallback-model>"}
   ```
   Suggested fallbacks:
   - Implementer (`gemini-4-hydrogen-high`): `claude-sonnet-5-5-high` or `gemini-4-neon-high`
   - Reviewer / Coordinator (`gemini-4-neon-medium`): `claude-opus-5-5-medium` or `gemini-4-carbon-medium`
3. State why you switched models on the board. Never `kill` and `add` an Agent just to change models.

## Safety Invariants (Non-Negotiable)

Enforce these rules deterministically via `turbo swarm stage-hooks` PreToolUse hooks and across Coordinator, Implementers, and Reviewer (ADR-0001):

- **Worktree-pinned PreToolUse hooks:** Always run `turbo swarm stage-hooks` on every Implementer worktree before the Implementer starts work so `harness/core/agy_hook.py` blocks out-of-worktree writes, secret access, engine/artifact tampering, and Customer workspace calls and records denials to `denialLog`.
- **Local Handoff branches only:** Never run `git push`, and never open or merge a PR. Leave Handoff branches local for human review.
- **Zero Customer workspace access:** Never query, reference for live operations, or deploy to any Customer workspace (for example `Contoso-Prod`, or any entry under `turbo.customer_workspaces` in `harness.yaml`). Use Lab workspaces only when explicitly required.
- **No hook, MCP, or artifact tampering:** Never call MCP tools in unattended tasks, never bypass PreToolUse hooks, and never edit `.turbo/` run artifacts (`manifest.json`, `baseline.json`, `self-check` specs, `policy.json`, `denialLog`).
- **Single status authority:** Never edit `**Status:**` lines or `## Comments` inside `.scratch/` manually. Only `turbo swarm prepare` and `turbo swarm handoff` update task files.
- **Untouched Target checkout:** Never commit, stash, reset, or edit tracked files in `<target-repo>`'s main checkout; all edits happen inside isolated task worktrees.
