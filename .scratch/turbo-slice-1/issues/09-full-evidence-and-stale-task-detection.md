# 09: Full evidence record and stale task detection

**What to build:** Each task's evidence record conforms to the existing evidence entry schema (extended only where a field is missing) and covers every iteration, which agent and model ran, every guardrail run per layer with findings, review findings, hook denials, fix rounds used and what is still open. The final commit message on a handoff branch carries a short evidence summary ready to paste into a PR. On start, Turbo detects tasks left `in-progress` by a crashed run and reports them instead of silently skipping them. Spec: user stories 12, 44–46.

**Blocked by:** 07, 08

**Status:** ready-for-agent

- [ ] Seam 1 test: the evidence record of a full run (Implementer, guardrails, Reviewer, one fix round) validates against the evidence entry schema
- [ ] Any schema extension is backward compatible and covered by the guardrail tests
- [ ] The handoff branch's final commit message contains the summary: task, outcome, fix rounds, guardrail layers passed, open items
- [ ] Seam 1 test: a task left `in-progress` with no live run is reported at start with a clear next step
- [ ] The run summary points to each task's evidence record
