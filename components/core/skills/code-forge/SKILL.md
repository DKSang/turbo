---
name: "code-forge"
description: "Draft PR lifecycle, factory labels, attribution comments, full feedback surface inspection, and review thread resolution across GitHub and Azure DevOps."
---
# Code Forge

Operate consistently across `github` (`gh`) and `azure-devops` (`az repos` / Git REST API) without assuming a single host.

## 1. Branch & Draft Pull Request Lifecycle

1. Reuse the existing spec/task branch and open PR when one exists; never open a second PR for the same logical task.
2. Push changes to a dedicated non-default branch and open the PR as a **draft** (`draft: true`) until self-review and checks complete.
3. Apply the factory's configured label when supported and ensure a single attribution comment referencing the work item/factory run exists on the PR (check existing PR comments before posting to avoid duplicates).

## 2. Inspecting the Full Feedback Surface

Before reviewing or revising a PR, fetch the complete PR state directly from the forge rather than relying on memory or local working tree state:
1. Fetch the PR diff (`gh pr diff` or forge API diff) against the target base branch.
2. Read all comment surfaces: PR-level issue comments, top-level reviews/summaries, and inline review threads including their resolved/unresolved state.
3. Read current CI check-runs and pipeline statuses accurately; never wait indefinitely on CI or misstate pending checks as passing.

## 3. Review Threads & Readying for Human Decision

1. After applying an unambiguous revision fix, reply directly in each addressed inline review thread citing the commit SHA that resolved it, and resolve the thread (`resolve-threads`) when the forge supports it.
2. Leave threads requiring human judgment open with a clear explanation of the decision needed.
3. Mark the draft PR ready for review once implementation/review finishes, respect `pr_approval_policy`, and never merge unless explicitly authorized by `mergeGate` policy or human approval.
