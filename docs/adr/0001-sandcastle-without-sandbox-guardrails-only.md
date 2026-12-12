---
status: accepted
---

# Build on Sandcastle, run without a sandbox, rely on guardrails

Turbo is built on Sandcastle (`@ai-hero/sandcastle`) instead of a home-grown orchestrator, because the hard parts (worktrees, agent providers, iteration control, completion signals) are already solved there. It runs with Sandcastle's `noSandbox()` provider on a native Windows host, unattended (AFK), using the developer's personal accounts including real Fabric credentials. Safety comes only from three things: the Turbo guardrail and repo guardrail as a hard gate, Claude Code's own permission checks (`permissionMode: "auto"`, never skip-permissions), and PreToolUse hooks that deny secrets and protected targets. Every task works in its own worktree on its own handoff branch, and Turbo never opens or merges a PR.

## Considered Options

- **Docker sandbox**: rejected. It cannot reach the developer's logged-in Chrome (needed by browser-based checks) or the personal Fabric session without extra plumbing.
- **WSL2 + Bubblewrap**: rejected for the same reach problem, plus a second toolchain to maintain.
- **Human-in-the-loop first, AFK later**: rejected by the owner. Tight guardrails are judged enough to start AFK.

## Consequences

- In `noSandbox()` the agent inherits the whole shell environment and can read or write anything the developer can. A missing deny rule is an open door, not a contained failure, so every new secret location or protected target must be added to the hooks before Turbo touches it.
- Fabric actions are logged under the developer's own identity, so agent actions cannot be told apart from human ones in Fabric audit logs.
- Sandcastle's Windows support is tested only with fake agent shims. Known gaps: POSIX shell expressions in prompts and hooks, `copyToWorktree` needing `cp`, incomplete process-tree cleanup (upstream issue #766). Turbo must avoid these paths.
- Moving to a real sandbox later means reworking auth for both agents and the Fabric session, which is why this is recorded.
