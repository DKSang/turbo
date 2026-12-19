---
displayName: "Issue Triage & Fix"
triggers:
  - provider: "github"
    event: "issues.opened"
    filter:
      webhooks:
        - "forge-events"
---
Investigate the incoming repository issue inside the untrusted event payload, determine root cause, and deliver a verified fix PR.
