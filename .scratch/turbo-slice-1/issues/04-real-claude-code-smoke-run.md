# 04: Real Claude Code and a smoke run on a toy repo

**What to build:** Turbo drives the real Claude Code CLI as the Implementer (Sonnet 5.5, effort high, auto permission mode, hooks from ticket 03) on a native Windows host. A small toy target repo with one trivial `ready-for-agent` task goes from `ready-for-agent` to `handed-off` with a real model. This is where Sandcastle's Windows gaps (the `.cmd` shim for the CLI, process-tree cleanup, upstream issue #766) show up and get handled or documented. Spec: user stories 19, 23, 40.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Agent configuration selects Claude Code with Sonnet 5.5 at high effort for the Implementer
- [ ] A smoke run on the toy repo ends with the task `handed-off`, a commit by the real agent on its branch and a passing guardrail
- [ ] An agent silent past the idle timeout fails the task instead of hanging the run (verified with a fake agent)
- [ ] After the run no agent process is left running; if one is, the workaround is in place or the gap is written up in this ticket's Comments
- [ ] The smoke run is documented (command used, outcome) in this ticket's Comments
