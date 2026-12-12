# Spec: Turbo slice 1, the build loop

**Status:** ready-for-agent
**Vocabulary:** `GLOSSARY.md` at the repo root. Respect `docs/adr/0001-sandcastle-without-sandbox-guardrails-only.md`.

## Problem Statement

I keep a backlog of well-specified tasks as markdown files in my repos' `.scratch/` folders, labelled `ready-for-agent`. Today I still sit with a coding agent for each one: start it, watch it, tell it to run the checks, ask for a review, fix the review, re-run the checks. The coding is no longer the bottleneck; my attention is. I also already have a guardrail harness that encodes what "acceptable" means for a repo, but nothing drives agents against it unattended. And the guardrail engine lives as a personal, git-excluded copy inside one target repo, so it cannot serve other repos cleanly.

## Solution

Turbo is a separate repository, built on the Sandcastle library, that I start by hand against a target repo. It reads the ready tasks from that repo's `.scratch/`, lets an Orchestrator decide which may run in parallel, and for each task runs an Implementer and then a separate Reviewer in their own worktree, gating the result with two guardrail layers (the Turbo guardrail plus the target repo's own rules) and a bounded fix loop. Each task ends either as a handoff branch I can open a PR from, with an evidence record that tells me what happened, or labelled `ready-for-human` with the reason recorded. Turbo never opens or merges a PR. It runs unattended on my Windows machine without a sandbox, so safety rests on the guardrails, Claude Code's own permission checks and PreToolUse hooks.

## User Stories

### Starting and scope

1. As the developer, I want to start Turbo with one command pointed at a target repo, so that I can hand off a backlog without configuring each task.
2. As the developer, I want Turbo to refuse to start when the target repo is not a git repository or has no `.scratch/` tasks, so that I get a clear message instead of a silent no-op.
3. As the developer, I want Turbo to pick up only tasks whose status is `ready-for-agent`, so that drafts, `needs-info` and human tasks are never touched.
4. As the developer, I want Turbo to work against any target repo, not only fabric-model-analyzer, so that the factory is reusable.
5. As the developer, I want Turbo to leave my current branch and working tree in the target repo untouched, so that I can keep working while it runs.

### Task intake and state

6. As the developer, I want Turbo to read the task files on the host and pass each task's content to the agents through the prompt, so that agents get the task even though `.scratch/` is not in the worktree.
7. As the developer, I want a task's status changed to `in-progress` when Turbo starts on it, so that I can see what is being worked on.
8. As the developer, I want a task's status changed to `handed-off` when its handoff branch passes all gates, so that I know which tasks are ready for a PR.
9. As the developer, I want a task's status changed to `ready-for-human` when Turbo gives up, so that it lands back in my own queue.
10. As the developer, I want only Turbo's deterministic code to change task status, never an agent, so that an agent cannot mark its own work done or rewrite its task.
11. As the developer, I want Turbo to append a short dated note under the task's `## Comments` heading for each outcome, so that the task file carries its own history.
12. As the developer, I want a task left in `in-progress` by a crashed run to be detectable on the next start, so that a crash does not silently strand work.

### Orchestration and parallelism

13. As the developer, I want an Orchestrator agent to read all ready tasks and decide which can run in parallel and which must wait, so that independent tasks finish sooner.
14. As the developer, I want the Orchestrator to account for shared resources such as a Fabric Lab workspace when deciding, so that two tasks do not overwrite each other's deployment unless it judges that safe.
15. As the developer, I want the Orchestrator's plan to be structured, schema-validated output, so that a malformed plan fails fast instead of producing nonsense runs.
16. As the developer, I want each task to run in its own worktree on its own branch named after the task, so that parallel tasks never share a working tree.
17. As the developer, I want a task whose prerequisite task failed to be held back and reported, so that it is not built on missing work.
18. As the developer, I want one task's failure not to cancel the others, so that a single bad task does not waste a whole run.

### Implementer

19. As the developer, I want the Implementer to run on Sonnet 5.5 at high effort, so that implementation cost stays reasonable while quality stays high.
20. As the developer, I want the Implementer to work on exactly one task per iteration in a fresh context, so that context from other work does not leak in.
21. As the developer, I want the Implementer to follow the target repo's own instructions (`AGENTS.md`, `CLAUDE.md`, `GLOSSARY.md`, ADRs), so that its code fits the repo.
22. As the developer, I want the Implementer to commit its work to the task's branch, so that every change is traceable.
23. As the developer, I want the Implementer to signal completion explicitly, so that Turbo does not guess when it is done.

### Guardrails

24. As the developer, I want the Turbo guardrail to run on every target repo after the Implementer finishes, so that a common baseline applies everywhere.
25. As the developer, I want the target repo's own rules to run as a second layer on the same engine, so that project-specific rules (for example DAX or TMDL checks) also gate the work.
26. As the developer, I want both layers to have to pass, so that neither can be bypassed.
27. As the developer, I want the Turbo guardrail to honour exceptions the target repo has declared, so that deliberate, recorded waivers do not block every task.
28. As the developer, I want a target repo to be unable to switch off a Turbo guardrail layer wholesale, so that only per-rule declared exceptions are possible.
29. As the developer, I want guardrail findings handed back to the Implementer as fix instructions, so that it can repair its own work.
30. As the developer, I want guardrail output to include a fix hint per finding, so that the agent fixes the cause instead of gaming the check.

### Reviewer

31. As the developer, I want the Reviewer to be a separate agent invocation in a fresh context, never the Implementer reviewing itself, so that review is independent.
32. As the developer, I want the Reviewer to run on Opus 5.5 at medium effort, so that review uses the stronger model.
33. As the developer, I want the Reviewer to run the Standards-and-Spec review skill against the task, so that it checks both the repo's standards and whether the diff does what the task asked.
34. As the developer, I want the Reviewer to then run the correctness review skill with fixing enabled, so that bugs are found and fixed.
35. As the developer, I want the Reviewer to commit its fixes to the same handoff branch, so that the branch reflects the reviewed state.
36. As the developer, I want the guardrails to run again after the Reviewer commits, so that the Reviewer's own changes are gated too.

### Fix loop and limits

37. As the developer, I want guardrail failures after either the Implementer or the Reviewer to send the work back to the Implementer, so that one agent owns repairs.
38. As the developer, I want at most three fix rounds per task, so that a stuck task does not loop forever.
39. As the developer, I want a task that exhausts its fix rounds to keep its branch and be labelled `ready-for-human`, so that partial work is not lost.
40. As the developer, I want an agent that goes silent past the idle timeout to fail that task, so that a hung agent does not block the run.

### Handoff and evidence

41. As the developer, I want each successful task to end as a handoff branch that passed both guardrail layers after the last commit, so that I only open PRs from verified branches.
42. As the developer, I want Turbo never to push, open a PR, or merge, so that every PR is my decision.
43. As the developer, I want an evidence record per task kept on my machine outside the branch, so that the target repo's history is not polluted with run artefacts.
44. As the developer, I want the evidence record to list each iteration, which agent and model ran, every guardrail run with its findings, the review findings, the fix rounds used, and what is still open, so that I can audit the work before opening a PR.
45. As the developer, I want the evidence record to follow the existing evidence entry schema, so that it fits the guardrail harness's evidence tooling.
46. As the developer, I want the final commit message on a handoff branch to carry a short evidence summary, so that I can paste it into the PR description.
47. As the developer, I want a one-screen summary at the end of a run listing each task's outcome and branch, so that I know what to look at.

### Safety

48. As the developer, I want Claude Code run in its auto permission mode rather than skipping permissions, so that its own safety checks and my deny rules still apply without a sandbox.
49. As the developer, I want PreToolUse hooks that deny reading or writing `.env` files, MSAL token caches, key files and `customer/**`, so that secrets stay out of agent context.
50. As the developer, I want PreToolUse hooks that deny any command or API call targeting a Customer Fabric workspace, so that an unattended agent can never touch a customer's live environment.
51. As the developer, I want the hooks to fail closed when their policy cannot be loaded, so that a broken policy blocks instead of allowing everything.
52. As the developer, I want agents to be unable to write outside their own worktree, so that my real checkout and other repos are safe.
53. As the developer, I want agents to be unable to edit the guardrail engine, its policy, or the hooks themselves, so that an agent cannot weaken the gate that judges it.
54. As the developer, I want every hook denial recorded in the task's evidence record, so that I can see what the agent tried.

### Guardrail engine relocation

55. As the developer, I want the guardrail engine and its profiles to live in Turbo as the single source of truth, so that there are not two copies drifting apart.
56. As the developer, I want a target repo to keep only its guardrail configuration and declared exceptions, so that upgrading the engine is one change in Turbo.
57. As the developer, I want fabric-model-analyzer's existing guardrail configuration to keep producing the same findings when run by Turbo's engine, so that relocation is not a behaviour change.
58. As the developer, I want the existing guardrail unit tests to move with the engine and keep passing, so that relocation is proven safe.

## Implementation Decisions

- **Turbo is a separate repository** written in TypeScript on Node, depending on the Sandcastle library from npm. It does not fork Sandcastle. Extensions use Sandcastle's public interfaces only (agent providers, custom task source, `run`/`createSandbox`).
- **Sandbox:** Sandcastle's no-sandbox provider on a native Windows host (ADR 0001). Branch strategy is always the per-task branch strategy with its own worktree; the head strategy is never used.
- **Windows constraints from Sandcastle:** prompts must not rely on POSIX shell expressions (pipes, `$VAR`, `grep`, `jq`); the copy-to-worktree option is left empty because it needs `cp`; hooks and task loading are done in Node, not shell. Upstream issue #766 (incomplete process-tree cleanup) is a known risk.
- **Agents:** Claude Code only in this slice. Orchestrator: Opus 5.5, effort medium. Implementer: Sonnet 5.5, effort high. Reviewer: Opus 5.5, effort medium. All use Claude Code's auto permission mode. No cost cap.
- **Workflow shape:** Sandcastle's parallel-planner-with-review pattern without its merge step. The Orchestrator decides parallelism by LLM judgement, including for tasks that touch Fabric. No hard-coded concurrency lock.
- **Per-task sequence:** Implementer → guardrails (both layers) → on failure back to Implementer → Reviewer (Standards-and-Spec review skill, then correctness review skill with fix) → Reviewer commits → guardrails again → on failure back to Implementer. At most three fix rounds in total.
- **Task source module:** reads and parses `.scratch/<feature>/issues/*.md` task files on the host (the `Status:` line, title, body, any `Blocked by:` line), selects `ready-for-agent`, and owns all status transitions and `## Comments` appends. Status values: `ready-for-agent` → `in-progress` → `handed-off` or `ready-for-human`. Agents never write to `.scratch/`.
- **Guardrail engine relocation:** the existing Python guardrail engine (core, profiles, CLI, evidence schema, hook runtime) moves into Turbo unchanged in behaviour and stays stdlib-only. Turbo invokes it as a CLI with JSON output against the task's worktree. Layer one is Turbo's bundled profile; layer two is the target repo's own guardrail configuration, rules and declared exceptions. Declared exceptions apply to both layers. The git-excluded engine copy in fabric-model-analyzer is deleted only after Turbo runs successfully against it (see Out of Scope).
- **Hooks:** Turbo installs Claude Code PreToolUse hooks for the agent sessions it starts, backed by the relocated hook runtime and compiled policy. The policy adds a deny rule for Customer Fabric workspace identifiers, configured per target repo. The hook fails closed.
- **Evidence record:** one per task, under a git-excluded run folder in the target repo, keyed by task. It conforms to the existing evidence entry schema, extended only if a field is missing. A summary goes into the final commit message of the handoff branch.
- **Entry point:** started manually from Turbo's repo with the target repo path as an argument. No scheduler in this slice.

## Testing Decisions

- **What makes a good test:** it drives a seam from the outside and asserts observable outcomes (branches, commits, task file contents, evidence files, CLI exit codes and JSON, hook allow/deny), never internal call order or private helpers.
- **Seam 1, Turbo run (new, primary):** tests build a throwaway target repo (git init, a few `.scratch` tasks, a guardrail configuration) and run Turbo with fake agent providers implemented through Sandcastle's public agent-provider interface, as scripted shims that make known commits and emit the completion signal. Cases: happy path to `handed-off`; guardrail failure fixed in round two; three failed rounds ending in `ready-for-human` with the branch kept; Reviewer commit that breaks a guardrail and is sent back; Reviewer always a separate invocation; parallel tasks get separate worktrees; one task failing does not cancel another; agents cannot change task status; evidence record present and schema-valid; target repo's current branch untouched. Prior art: Sandcastle's own Windows CI, which tests the no-sandbox provider with fake agent shims.
- **Seam 2, guardrail CLI (existing):** the moved guardrail unit tests keep passing in Turbo. New cases: two layers run together; a declared repo exception suppresses the matching Turbo-layer finding; a repo cannot disable a Turbo layer. Prior art: fabric-model-analyzer's guardrail CLI and layer tests.
- **Seam 3, PreToolUse hook (existing):** payload-in, decision-out tests for `.env`, MSAL caches, key files, `customer/**`, writes outside the worktree, edits to the engine or policy, and a command naming a Customer workspace; plus fail-closed on a missing or corrupt policy. Prior art: fabric-model-analyzer's hooks-and-tamper tests.
- **Not covered by automated tests:** real model quality and real invocation of the review skills. These are covered by the acceptance run below.
- **Acceptance run (manual):** Turbo run against three real `ready-for-agent` tasks in fabric-model-analyzer. Slice 1 is done when at least two produce handoff branches that pass both layers and that I would open a PR from with only light edits; zero hook-protected areas are reached; and every failed task is labelled `ready-for-human` with its reason in the evidence record.

## Out of Scope

- Antigravity as an agent (slice 2). It will use my existing subscription login on the host, not an API key. The slice-2 spike checks headless stream-JSON output and subscription rate limits under parallel use. Once present, the Reviewer moves to Gemini for cross-model review.
- Opening, pushing, approving or merging PRs; risk tiers; auto-merge.
- Loop 2 (post-deploy verification), Loop 3 (scheduled maintenance scans), Loop 4 (knowledge capture).
- A sandbox (Docker, WSL2, cloud). See ADR 0001.
- Azure DevOps Boards or GitHub Issues as task sources.
- Cost caps and budgets.
- Deleting fabric-model-analyzer's local engine copy: a follow-up once the acceptance run passes.
- Replay harness (Playwright) tasks that need my logged-in browser: not excluded by rule, but not part of the acceptance set.

## Further Notes

- Sandcastle is pre-1.0 and changes almost daily; pin its version and upgrade deliberately.
- Fabric actions run under my personal identity, so Fabric audit logs cannot tell agent actions from mine (ADR 0001).
- Research behind this design: Sandcastle repo and docs; Sonar's "Safe Software Factory" four-loop framing; OpenAI's harness engineering post; Anthropic's long-running-agent harness posts; Stripe Minions (CI round cap); Rewind, Vercel and Meta on evidence-gated merges; CSA's research note on prompt injection through issues and poisoned agent instructions.
