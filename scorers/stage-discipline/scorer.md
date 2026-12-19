---
name: "Stage Discipline"
description: "Evaluates adherence to blueprint stage boundaries across triage, implement, and review."
stages:
  - "triage"
  - "implement"
  - "review"
output: "classification"
labels:
  - value: "pass"
    score: 1
    description: "Stages stayed within scope and transitioned cleanly with structured outputs."
  - value: "partial"
    score: 0.5
    description: "Minor stage boundary drift without breaking correctness."
  - value: "fail"
    score: 0
    description: "Bypassed review, leaked stage outputs, or violated architecture constraints."
passingScore: 0.7
samplingRate: 100
---
Review the stage transitions, worker run durations, and recorded outputs across `triage`, `implement`, and `review`. Verify that implementation changes passed review or explicit skip criteria and conformed to `AGENTS.md`.
