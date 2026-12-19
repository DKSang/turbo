---
name: "verification-discipline"
description: "Mandatory deterministic verification checks before delivering any change or claiming pass status."
---
# Verification Discipline

1. Run `npm run typecheck` and `npm test` after every final edit.
2. Validate the Factory tree with `factory validate .` whenever `factory.yaml`, workers, runners, automations, webhooks, scorers, or benchmarks change.
3. Verify zero `any`, zero inline `//` comments, and zero narrative `/* ... */` comments in `src/` and `test/`.
4. Report exact command outputs, test counts, and exit codes rather than summarizing unverified expectations.
