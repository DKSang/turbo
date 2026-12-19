# Open Factory Runtime Glossary (`v0.2.0`)

- **Automation**: A declarative rule under `automations/<name>/automation.md` binding event or UTC schedule triggers to a target worker or Blueprint stage, fencing untrusted payloads in `<untrusted-event-payload>`.
- **Benchmark Suite**: A matrix under `benchmarks/<slug>/suite.yaml` comparing named worker/model/harness `configurations` across `tasks/*.yaml` pinned to full 40-character commit SHAs.
- **Blueprint**: The Factory's declarative directed workflow graph (`factory.yaml#blueprint`) containing a root `foreman` scope, leaf stages, nested scopes, conditional/unconditional transitions (`to`), and durable `gates`.
- **Child Run**: A fresh `WorkerRunRecord` linked via `parentRunId` with its own isolated `RunnerLease`, `PreparedHookSession`, and scoped secrets when execution crosses from one worker to another.
- **Code Forge**: A supported source-control and PR platform (`github` or `azure-devops` for PR delivery, plus `gitlab`/`bitbucket`/`local` repository attachments).
- **Deferred Repository**: A repository entry in `factory.yaml` marked `deferred: true` that is omitted from eager checkout until requested by `requiredRepos` or a deferred hook load.
- **Disconnected Stage**: A top-level Blueprint stage (such as `nightly_qa`) unreachable from `start`, invoked directly by a stage-targeted automation or benchmark rather than the root `foreman` flow.
- **Factory**: A directory tree rooted at `factory.yaml` (`schemaVersion: "0.2.0"`) packaging workers, skills, runners, hooks, automations, webhooks, scorers, and benchmarks as versioned configuration.
- **Foreman**: The singleton worker with `workerRole: "foreman"` orchestrating the root Blueprint scope and owning user/gate communication.
- **Gate (`GateCheckpoint`)**: A durable human-approval or merge pause point on a Blueprint stage (`waiting_human`) persisted in `RunStore` so cold CLI or HTTP `resumeGate` calls continue execution across process restarts.
- **Harness (`HarnessAdapter`)**: A headless agent CLI driver (`claude-code` or `agy`) streaming structured events, token usage, and transition/gate tool calls inside a `RunnerLease`.
- **Hook Source (`CompiledHookSource`)**: A Cursor-protocol hook directory (`hooks.json`) evaluated fail-closed by `DefaultHookEngine`; `factory.hooks` are append-only and cannot be stripped by workers.
- **Runner (`RunnerLease`)**: An isolated execution environment (`local-worktree` via `git worktree` or `docker` container) providing scoped secrets, setup commands, and automatic cleanup.
- **Scorer**: A classification rubric under `scorers/<slug>/scorer.md` evaluated with deterministic SHA-256 sampling against completed tasks, stages, or workers.
- **Self-Improvement Loop**: `DefaultSelfImprovementLoop`, which collects failed scores and proposes edits restricted to Factory definition files (`skills/**`, `stages/**`, `workers/**`, `runners/**`) on an isolated branch without auto-merging.
- **Warm Session**: Sequential stage execution by the same worker inside one Blueprint run, reusing the existing `RunnerLease` and passing `resumeSession: true` to preserve conversation context.
- **Work Item (`WorkItemRecord`)**: The durable unit of Factory execution stored under `<stateDir>/work-items/<id>/` with atomic `work-item.json`, append-only `events.jsonl`, `runs/`, and `gates/`.
