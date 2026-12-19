# Evals, Benchmarks & Self-Improvement

Open Factory Runtime closes the quality loop across three mechanisms: **classification scorers**, **40-character SHA benchmark suites**, and the **fail-closed self-improvement loop**.

## Classification Scorers (`scorers/<slug>/scorer.md`)

- Scorers target `scopeMode: "task"`, `stages: [...]`, or `workers: [...]` and use deterministic SHA-256 bucketing (`samplingRate`) to select runs consistently.
- `DefaultScorerEngine` attaches persisted worker transcripts and git diffs (`src/eval/traces.ts`) to the evaluation prompt and runs the rubric inside an isolated `HookEngine`-protected lease.
- Trigger scoring automatically on completion via `turbo run` / `turbo serve`, or manually:
  `turbo score --work-item <id> [--scorer <slug>]`

## 40-Character SHA Benchmarks (`benchmarks/<suite>/suite.yaml`)

- Every benchmark task pins `startingRepoRefs` to an exact 40-character hexadecimal commit SHA so comparisons across models, harnesses, or prompts start from identical code.
- `DefaultBenchmarkRunner` reports pass rate, average score, total cost, and latency percentiles (`p50DurationMs`, `p95DurationMs`, `maxDurationMs`, plus `durationBallooned` detection).
- Run a suite from the CLI:
  `turbo bench --suite core-eval`
  `turbo bench --suite web-dashboard-ab --json`
- Curate new suites from historical completed work items:
  `turbo bench curate --suite regression-pack --sample 20 --limit 10`

### Deferred P02 A/B Benchmark (`benchmarks/web-dashboard-ab/`)

The `web-dashboard-ab` suite is pinned to commit `79a146bc8328d9d9c7c8e27e04d6489f29b62b87` and captures the deferred Web Dashboard & Interactive SVG Blueprint Visualizer task (`src/api/ui.ts` at `GET /`) so teams can benchmark multi-stage Turbo orchestration against baseline single-shot execution on real historical repo state.

## Self-Improvement Loop (`turbo self-improve`)

- `DefaultSelfImprovementLoop` collects failed scores, inspects trace/diff excerpts, and proposes fixes on an isolated branch (`factory/self-improve-*`) without ever auto-merging.
- Changes are strictly restricted to Factory configuration paths (`factory.yaml`, `skills/**`, `stages/**`, `workers/**`, `runners/**`, `blueprints/**`, `scorers/**`, `automations/**`, `webhooks/**`), failing closed on any source-code path or traversal attempt before branch push or PR creation.
