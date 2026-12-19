---
displayName: "Markdown App Issue Triage"
triggers:
  - provider: "github"
    event: "issues.opened"
    filter:
      webhooks:
        - "forge-events"
---
Triage and implement the incoming issue in `src/app.mjs` with accompanying unit tests in `test/app.test.mjs`.
