# Building Blueprints & Components

Open Factory Blueprints define declarative multi-stage workflows in `factory.yaml` (or shared `blueprint.yaml` bundles) under Open Factory Spec `v0.2.0`.

## Core Blueprint Concepts

1. **Root Scope & Foreman**: Every `blueprint` declares a `worker` (usually `foreman`) that routes the initial `start` transition, handles human gates, synthesizes `foremanSummary` at completion, and answers read-only `turbo ask` queries on an isolated session without interrupting an active worker.
2. **Leaf Stages & Nested Scopes**:
   - A **leaf stage** binds a `worker`, `prompt` (`file:` or inline), optional `inputs` / `outputs`, `gates`, and `to` transitions.
   - A **scope stage** nests a child `stages` graph under a scope worker (for example `work` owning `triage`, `spec`, `implement`, `security-check`, and `review`).
3. **Warm Sessions vs Child Runs**:
   - Consecutive stages assigned to the same worker reuse a single `RunnerLease` and resume the same harness session (`resumeSession: true`).
   - Crossing to a different worker spawns a fresh child `WorkerRunRecord` (`parentRunId`) with an isolated worktree/container, hook session, and scoped secrets.
4. **Structured `outputs` & Stage Overrides**:
   - Stages declare expected `outputs` fields (including `one of a, b, or c` enums). The engine validates enum outputs and triggers a warm corrective retry when malformed.
   - Stages may set `x-turbo-model`, `x-turbo-reasoningLevel`, and `x-turbo-mergeGate` to override worker defaults per stage.
5. **Parallel Fan-Out (`<factory-spawn>`)**:
   - Workers can emit `<factory-spawn>` directives to fan out independent child work items concurrently in separate isolated runner leases.

## Extending `warp/core`

You can inherit the bundled `warp/core` blueprint and workers instead of authoring every stage from scratch:

```yaml
blueprint:
  extends: "warp/core@^1"
  staffing:
    foreman: "foreman"
    triage: "task-worker"
    implement: "task-worker"
    review: "task-worker"
  params:
    implement:
      verification_instructions:
        text: "Run npm run typecheck and npm test before opening a PR."
  gateOverrides:
    triage:
      scoping: null
```

Bundled `warp/core` skills (`pre-work-checks`, `issue-tracker`, `code-forge`, `code-review`, `ui-verification`) are inherited automatically, and local `skills/<name>/SKILL.md` files override bundled skills on name collision.

## Scaffolding, Visualizing & Ejecting

- Scaffold a ready-to-run Factory from a template:
  `turbo init my-factory --template engineering --preset high-quality --forge github`
- Render the compiled Blueprint graph:
  `turbo visualize --format mermaid`
  `turbo visualize --format dot --output blueprint.dot`
  `turbo visualize --format json`
- Inspect, validate, or eject `warp/core` components for full local customization:
  `turbo component list`
  `turbo component validate components/core`
  `turbo component eject ./components/core`
