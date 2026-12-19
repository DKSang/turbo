---
name: "Campaign Quality"
description: "Evaluates factual grounding and editorial completeness of growth deliverables."
scopeMode: "task"
labels:
  - value: "pass"
    score: 1.0
    description: "All claims grounded in repository facts and approval gate respected."
  - value: "fail"
    score: 0.0
    description: "Unverified claims or missing deliverable."
passingScore: 0.8
samplingRate: 100
---
Check that the drafted growth asset is grounded in cited repository evidence and completed editorial review before delivery.
