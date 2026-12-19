---
displayName: "Sentry Incident Investigator"
enabled: true
worker: "task-worker"
triggers:
  - provider: "webhook"
    event: "received"
    filter:
      webhook: "sentry-alerts"
---
Investigate the Sentry alert payload inside `<untrusted-event-payload>`, locate the failing code path, and prepare a minimal fix with regression tests.
