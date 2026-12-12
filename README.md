# Turbo

Unattended build loop that drives coding agents against guardrails. Built on
[Sandcastle](https://github.com/mattpocock/sandcastle) (`@ai-hero/sandcastle`, pinned to exactly `0.19.0`).
See `GLOSSARY.md` and `docs/adr/` for the domain language and decisions.

## Layout

- `src/`, `test/`: TypeScript (Node, ESM). Tests run with vitest; `test/kit/` builds throwaway target repos and scripted fake agents.
- `guardrail/turbo-layer.yaml`: the Turbo guardrail's config (layer one), applied to every target repo.
- `harness/`: the guardrail engine (Python 3.12, standard library only): core, profiles, CLI, hook runtime.
- `evidence/schema/`: the evidence entry JSON Schema.
- `tests/unit/harness/`: the engine's unit tests. `tests/fixtures/target_repo/` is a stand-in target repo
  (its own `harness.yaml`, exceptions and contracts) so the tests never depend on a real project.

The engine lives here; a target repo keeps only its configuration (`harness.yaml`, exceptions, contracts).
A target's `extends: [harness/profiles/base.yaml]` (or `builtin:base`) resolves to this repo's bundled profiles
when the target has no local copy.

## Setup and tests

```
npm install
npm test          # TypeScript tests (vitest)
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

One task failing does not cancel the others. A task whose prerequisite (`Blocked by:`, matched by id, file name or number
prefix within the feature) failed, was held back, or is still `ready-for-human` from an earlier run is not started: it is
listed as `held back` in the run summary and keeps `ready-for-agent`. A task with one prerequisite built in the same run
forks from that prerequisite's branch, so it builds on its work.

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

## Real Claude Code on Windows

The Implementer is Claude Code (`claude-sonnet-5-5`, effort `high`, `auto` permission mode). Sandcastle starts the npm
`claude.cmd` shim itself; the prompt goes in on stdin, so multi-line task text survives the shim. An agent that prints
nothing for `idleTimeoutSeconds` (default 900) fails its task (`ready-for-human`, reason "Agent idle for N seconds").
Sandcastle 0.19.0 leaves the agent and its children running after that (upstream issue #766), so when a task ends Turbo
kills every process that task itself started (tracked per task through `child_process.spawn`, so a parallel sibling's
agent is never touched) and is still running, with everything below them. This works while the chain of parent
processes is unbroken; a child orphaned by an agent that already exited is not found. Parallel tasks share the
target's `.git`, so worktrees are created and removed one at a time.

## Two-layer guardrail

After the Implementer finishes, the guardrail runs twice on the same engine, and both layers must pass for a task to be
handed off. Layer one is Turbo's own (`guardrail/turbo-layer.yaml`). Layer two is the target repo's own `harness.yaml`
rules, read from the target's main checkout (never from the task worktree, which the agent can edit); a target without a
`harness.yaml` runs layer one only. Exceptions the target declares (`layer4_prose.exceptions_file`, default
`harness/project/exceptions.yaml`) apply to both layers, so a recorded waiver suppresses the matching Turbo-layer finding.
A target cannot switch a Turbo layer off wholesale: an exception with `rule_id: "*"` (or any glob) and `enabled: false`
on a section the Turbo layer enforces are rejected with an error, and the task goes to `ready-for-human`. Each layer's
result is a separate entry under `guardrail_runs` in the evidence record (`layer`: `turbo` or `repo`).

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
