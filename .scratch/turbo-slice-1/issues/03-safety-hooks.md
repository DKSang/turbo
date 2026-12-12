# 03: Safety hooks for every agent session

**What to build:** Every agent session Turbo starts runs with Claude Code in auto permission mode (never skip-permissions) and with Turbo-installed PreToolUse hooks backed by the relocated hook runtime. The hooks deny reading or writing `.env` files, MSAL token caches, key files and `customer/**`; deny any command or API call naming a Customer Fabric workspace (identifiers configured per target repo); deny writes outside the task's own worktree; and deny edits to the guardrail engine, its policy or the hooks. They fail closed when the policy is missing or corrupt. Each denial is recorded in the task's evidence record. This lands before any real-agent run, per ADR 0001. Spec: user stories 48–54.

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] Agent sessions started by Turbo carry the hooks and auto permission mode; no code path passes skip-permissions
- [ ] Seam 3 tests: payloads touching `.env`, MSAL caches, key files and `customer/**` are denied
- [ ] Seam 3 tests: a command or URL containing a configured Customer workspace identifier is denied; a Lab workspace identifier is allowed
- [ ] Seam 3 tests: a write outside the task worktree is denied; a write inside it is allowed
- [ ] Seam 3 tests: edits to the guardrail engine, policy or hook files are denied
- [ ] Seam 3 tests: a missing or corrupt policy yields deny, not allow
- [ ] Seam 1 test: a fake agent whose tool call is denied produces a denial entry in the evidence record
- [ ] The existing hooks-and-tamper tests still pass
