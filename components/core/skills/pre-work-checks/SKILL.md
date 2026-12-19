---
name: "pre-work-checks"
description: "Existing-work discovery and pre-work scoping checklist before branching, creating issues, or implementing changes."
---
# Pre-Work Checks

Run both checks below before creating branches, filing new issues, or starting implementation. Preserve already-settled answers from the conversation or issue; never re-ask settled choices.

## 1. Existing-Work Discovery

1. Search open pull requests, active branches, and open issues in the attached repository and configured tracker using keywords from the request, file paths, and error messages.
2. Record the search scope, terms checked, and matching PR/issue references (or confirm no match / unavailable lookup).
3. If an open factory PR or active issue already tracks this exact work or a direct follow-up, adopt that existing branch, PR, and issue instead of opening duplicates.

## 2. Scoping Checklist

Evaluate each item and collect any unresolved blocking questions into a single batched ask via the stage `scoping` gate:

1. **Change wanted**: Confirm whether the requester wants a code/config change versus an evidence-backed answer only.
2. **Approach choice**: Identify if multiple reasonable architectures exist with trade-offs the requester cares about; present options with a clear recommendation.
3. **Spec warranted**: Determine whether ambiguity, cross-cutting risk, or behavior choices require a written spec before coding.
4. **Blocking clarifications**: Surface any missing facts, acceptance criteria, or environment details required to reproduce or implement safely.

Skip change-only asks (spec, QA, preview) when the goal is purely `answer`. If the requester explicitly instructs to proceed with asks unanswered, adopt your recommended default for each open item and record it as a settled decision.
