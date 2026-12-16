import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildTargetRepo } from "./kit/target-repo.js";
import { A, turbo } from "./kit/turbo-run.js";

const IDLE_TIMEOUT_SECONDS = 3;
const COMMIT_HOOK_SECONDS_PAST_THE_IDLE_TIMEOUT = 6;

describe("a scripted agent that is slow but not silent", () => {
  it("is not failed at the idle timeout while its own git work takes longer than the timeout", async () => {
    const repo = buildTargetRepo([A]);
    writeFileSync(path.join(repo.root, ".git", "hooks", "post-commit"), `#!/bin/sh\nsleep ${COMMIT_HOOK_SECONDS_PAST_THE_IDLE_TIMEOUT}\n`);

    const r = await turbo(repo, { implementer: { writes: { "alpha.txt": "x\n" } }, idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS, realWorktree: true });

    expect(r.results.map((x) => [x.task.id, x.outcome, x.reason])).toEqual([["demo/01-alpha", "handed-off", undefined]]);
  });
});
