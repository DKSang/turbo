---
displayName: "Weekly Growth Digest"
triggers:
  - provider: "schedule"
    event: "cron_fired"
    schedule:
      name: "weekly-growth-digest"
      cron: "0 14 * * 1"
---
Compile a weekly release and growth highlights digest from recent merged pull requests and submit it for Teams approval.
