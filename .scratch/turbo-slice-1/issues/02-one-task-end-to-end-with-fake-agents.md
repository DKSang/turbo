# 02: One task end to end with fake agents

**What to build:** The thinnest complete build loop, proven entirely by automated tests. Started with one command against a target repo path, Turbo finds one `ready-for-agent` task in the target repo's `.scratch/`, marks it `in-progress`, runs an Implementer in its own worktree on the task's branch (Sandcastle no-sandbox provider, per-task branch strategy, never head), runs the Turbo guardrail on the result, and on a pass marks the task `handed-off`, writes a minimal evidence record in the target repo's git-excluded run folder, and prints a one-screen run summary. Alongside it, the Seam 1 test kit: a builder for throwaway target repos (git init, `.scratch` tasks, guardrail configuration) and scripted fake agent providers written against Sandcastle's public agent-provider interface. Spec: user stories 1–10, 16, 20, 22–24, 41–43, 47.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Starting Turbo on a non-git folder, or one with no `.scratch` tasks, exits non-zero with a clear message
- [ ] Only tasks with status `ready-for-agent` are picked; others are left byte-for-byte unchanged
- [ ] Task content is read on the host and passed to the agent through the prompt; the agent never needs `.scratch/` in its worktree
- [ ] The task runs in its own worktree on a branch named after the task; the target repo's current branch and working tree are untouched afterwards
- [ ] A fake Implementer's commit lands on the task branch; the Turbo guardrail runs against that worktree via its JSON CLI
- [ ] On a guardrail pass the task's status becomes `handed-off`; status changes are made only by Turbo's code
- [ ] A minimal evidence record (task, agent, guardrail result) is written outside the branch
- [ ] Turbo never pushes, opens a PR or merges
- [ ] Prompts and task loading use no POSIX shell expressions and the copy-to-worktree option is unused (Windows constraints from ADR 0001)
- [ ] All of the above are covered by Seam 1 tests using fake agents and pass on Windows
