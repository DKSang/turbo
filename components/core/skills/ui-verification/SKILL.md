---
name: "ui-verification"
description: "Visual UI verification procedure, capture standard, and fallback documentation using computer-use capabilities."
---
# UI Verification

Use this skill when reproducing a UI defect or verifying user-facing changes under the active `visual_verification` / `computer_use` policy.

## 1. Capability Check

1. Check whether the active runner provides computer-use capability (`TURBO_COMPUTER_USE=1` and an available browser/display surface).
2. If computer use is disabled or unavailable in the sandbox, do not fabricate visual proof. Document the exact environment constraint in the PR description and report, and verify via DOM/API/unit checks instead.

## 2. Capture Procedure & Proof Standard

1. Start the target application or preview server cleanly inside the sandbox and exercise the real user workflow end-to-end (do not mock away the changed UI state).
2. Verify layout, interactive states, error states, and every UI acceptance criterion (or visual mock, if supplied).
3. Capture concise visual proof (video or targeted screenshots showing the final interactive state and key transitions).
4. Attach or link the proof in the PR description. Never commit temporary screenshots, recordings, or browser artifacts to the git branch.

## 3. Invalid Proof

Proof counts as missing or mismatched if it shows the wrong route/state, omits a required acceptance criterion, hides console/network errors, or predates the final code change.
