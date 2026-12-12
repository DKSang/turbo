import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, type FakeAgentSpec } from "./kit/fake-agent.js";
import { buildTargetRepo, type TargetRepo } from "./kit/target-repo.js";

const task = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };

async function turbo(repo: TargetRepo, spec: FakeAgentSpec, idleTimeoutSeconds: number) {
  const lines: string[] = [];
  const result = await runTurbo({
    targetRepo: repo.root,
    agents: { implementer: { provider: fakeAgent(spec), name: "fake", model: "fake-model" } },
    out: (l) => lines.push(l),
    idleTimeoutSeconds,
  });
  return { ...result, output: lines.join("\n") };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a silent agent", () => {
  it("fails its task at the idle timeout instead of hanging the run", async () => {
    const repo = buildTargetRepo([task]);
    const pidsTo = path.join(mkdtempSync(path.join(realpathSync.native(tmpdir()), "turbo-pids-")), "pids.json");

    const started = Date.now();
    const r = await turbo(repo, { hang: { pidsTo } }, 2);

    expect(Date.now() - started).toBeLessThan(60_000);
    expect(r.exitCode).toBe(2);
    expect(r.results[0]!.outcome).toBe("ready-for-human");
    expect(r.results[0]!.reason).toMatch(/idle/i);
    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");
    expect(repo.readTask("greet", "01-add-greeting")).toMatch(/- \d{4}-\d{2}-\d{2}: ready-for-human: agent run failed: .*idle/i);
  });

  it("leaves no agent process behind after the idle timeout", async () => {
    const repo = buildTargetRepo([task]);
    const pidsTo = path.join(mkdtempSync(path.join(realpathSync.native(tmpdir()), "turbo-pids-")), "pids.json");

    await turbo(repo, { hang: { pidsTo } }, 2);

    const pids: number[] = JSON.parse(readFileSync(pidsTo, "utf8"));
    expect(pids).toHaveLength(2);
    // the agent itself and the child it started are both gone
    const deadline = Date.now() + 10_000;
    while (pids.some(alive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    expect(pids.map(alive)).toEqual([false, false]);
  });
});
