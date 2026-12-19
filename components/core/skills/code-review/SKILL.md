---
name: "code-review"
description: "Adversarial code review severities, blocking rules, finding structure, and posted review formatting."
---
# Code Review

Review every diff adversarially as if an untrusted author wrote it. Verify every claim in the PR description against the actual PR diff, code, and test outputs.

## 1. Severities & Blocking Rules

- **`critical`**: Correctness bug, data loss, security vulnerability, fail-open boundary, broken contract, or missing/mismatched required visual proof. Always blocks acceptance.
- **`important`**: Edge-case defect, missing test for changed behavior, violated repository rule/architecture boundary, or material spec drift. Always blocks acceptance.
- **`suggestion`**: Minor clarity or style improvement consistent with repository conventions. Non-blocking.

Missing required visual proof (under `always`, or `opt_in` when requested) is a blocking finding unless the PR documents genuine environmental inability per `ui-verification`. Mismatched or wrong-state supplied proof is always blocking.

## 2. Finding Format & Classification

Every finding must include:
1. **Location**: Exact `path/to/file:line` in the PR diff.
2. **Severity**: `critical`, `important`, or `suggestion`.
3. **Problem & Impact**: What is wrong and what fails in production or tests.
4. **Correction**: Concrete fix required.
5. **Classification**:
   - `unambiguous`: Fixable without product or design judgment.
   - `ambiguous`: Requires a human product, API, or trade-off decision.

## 3. Shape of a Posted Review

- **`revision_needed` (only unambiguous findings)**: Post nothing publicly on the PR; return findings to `implement` so revisions apply cleanly.
- **`human_decision_needed` (at least one ambiguous finding)**: Post a concise PR review containing only the ambiguous findings, leaving their threads open for human judgment.
- **`accepted` (no blocking findings)**: Confirm attribution, label, and ready state, and hand off to the foreman for human merge decision.
