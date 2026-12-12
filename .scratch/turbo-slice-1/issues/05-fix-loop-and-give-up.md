# 05: Fix loop and giving up

**What to build:** When the guardrail fails, its findings (with fix hints) go back to the Implementer as fix instructions in a fresh iteration. A task gets at most three fix rounds. A task that exhausts them keeps its branch, becomes `ready-for-human`, and the reason is recorded in its evidence record and as a dated note under the task's `## Comments`. Successful tasks also get a dated outcome note. Spec: user stories 9, 11, 29, 30, 37–39.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Seam 1 test: a fake Implementer that fails once then fixes ends `handed-off` with two guardrail runs recorded
- [ ] Seam 1 test: a fake Implementer that never fixes ends `ready-for-human` after exactly three fix rounds, with its branch kept
- [ ] The fix prompt contains each finding's rule id, location and fix hint
- [ ] Each outcome appends one dated note under the task's `## Comments` heading, creating the heading if absent
- [ ] Seam 1 test: a fake agent that edits the task file in `.scratch` cannot change its status (task source ignores or blocks it)
