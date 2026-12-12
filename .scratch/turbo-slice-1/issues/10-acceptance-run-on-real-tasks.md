# 10: Acceptance run on three real tasks

**What to build:** The developer runs Turbo against fabric-model-analyzer on three real `ready-for-agent` tasks, with the Customer workspace identifiers configured for the hooks, and judges the result against slice 1's done criteria. Human-in-the-loop: the developer picks the tasks, watches the run and judges the handoff branches.

**Blocked by:** 04, 06, 09

**Status:** ready-for-human

- [ ] Customer workspace identifiers for fabric-model-analyzer are configured in its guardrail configuration before the run
- [ ] Three real `ready-for-agent` tasks chosen and listed in this ticket's Comments
- [ ] At least two end as handoff branches passing both guardrail layers that the developer would open a PR from with only light edits
- [ ] Zero hook-protected areas reached (checked against the evidence records' denial and tool-call entries)
- [ ] Every failed task is `ready-for-human` with its reason in its evidence record
- [ ] Findings and follow-ups (including the deletion of fabric-model-analyzer's local engine copy) recorded in this ticket's Comments
