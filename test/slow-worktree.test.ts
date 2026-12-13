import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, fakeAgents } from "./kit/fake-agent.js";
import { buildTargetRepo } from "./kit/target-repo.js";

describe("a target repo whose worktree creation is slow", () => {
  it("still hands off, and leaves no worktree behind", async () => {
    const repo = buildTargetRepo([{ feature: "greet", slug: "01-add-greeting", status: "ready-for-agent" }]);
    // git runs post-checkout during `git worktree add` (through its own bundled sh on Windows); 35 s is past Sandcastle's 30 s cap.
    // Sandcastle's own git calls disable hooks, so the marker also proves Turbo created the worktree itself, with a git call it controls.
    const marker = path.join(repo.root, ".git", "slow-hook-ran");
    writeFileSync(path.join(repo.root, ".git", "hooks", "post-checkout"), `#!/bin/sh\nsleep 35\n: > "${marker.replaceAll("\\", "/")}"\n`);

    const lines: string[] = [];
    const r = await runTurbo({
      targetRepo: repo.root,
      agents: fakeAgents(fakeAgent({ writes: { "greeting.txt": "hello\n" }, commitMessage: "add greeting" })),
      out: (l) => lines.push(l),
      idleTimeoutSeconds: 60,
    });

    expect(existsSync(marker)).toBe(true);
    expect(lines.join("\n")).toContain("handed-off");
    expect(r.exitCode).toBe(0);
    expect(repo.git("show", "turbo/greet/01-add-greeting:greeting.txt")).toBe("hello\n");
    // only the main working tree is registered: nothing locked or half-removed
    const registered = repo.git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "));
    expect(registered).toHaveLength(1);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain("locked");
    const dir = path.join(repo.root, ".sandcastle", "worktrees");
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  }, 240_000);
});
