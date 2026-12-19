---
displayName: "Nightly QA Smoke Suite"
enabled: true
stage: "nightly_qa"
triggers:
  - provider: "schedule"
    event: "cron_fired"
    filter:
      automationName: "nightly-qa"
    schedule:
      name: "nightly-utc"
      cron: "0 2 * * *"
---
Execute the scheduled `nightly_qa` verification stage against repository HEAD and report deterministic test and validation results.
