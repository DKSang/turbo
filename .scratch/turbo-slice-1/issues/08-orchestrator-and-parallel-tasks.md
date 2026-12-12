# 08: Orchestrator and parallel tasks

**What to build:** Turbo handles all ready tasks in one run. An Orchestrator (Claude Code, Opus 5.5, effort medium) reads them and returns a schema-validated plan of which tasks may run now in parallel and which must wait, using its own judgement including for tasks that share a Fabric Lab workspace, and respecting any `Blocked by:` line in a task. Each task runs in its own worktree; one task's failure does not cancel the others; a task whose prerequisite failed is held back and reported. Spec: user stories 13–18.

**Blocked by:** 05

**Status:** ready-for-agent

- [ ] A malformed Orchestrator plan fails the run fast with a clear error and changes no task status
- [ ] Seam 1 test: two independent tasks run in separate worktrees and both reach `handed-off`
- [ ] Seam 1 test: one task failing leaves the other's outcome unaffected
- [ ] Seam 1 test: a task blocked by a failed task is not started and is reported in the run summary
- [ ] The Orchestrator's plan is recorded in the run's evidence
- [ ] The run summary lists every task's outcome and branch
