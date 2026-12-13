# Turbo

## Principles

- Fix root causes; subtract before you add.
- Encode lessons as checks, tests or types, not as prose.
- No code comments: comments go stale and mislead. Put intent in names, types and tests. Allowed: tool directives (`eslint-*`, `@ts-*`, `noqa`, `type: ignore`), a license header, ticketed `TODO(AB#123)`, and `/** */` doc comments on exported API. Enforced by `comments_slop.forbid_comments` in `guardrail/turbo-layer.yaml`.

## Agent skills

### Issue tracker

Issues and specs live as local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`), recorded as a `**Status:**` line in each issue file. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
