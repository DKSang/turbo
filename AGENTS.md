# Open Factory Runtime (v0.2.0)

## Architecture Rules

- **Strict TypeScript ESM**: Target `ES2023` with `NodeNext` module resolution (`"type": "module"`). `strict: true` and `noUncheckedIndexedAccess: true` are mandatory. Never use `any`; use `unknown` and narrow explicitly.
- **No Inline or Narrative Comments**: Zero `//` inline comments and zero narrative `/* ... */` block comments in `src/` or `test/`. Only `/** ... */` JSDoc comments on exported APIs when needed, and tool directives (`@ts-*`, `eslint-*`), are permitted.
- **Fail-Closed Boundaries**: Validation, hook evaluation, webhook authentication, and gate checks must fail closed on missing configuration, malformed payloads, timeouts, or parse errors.
- **Disjoint Module Boundaries**: Feature slices (`compiler`, `hooks`, `runners`, `harnesses`, `store`, `engine`, `triggers`, `api`, `forges`, `eval`, `mcp`, `integrations`, `observability`) must import shared types and service interfaces strictly from `src/contracts/` with zero cross-slice imports. `src/index.ts` and `src/cli/` serve as the composition root wiring the disjoint feature slices together.
- **Spec Fidelity**: All factory manifests, workers, runners, automations, webhooks, scorers, benchmarks, imports, and settings conform to Open Factory Spec `v0.2.0` schemas under `schemas/v0.2.0/`.
