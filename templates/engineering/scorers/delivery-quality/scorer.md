---
name: "Delivery Quality"
description: "Evaluates whether completed engineering work items include test proof and clean PR handoff."
scopeMode: "task"
labels:
  - value: "pass"
    score: 1.0
    description: "Task delivered verified code or a clear cited answer."
  - value: "fail"
    score: 0.0
    description: "Task failed verification or skipped required checks."
passingScore: 0.8
samplingRate: 100
---
Evaluate the completed work item transcript, diff, and artifacts. Return `pass` if verification commands succeeded and PR/answer outputs match the request; otherwise return `fail`.
