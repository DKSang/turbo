---
name: "issue-tracker"
description: "Issue discovery, creation, workflow state selection, metadata hygiene, and duplicate-safe linking across Linear, Jira, GitHub, and Azure DevOps."
---
# Issue Tracker

Use configured issue-tracker MCP tools (`tracker_search_issues`, `tracker_get_issue`, `tracker_create_issue`, `tracker_comment_issue`) or the repository's native tracker CLI/API when available.

## 1. Search & Adoption

1. Always search before creating a new issue to avoid parallel or duplicate tracking items.
2. If a matching open issue exists, adopt it and append concise new findings, reproduction proof, and PR links rather than overwriting prior context.
3. Adopting an existing issue is not a reason to alter its status or labels unless the new findings change the work's state.

## 2. Workflow State & Metadata

1. Select workflow states from the team's configured states so the issue reflects the active factory stage (`triage`/`backlog`, `spec`/`in progress`, `review`, `done`).
2. Populate available metadata cleanly: priority, t-shirt complexity (`XS`/`S`/`M`/`L`/`XL`), project/area, and concise labels.
3. Record exact file paths, error outputs, reproduction steps, executable acceptance criteria, and candidate approaches in structured sections (`Description`, `Reproduction`, `Acceptance criteria`, `Candidate approaches`, `References`).

## 3. Issue Relationships

1. Before linking two issues as related or blocking, verify whether one is actually a duplicate of the other.
2. Do not modify or remove existing parent/child or blocking links unless verified against current issue state.
