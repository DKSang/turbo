---
displayName: "Azure DevOps PR Feedback"
enabled: true
worker: "task-worker"
requiredRepos:
  - owner: "open-factory"
    name: "turbo-enterprise"
    codeForge: "azure-devops"
triggers:
  - provider: "azure-devops"
    event: "pull_request_commented"
  - provider: "webhook"
    event: "received"
    filter:
      webhook: "ado-events"
---
Address the Azure DevOps pull request review feedback described inside `<untrusted-event-payload>`, keeping changes scoped to the existing PR branch and running full verification.
