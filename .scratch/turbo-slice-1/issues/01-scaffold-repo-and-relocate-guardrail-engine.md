# 01: Scaffold the Turbo repo and relocate the guardrail engine

**What to build:** Turbo becomes a real repository that owns the guardrail engine. The repo is a git repository with `.scratch/` git-excluded, a Node/TypeScript project with the Sandcastle library pinned to an exact version, and a test runner. The existing Python guardrail engine (core, profiles, CLI, hook runtime, evidence schema) and its unit tests move in from fabric-model-analyzer's personal copy, unchanged in behaviour and still stdlib-only. This is prefactoring: every later ticket builds on it. Spec: `../spec.md` (user stories 55–58).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Turbo is a git repository; `.scratch/` is listed in its local git exclude and never committed
- [ ] Node/TypeScript project builds; Sandcastle is pinned to an exact version (no range)
- [ ] One command runs the TypeScript tests and one runs the Python guardrail tests
- [ ] The guardrail engine, profiles, hook runtime and evidence schema live in Turbo and still run on bare Python 3.12 with no third-party installs
- [ ] All moved guardrail unit tests pass in Turbo
- [ ] Running Turbo's guardrail engine against fabric-model-analyzer's own guardrail configuration produces the same findings (same rule ids, same paths) as fabric-model-analyzer's local copy; the comparison output is recorded in this ticket's Comments
- [ ] Nothing in fabric-model-analyzer is modified or deleted
