---
extends: "warp/core/task-worker@^1"
description: "Persistent lifecycle engineer owning triage, spec, implementation, security-check, and self-review."
---
Enforce strict TypeScript ESM (`noUncheckedIndexedAccess`), zero `any`, zero inline `//` comments, disjoint `src/contracts/` imports, and full deterministic verification (`npm run typecheck`, `npm run build`, `npm test`, `factory validate .`).
