import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, fakeAgents } from "./kit/fake-agent.js";
import { fastGuardrailGate } from "./kit/fast-gate.js";
import { buildTargetRepo } from "./kit/target-repo.js";

const SECONDS_PAST_SANDCASTLES_30S_WORKTREE_CAP = 35;

describe("a target repo whose worktree creation is slow", () => {
  it("still hands off, and leaves no worktree behind", async () => {
    const repo = buildTargetRepo([{ feature: "greet", slug: "01-add-greeting", status: "ready-for-agent" }]);
    const marker = path.join(repo.root, ".git", "slow-hook-ran");
    writeFileSync(path.join(repo.root, ".git", "hooks", "post-checkout"), `#!/bin/sh\nsleep ${SECONDS_PAST_SANDCASTLES_30S_WORKTREE_CAP}\n: > "${marker.replaceAll("\\", "/")}"\n`);

    const lines: string[] = [];
    const r = await runTurbo({
      targetRepo: repo.root,
      agents: fakeAgents(fakeAgent({ writes: { "greeting.txt": "hello\n" }, commitMessage: "add greeting" })),
      out: (l) => lines.push(l),
      idleTimeoutSeconds: 60,
      guardrailGate: fastGuardrailGate(repo.root),
    });

    expect(existsSync(marker)).toBe(true);
    expect(lines.join("\n")).toContain("handed-off");
    expect(r.exitCode).toBe(0);
    expect(repo.git("show", "turbo/greet/01-add-greeting:greeting.txt")).toBe("hello\n");
    const registered = repo.git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "));
    expect(registered).toHaveLength(1);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain("locked");
    const dir = path.join(repo.root, ".sandcastle", "worktrees");
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  }, 240_000);
});
