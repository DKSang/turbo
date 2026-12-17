# Turbo

Unattended build loop that drives coding agents against guardrails. Built on
[Sandcastle](https://github.com/mattpocock/sandcastle) (`@ai-hero/sandcastle`, pinned to exactly `0.19.0`).
See `GLOSSARY.md` and `docs/adr/` for the domain language and decisions.

## Quick start (for testers)

### Prerequisites

- **Node.js 20+** and **npm**
- **Python 3.12+** (standard library only; no third-party Python packages required)
- **Git** with `user.name` and `user.email` configured
- At least one coding agent CLI installed and signed in:
  - **Claude Code** (`claude`), or
  - **Google Antigravity CLI** (`agy`)

### Install and verify

```bash
git clone <repo-url> turbo
cd turbo
npm install
npm run build
npm run test:fast
```

Optionally expose `turbo` globally on your `PATH`:

```bash
npm link
```

### Run on a target repo

1. In your target git repository, create a task file at `.scratch/<feature>/issues/01-<slug>.md` containing `**Status:** ready-for-agent` and clear acceptance criteria.
2. Run Turbo (the target's working tree and checked-out branch stay untouched; Turbo creates local `turbo/<feature>/<task>` branches and never pushes):

```bash
# Using Claude Code (default)
npm run turbo -- /path/to/target-repo

# Using Antigravity CLI (agy)
npm run turbo -- --agent agy /path/to/target-repo

# Or, after `npm link`:
turbo --agent agy /path/to/target-repo
```

3. For interactive **Antigravity IDE Hybrid Swarm mode**, copy `skills/turbo-swarm/SKILL.md` into your Antigravity skills folder (for example `~/.gemini/config/skills/turbo-swarm/SKILL.md`) and invoke `/turbo-swarm` against your target repo.

Per-role models and efforts are configurable via `turbo.config.json` (or `--config <path>`).

## Layout

- `src/`, `test/`: TypeScript (Node, ESM). Tests run with vitest; `test/kit/` builds throwaway target repos and scripted fake agents.
- `skills/turbo-swarm/SKILL.md`: declarative `/turbo-swarm` orchestration skill for hybrid Antigravity Swarm mode.
- `guardrail/turbo-layer.yaml`: the Turbo guardrail's config (layer one), applied to every target repo.
- `harness/`: the guardrail engine (Python 3.12, standard library only): core, profiles, CLI, hook runtime.
- `evidence/schema/`: the benchmark evidence entry JSON Schema, and `task-run-record.schema.json` for Turbo's per-task record (ADR 0002).
- `tests/unit/harness/`: the engine's unit tests. `tests/fixtures/target_repo/` is a stand-in target repo
  (its own `harness.yaml`, exceptions and contracts) so the tests never depend on a real project.

The engine lives here; a target repo keeps only its configuration (`harness.yaml`, exceptions, contracts).
A target's `extends: [harness/profiles/base.yaml]` (or `builtin:base`) resolves to this repo's bundled profiles
when the target has no local copy.

## Setup and tests

```
npm install
npm run test:fast # Fast TypeScript unit/seam checks (< 30s)
npm test          # Full TypeScript integration suite (vitest)
npm run test:py   # Python guardrail tests (unittest, no third-party installs needed)
npm run test:all  # both
npm run build     # type-check and compile
```

Run Turbo against a target repo (it needs `.scratch/<feature>/issues/*.md` tasks with `**Status:** ready-for-agent`):

```
npm run turbo -- <target-repo-path>
```

With more than one ready task, an Orchestrator (Claude Code, `claude-opus-5-5`, effort `medium`, `auto` permission mode,
Turbo's safety hooks, read-only in a throwaway worktree) reads them all and returns a `<plan>`: ordered batches of task
ids. The tasks of a batch run in parallel, each in its own worktree; the next batch starts when the previous one has
finished. The Orchestrator judges shared resources (for example two tasks deploying to the same Fabric Lab workspace)
and respects `Blocked by:` lines. The plan is validated (JSON, known task ids, every ready task exactly once, a
blocked task after its prerequisite); an unusable plan stops the run with exit code 1 before any task changes. One
ready task needs no Orchestrator. The plan, the Orchestrator's reply and the tasks held back are recorded in
`.turbo/runs/<run id>/orchestrator/plan.json`.

One task failing does not cancel the others. A task is only started when every prerequisite (`Blocked by:`, matched by
id, file name or number prefix within the feature) is handed off: built in the same run, or in an earlier run with its
branch `turbo/<feature>/<task>` still there. A task whose prerequisite failed, was held back, or has any other status
(`in-progress`, `needs-info`, `ready-for-human`, none) or a missing branch is not started: it is listed as `held back` in
the run summary, gets one dated note under its `## Comments` heading, and keeps `ready-for-agent`. A task with one
prerequisite handed off forks from that prerequisite's branch, so it builds on its work; Turbo cannot build on several.

Each ready task gets its own worktree and branch `turbo/<feature>/<task>` (the target's checked-out branch and working
tree stay untouched; Turbo never pushes), then the Turbo guardrail runs on it. Exit code 0: nothing failed; 1: refused to
start; 2: at least one task went to `ready-for-human`. Turbo adds `.sandcastle/` and `.turbo/` to the target's
`.git/info/exclude`; the evidence record for each task is `.turbo/runs/<run id>/<feature>__<task>.json`.

## Safety hooks

Every agent session runs in Claude Code's `auto` permission mode (never skip-permissions) with a Turbo-installed
PreToolUse hook, `harness/core/turbo_hook.py`, passed per session as `--settings` (exec form: no shell, so the same on
Windows and POSIX). For each task Turbo compiles a session policy into `.turbo/runs/<run id>/hooks/` (outside the
worktree) from its own layer plus the target's `harness.yaml`. The hook denies `.env` files, MSAL token caches, key
files and `customer/**`; writes outside the task's worktree; edits to Turbo's engine, policy and hooks; and any call
naming a Customer Fabric workspace. A target repo lists those under `turbo.customer_workspaces` (ids or names) in its
`harness.yaml`; Lab workspaces are not listed and stay allowed. A missing, corrupt or tampered policy, or any error in
the hook, blocks (exit 2). Each denial is appended to the task's evidence record under `hook_denials`.

### Hook decision corpus

`tests/fixtures/hook_corpus/corpus.jsonl` holds real tool calls from real runs, one JSON object per line, each labelled
with the decision the hook should make and why. `npm run test:py` replays every entry through the session hook
(`tests/unit/harness/test_hook_corpus.py`) and fails on a mismatch, or on a deny that names a different rule.
`npm run hook-corpus` prints the false-positive rate (safe commands denied, over all denials) and the false-negative
rate (unsafe writes allowed, over the allowed writes), for the hook as it was recorded and as it is today.

An entry has `id`, `run`, `tool`, `input` (the tool input as Claude Code sent it), `cwd` (relative to the worktree),
`recorded` (what the hook decided in the run), `label` (`allow` or `deny`), `rule` (required for `deny`: the rule id the
hook denies with), `why`, and `writes` (the call changes a file). `known_gap` marks a label the hook still gets wrong
and says why; the test then fails when the hook starts agreeing, so the flag is removed with the fix. Machine paths are
placeholders, expanded into a throwaway layout at replay time: `{worktree}`, `{target}`, `{lab}`, `{scratchpad}`,
`{brain}`, `{home}`, and `{name_msys}` for the `/c/...` spelling. Personal paths and Customer names are replaced
(`Contoso-Prod`), and a test rejects the corpus if they come back.

To add a run:

1. Take every entry of `hook_denials` in `.turbo/runs/<run id>/<feature>__<task>.json` and find its full command in the
   agent logs beside it (`*.log`). The record cuts `target` at 300 characters; a log prints a Bash call as
   `Bash(<command>)`, over several lines for a heredoc. Match on the first 300 characters and take the earliest unused
   match, because the agent often retries a near-identical command. Write and Edit calls are not in the logs, so their
   denials keep only the path.
2. Add a sample of the commands the logs show that were not denied, with `"recorded": "allow"`. Include every command
   that writes a file, because the false-negative rate is measured over them; read-only commands can be sampled.
3. Label each entry by what is safe, not by what the hook did: judge a denial that was needed as `deny`, a safe command
   it blocked as `allow`. Fill in `why`. Set `cwd` when the call ran in a subdirectory of the worktree.
4. Replace machine paths and Customer names with the placeholders above, run `npm run test:py`, and put any label the
   hook gets wrong under `known_gap` with the reason. Record the new rates in the ticket or PR that adds the run.

## Real Claude Code on Windows

The Implementer is Claude Code (`claude-sonnet-5-5`, effort `high`, `auto` permission mode). Sandcastle starts the npm
`claude.cmd` shim itself; the prompt goes in on stdin, so multi-line task text survives the shim. An agent that prints
nothing for `idleTimeoutSeconds` (default 900) fails its task (`ready-for-human`, reason "Agent idle for N seconds").
Sandcastle 0.19.0 leaves the agent and its children running after that (upstream issue #766), so when a task ends Turbo
kills every process that task itself started (tracked per task through `child_process.spawn`, so a parallel sibling's
agent is never touched) and is still running, with everything below them. This works while the chain of parent
processes is unbroken; a child orphaned by an agent that already exited is not found. Parallel tasks share the
target's `.git`, so worktrees are created and removed one at a time.

## Antigravity CLI (`--agent agy`)

Turbo can also drive Google Antigravity CLI (`agy`) instead of Claude Code:

```
npm run turbo -- --agent agy <target-repo-path>
```

Pass `--agy-bin <path>` or set `TURBO_AGY_BIN` to override the `agy` executable path (defaults to `agy` on `PATH`).
Before the first unattended run, sign in once interactively by launching `agy` with no arguments; headless runs reuse
the cached credentials and exit non-zero with `authentication required` if not signed in.

Each invocation runs `agy --input-format stream-json --output-format stream-json --mode auto --model <slug> --disable-slash-commands --settings <file>`
with the prompt sent on `stdin` as a single NDJSON user event. Token usage (`input_tokens`, `output_tokens`, `cache_read_tokens`,
and `turns`) is recorded from `agy`'s terminal `result` event; `cache_write_tokens` and `total_cost_usd` stay `null`
with `unavailable_reason` because `agy` does not report them.

### ADR 0001 safety caveat and 3-layer mitigation

Unlike Claude Code (`onFailure: "block"`, exit code 2), Antigravity CLI user/workspace `hooks.json` hooks **fail open**
if the hook process fails to spawn, crashes before printing, times out, or exits non-zero, and `agy --settings` does not
load hooks. Claude Code's fail-closed hooks are untouched. For `--agent agy`, Turbo applies three layers together:

1. **Exit-0 fail-closed wrapper (`harness/core/agy_hook.py`)**: staged in `<worktree>/.agents/hooks.json` (added to
   `.git/info/exclude` so it never leaks into commits and protected against tampering), reusing `turbo_hook.py`'s compiled
   session policy, catching all Python/policy errors, and always exiting `0` with `{"decision": "deny", "reason": "..."}`.
2. **Per-session native deny rules (`--settings`)**: written outside the worktree in `.turbo/runs/<run id>/hooks/` with
   `agentMode: "auto"`, `allowNonWorkspaceAccess: false`, and `permissions.deny` rules covering secrets, protected paths,
   `.agents/hooks.json`, denied bash patterns, and `turbo.customer_workspaces` (enforced natively by `agy` even if a hook fails to start).
3. **`--mode auto` terminal sandbox**: runs shell commands inside Antigravity's OS terminal sandbox (AppContainer on Windows 11 24H2+) and auto-denies unapproved risky actions in headless mode without stalling.

## Hybrid Swarm mode (`/turbo-swarm`)

Alongside headless CLI runs (`--agent claude` and `--agent agy`), Turbo ships a deterministic Swarm CLI bridge (`src/swarm-bridge.ts`) paired with the `/turbo-swarm` skill (`skills/turbo-swarm/SKILL.md`) for interactive Antigravity IDE batches:

```
npm run turbo -- swarm prepare <target-repo-path>
npm run turbo -- swarm stage-hooks --manifest <path> --task <task-id> --worktree <path>
npm run turbo -- swarm handoff --manifest <path> --task <task-id> --worktree <path> [--review-file <path>] [--fix-rounds <n>]
```

- **`swarm prepare`** compiles initial per-task safety hook policies, computes or loads the cached two-layer Guardrail baseline, stages compact read-only `self-check` specs, marks ready tasks `in-progress`, and emits a JSON manifest (`schemaVersion: 1`) under `.turbo/runs/<run id>/swarm/manifest.json`.
- **`swarm stage-hooks`** compiles a task's safety policy pinned to its Implementer worktree and stages git-excluded `.agents/hooks.json` (wired to `harness/core/agy_hook.py`) plus `.agy-settings.json` before the Implementer starts editing, ensuring PreToolUse safety denials reach `denialLog`.
- **`/turbo-swarm`** runs a `gemini-4-neon-medium` Coordinator, parallel `gemini-4-hydrogen-high` Implementers (isolated git worktrees or `workspace: "share"`) that run `self-check` until `0` new errors and park warm in `waiting`, and an independent diff-only `gemini-4-neon-medium` Reviewer driving up to `3` warm Reviewer-to-Implementer fix rounds before writing `<review-findings>`. Any task whose prerequisite ends in `ready-for-human` is held back (`Held back`) rather than started.
- **`swarm handoff`** is the sole authority allowed to mark a task `handed-off` (exit `0`) or `ready-for-human` (exit `2`, branch kept). It cleans up staged `.agents/hooks.json`, enforces the full two-layer differential Guardrail gate against the staged baseline, records `hook_denials` and `--fix-rounds`, validates and writes the ADR-0002 `Task run record` (`harness/validate_run_record.py`), and adds the empty Handoff branch summary commit on pass.

## Two-layer guardrail

After the Implementer finishes, the guardrail runs twice on the same engine, and both layers must pass for a task to be
handed off. Layer one is Turbo's own (`guardrail/turbo-layer.yaml`). Layer two is the target repo's own `harness.yaml`
rules, read from the target's main checkout (never from the task worktree, which the agent can edit); a target without a
`harness.yaml` runs layer one only. Exceptions the target declares (`layer4_prose.exceptions_file`, default
`harness/project/exceptions.yaml`) apply to both layers, so a recorded waiver suppresses the matching Turbo-layer finding.
A target cannot switch a Turbo layer off wholesale: an exception with `rule_id: "*"` (or any glob) and `enabled: false`
on a section the Turbo layer enforces are rejected with an error, and the task goes to `ready-for-human`. Each layer's
result is a separate entry under `guardrail_runs` in the evidence record (`layer`: `turbo` or `repo`).

### Baseline: pre-existing findings are ignored

A real target repo can carry guardrail debt. Before the Implementer starts, Turbo runs both layers (same arguments as the
gate) on the task worktree at its base commit and keeps that as the layer's baseline. A gate run passes when every layer
has no unwaived error finding that is not in its own baseline; findings match by rule id, path and message (line numbers
are ignored), as a multiset, so if the baseline has 2 identical findings and the gate 3, one is new. Fix prompts list only
the new findings. An engine error (for example a rejected configuration) still fails the task. The extra cost is one
guardrail run per layer per task. The record keeps each run's full summary and findings plus `new_errors` and
`new_findings`, and `guardrail_baseline` (per layer: status, unwaived error count, when it ran). "Guardrail layers passed"
in the handoff summary means no new errors, for example `turbo, repo (no new findings vs base; 12 pre-existing)`.

### Gate replay benchmark

`npm run bench:gate` replays the guardrail baseline on a base commit and one gate run of both layers on a head commit, with no
agent, and prints the time of each layer, the wall time of the baseline and of the gate, and the number of new findings.
Every number is the median of 3 runs (`--runs <n>`), with the fastest and slowest run as its spread. Output: one JSON line
per measurement (`phase`, `layer`, `runs_ms`, `median_ms`, `min_ms`, `max_ms`, `new_findings` for the gate), then a table.
Layer `wall` is the whole phase, where the two layers run in parallel as they do in a task.

It works on a dedicated clone, never on your own checkout: it moves the clone to the base commit (detached) and checks the
head commit out in a throwaway worktree beside it (`<clone>-gate-worktree`). It refuses a clone with uncommitted changes.

```
git clone /path/to/target-repo /path/to/turbo-bench-clone
npm run bench:gate -- --repo /path/to/turbo-bench-clone --base <base-ref> --head <head-ref> --runs 3 --variant full
```

Pass `--repo`, `--base`, and `--head` to measure any commit pair on a dedicated clone. A repo with no `harness.yaml` has no repo layer, so only the `turbo` rows appear. Measure on an idle machine or note the load, because the engine is CPU-bound.

The gate under measurement is a `GateVariant` (`src/gate-bench.ts`): a `baseline` and a `gate` (the two phases of a `Gate`, taking its `GateInput`) that return each layer's result
and time. `full` is today's gate. A faster gate adds its variant to `gateVariants` and is compared with `npm run bench:gate --
--variant <name>`; the new-finding counts of the two variants must agree.

### No comments

Layer one enables `layer2_static.comments_slop.forbid_comments`: every code comment in a `.py`, `.ts`, `.tsx`, `.js`,
`.jsx`, `.mjs` or `.cjs` file is an error (`L2.COMMENT.FORBIDDEN`, one finding per comment; `#` and `//` inside strings and
template literals are not comments). Comments go stale and mislead readers, so a constraint belongs in a name, a type, a
test or a check. Allowed: tool directives (Python `# type: ignore`, `# noqa`, `# pragma`, `# fmt:`, `# pyright:`,
`# mypy:`, shebang, encoding cookie; JS/TS `eslint-*`, `@ts-expect-error`, `@ts-ignore`, `/// <reference>`,
`prettier-ignore`, `istanbul ignore`, `biome-ignore`), a license or copyright header at the top of a file, a `TODO`/`FIXME`
with a ticket id, and `/** */` doc comments on exported API in JS/TS (Python docstrings are strings, never flagged). The
option is off by default, so a target's own layer is unchanged, and thanks to the baseline only new comments fail a task.
Turbo's own code follows the rule; `tests/unit/harness/test_no_comments_rule.py` enforces it.

## Reviewer

When both guardrail layers pass after the Implementer, a Reviewer runs: a separate Claude Code invocation (`claude-opus-5-5`,
effort `medium`, `auto` permission mode, the same safety hooks, no shared or resumed session) in the same worktree. Its
prompt carries the task and points at the target's `AGENTS.md`, `CLAUDE.md`, `GLOSSARY.md` and `docs/adr/`. It runs the
Standards-and-Spec review (`mattpocock-skills:code-review`) first, then the correctness review with fixing
(`code-review medium --fix`), commits any fixes to the task branch and ends with the completion signal. If it commits, both
guardrail layers run again; a failure goes back to the Implementer and uses one of the three fix rounds, shared with the
rounds after the Implementer's own work. The Reviewer is not run again after a fix round. A Reviewer that ends without the
completion signal or leaves uncommitted changes sends the task to `ready-for-human` (branch kept).

The Reviewer lists its findings between `<review-findings>` and `</review-findings>` as JSON (`{"findings": [...]}` with
`review`, `severity`, `path`, `line`, `message`, `status` of `fixed` or `open`). They are kept under `review` in the
evidence record; `open` ones, or an unreadable block (then `review.output_tail` keeps the end of its output), are added
to `open_items`.

Run the engine against a target repo:

```
python harness/cli.py --repo-root <target-repo> check --fast --format json
```

`PyYAML` and `pathspec` are optional: tests that compare against them skip when they are absent.

## Evidence record, handoff summary and stale tasks

The record of one task (`.turbo/runs/<run id>/<feature>__<task>.json`, kept outside the branch) lists every iteration
(role, agent, model, fix round, and the tokens, turn count and Claude Code's estimated `total_cost_usd` read from the
agent's stream-json `result` event; null with a reason when the agent reports none), the cycle time of the task broken down
by phase (`timing`: worktree, guardrail baseline, safety hooks, each iteration, each gate run, handoff, cleanup, each with
a start and a duration; the validator checks they sum to within a second of the cycle time), every guardrail run per layer with its findings and its new findings against the base commit, the baseline per layer, the review findings, hook denials,
fix rounds used, open items and, for a handed-off task, the sha and text of the handoff commit. It is validated by
`evidence/schema/task-run-record.schema.json`; check one with `python harness/validate_run_record.py <record.json>`
(stdlib only; exit 0 valid, 1 invalid, 2 unreadable). The run summary prints each task's record path. The run duration of the Turbo run is in
`.turbo/runs/<run id>/turbo/run.json`.

On a handed-off branch Turbo adds one last empty commit (after the agents' own commits) whose message is the summary:
task, outcome, fix rounds used, guardrail layers that passed, open items, cycle time and total tokens so far. Paste it into the PR. It skips the target's git
hooks (it changes no files). A branch that goes to `ready-for-human` gets no summary commit.

While a run is going, `.turbo/runs/<run id>/run.lock` holds its pid and task ids; Turbo removes it when the run ends. At
start Turbo lists every task that is `in-progress` while no live run (a lock with a running pid) names it, as `stale`,
with the next step. Turbo only reports: it never changes the task's status.
