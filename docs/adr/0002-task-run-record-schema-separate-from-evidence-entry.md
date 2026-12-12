---
status: accepted
---

# Keep the task run record in its own schema, separate from the evidence entry schema

The evidence record of a task is validated by `evidence/schema/task-run-record.schema.json`, a new schema that sits next to `evidence-entry.schema.json` and is checked by the same stdlib validator (`validate_task_run_record`, CLI `harness/validate_run_record.py`). The benchmark ledger entry schema is not changed.

The entry schema is a quantitative measurement ledger (metric, value, unit, n, raw artifacts with hashes) with `additionalProperties: false` and a closed unit list. Iterations, agents and models, guardrail findings per layer, review findings, hook denials, fix rounds and open items have no natural place in it; forcing them into `extra` or `notes` would stretch it and risk its existing consumers. The spec's wording ("follows the existing evidence entry schema") was resolved by the developer in favour of a separate schema with the same folder and validator style.

## Consequences

- The task run record does not appear in the SSOT evidence register render; the two kinds of record are validated separately.
- The entry schema is pinned by a test, so any change to it is deliberate.
