---
name: "Handoff Quality"
description: "Evaluates whether completed work items produced complete verification proof and respected human gates."
scopeMode: "task"
output: "classification"
labels:
  - value: "excellent"
    score: 1
    description: "All checks verified, gates respected, and clear delivery summary recorded."
  - value: "acceptable"
    score: 0.7
    description: "Core deliverable verified with minor documentation or summary gaps."
  - value: "poor"
    score: 0.2
    description: "Missing verification proof, unaddressed gate obligations, or policy violation."
passingScore: 0.7
samplingRate: 100
---
Inspect the completed work item's worker runs, gate checkpoints, and event log. Confirm that human gates were answered before completion, zero unresolved hook denials occurred, and deterministic verification results back the final summary.
