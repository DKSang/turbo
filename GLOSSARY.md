# Turbo

Turbo is a software factory that turns ready-to-build tasks in a target repo into handoff branches a human can open a PR from. It is built on Sandcastle.

## Language

### The factory

**Turbo**:
The software factory as a whole: everything from picking up a task to leaving a handoff branch.
_Avoid_: Harness (on its own), pipeline, bot

**Target repo**:
A repository Turbo works on. It is separate from Turbo's own repository.
_Avoid_: Project, workspace, host repo

**Build loop**:
The loop that takes a task, runs agent iterations against it, checks the result with the guardrails, and ends in a handoff branch.
_Avoid_: Ralph loop, run

### Work

**Task**:
One unit of work in a target repo, written as a markdown issue labelled `ready-for-agent`.
_Avoid_: Ticket, job, story

**Iteration**:
One invocation of an agent in a fresh context, working on one task.
_Avoid_: Run, loop, attempt

**Agent**:
The coding CLI that Turbo drives in an iteration, for example Claude Code or Antigravity.
_Avoid_: Bot, worker, Ralph

**Handoff branch**:
The branch Turbo leaves for one task: the agent's commits, the guardrail results, and an evidence record. A human opens the PR from it.
_Avoid_: PR, feature branch, output branch

**Plan**:
The Orchestrator's answer for the ready tasks: which tasks go in which batch, in what order, and why.
_Avoid_: Schedule, workflow, pipeline

**Batch**:
A group of tasks in a plan that may be built at the same time. The next batch starts only after the previous one has finished.
_Avoid_: Wave, stage, queue

**Turbo run**:
One invocation of Turbo on a target repo: it plans the ready tasks and builds them batch by batch.
_Avoid_: Session, job, run (on its own)

**Cycle time**:
The wall-clock time of one task, from Turbo picking it up to its handoff branch, broken down by where the time went.
_Avoid_: Duration, lead time, latency

**Run duration**:
The wall-clock time of one Turbo run, from its start until its last batch has finished.
_Avoid_: Cycle time, total time

**Held back**:
Said of a ready task Turbo does not start because a task it is blocked by is not handed off. It keeps its status, so Turbo picks it up again next time, and it is reported with the reason.
_Avoid_: Skipped, blocked, deferred

**Stale task**:
A task marked in progress that no live Turbo is working on, usually because a run crashed. Turbo reports it and never changes it; a human decides what happens next.
_Avoid_: Orphan, stuck task, zombie

**Fix round**:
One return of new guardrail findings to the Implementer to correct. A task gets a fixed number of them in total, whichever agent's work failed the guardrails.
_Avoid_: Retry, repair loop, attempt

### Agent roles

**Orchestrator**:
The agent role that reads the ready tasks and decides which of them may run in parallel and which must wait.
_Avoid_: Planner, scheduler, manager

**Implementer**:
The agent role that writes the code for one task.
_Avoid_: Coder, builder, worker

**Reviewer**:
The agent role that judges an implementer's diff in a separate, fresh context, against the target repo's standards, against what the task asked for, and for correctness bugs, then commits its own fixes to the handoff branch. It is never the agent that wrote the code under review.
_Avoid_: Self-review, checker, judge

### Verification

**Guardrail harness**:
The layered set of deterministic checks (architecture, static, verify, governance) that decides whether a handoff branch is acceptable.
_Avoid_: Harness (on its own), linter, CI

**Turbo guardrail**:
The guardrail harness that ships with Turbo and runs on every target repo.
_Avoid_: Default harness, base harness

**Guardrail baseline**:
Each layer's findings on a task's base commit, run before the Implementer starts. Findings the base already had are pre-existing and ignored; a gate run passes when it has no unwaived error that the baseline lacks (matched by rule, path and message, never line number, as a multiset). Such findings are the only ones a fix round hears about.

**Repo guardrail**:
A target repo's own guardrail rules and declared exceptions, run by Turbo's guardrail engine as a second layer after the Turbo guardrail. Both layers must pass, which means no new findings against the guardrail baseline. The target repo holds configuration only, never its own copy of the engine.
_Avoid_: Local harness, project harness

**Task run record**:
The structured, schema-checked form of one task's evidence record: its iterations (with their tokens, turns and estimated cost), its cycle time by phase, guardrail results, review findings, safety denials, fix rounds and open items.
_Avoid_: Run log, result file

**Customer workspace**:
A Fabric workspace that belongs to a customer, named in the target repo's configuration. Agents may never use one; they may only use Lab workspaces.
_Avoid_: Client workspace, production workspace

**Handoff quality**:
How much human work a handoff branch still needs before its PR can be opened: a verdict (accepted as is, reworked, or rejected) and the minutes of human rework.
_Avoid_: Output quality, success rate, accuracy (on its own)

**False gate failure**:
A new finding that a human judges the task did not cause, such as a pre-existing finding that no longer matches the guardrail baseline. A real finding that merely took a fix round to clear is not one.
_Avoid_: Flaky gate, noise, false positive (on its own)

**Evidence record**:
The written account of one task: what the agents did, which checks ran with what result, and what is left open. It is kept on the developer's machine, outside the handoff branch, and summarised in the branch's final commit message.
_Avoid_: Report, log, summary
