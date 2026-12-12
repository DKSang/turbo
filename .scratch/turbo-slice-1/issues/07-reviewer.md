# 07: Reviewer

**What to build:** After the Implementer's work passes the guardrails, a Reviewer runs as a separate agent invocation in a fresh context (Claude Code, Opus 5.5, effort medium). It runs the Standards-and-Spec review skill against the task and the target repo's own standards, then the correctness review skill with fixing enabled, and commits its fixes to the handoff branch. The guardrails run again after the Reviewer's commit; a failure goes back to the Implementer and counts toward the three fix rounds. Spec: user stories 31–36.

**Blocked by:** 05

**Status:** ready-for-agent

- [ ] Seam 1 test: the Reviewer is always a different agent invocation from the Implementer, with no shared session
- [ ] Seam 1 test: a Reviewer commit lands on the same task branch
- [ ] Seam 1 test: a Reviewer commit that breaks a guardrail sends the task back to the Implementer and uses one fix round
- [ ] The Reviewer prompt includes the task content and points at the target repo's agent instructions, glossary and ADRs
- [ ] The Reviewer prompt invokes the Standards-and-Spec review first and the correctness review with fix second
- [ ] Review findings are recorded in the evidence record
- [ ] A smoke run on the toy repo with the real Reviewer is documented in this ticket's Comments
