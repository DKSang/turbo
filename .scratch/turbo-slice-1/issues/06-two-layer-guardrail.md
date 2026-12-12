# 06: Two-layer guardrail

**What to build:** After the Turbo guardrail, the target repo's own guardrail rules and declared exceptions run as a second layer on the same engine, and both layers must pass for a task to be handed off. Exceptions the target repo has declared apply to both layers; a target repo cannot switch off a Turbo layer wholesale, only waive specific rules. Spec: user stories 25–28.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Seam 2 test: a repo rule violation fails the run even when the Turbo layer passes, and vice versa
- [ ] Seam 2 test: a declared repo exception suppresses the matching Turbo-layer finding
- [ ] Seam 2 test: repo configuration that tries to disable a Turbo layer is rejected with a clear error
- [ ] A target repo with no guardrail configuration of its own runs the Turbo layer only
- [ ] Seam 1 test: a task whose diff violates only a repo rule does not reach `handed-off`
- [ ] Both layers' results appear separately in the evidence record
