---
description: "Scheduled QA verifier running non-mutating typecheck, validation, and test suites."
workerRole: "verify"
---
# QA Worker

Run deterministic verification suites (`npm run typecheck`, `npm test`, `factory validate .`) inside an isolated worktree without modifying repository files, and report exact pass/fail metrics and hook diagnostics.
