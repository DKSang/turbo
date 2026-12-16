import { readdirSync } from "node:fs";
import path from "node:path";
import { runTurbo } from "../../src/turbo.js";
import { fakeAgent, fakeAgents, type FakeAgentSpec, type FakeInvocation } from "./fake-agent.js";
import { fastGuardrailGate } from "./fast-gate.js";
import { fastWorktreeManager, wrapRealWorktreesWithFastAgent } from "./fast-worktree.js";
import type { TargetRepo, TaskFixture } from "./target-repo.js";

export const A: TaskFixture = { feature: "demo", slug: "01-alpha", title: "Alpha", status: "ready-for-agent" };
export const B: TaskFixture = { feature: "demo", slug: "02-beta", title: "Beta", status: "ready-for-agent" };
export const plan = (...batches: string[][]) => `<plan>${JSON.stringify({ batches: batches.map((tasks) => ({ tasks, reason: "test" })) })}</plan>`;

type Implementer = FakeAgentSpec | ((call: FakeInvocation) => FakeAgentSpec);

/** The task the Implementer's prompt is about. */
export const taskOf = (call: FakeInvocation): string => /Task: (\w+)/.exec(call.prompt)![1]!;

export async function turbo(
  repo: TargetRepo,
  o: {
    orchestrator?: FakeAgentSpec;
    implementer?: Implementer;
    idleTimeoutSeconds?: number;
    realGuardrail?: boolean;
    realWorktree?: boolean | "pool-only";
  },
) {
  const lines: string[] = [];
  const worktreeManager =
    o.realWorktree === true
      ? undefined
      : o.realWorktree === "pool-only"
        ? wrapRealWorktreesWithFastAgent
        : fastWorktreeManager;
  const result = await runTurbo({
    targetRepo: repo.root,
    agents: {
      ...fakeAgents(fakeAgent(o.implementer ?? { writes: { "x.txt": "x\n" } })),
      ...(o.orchestrator ? { orchestrator: { provider: fakeAgent(o.orchestrator), name: "fake-orchestrator", model: "fake-opus" } } : {}),
    },
    out: (l) => lines.push(l),
    idleTimeoutSeconds: o.idleTimeoutSeconds ?? 60,
    ...(o.realGuardrail ? {} : { guardrailGate: fastGuardrailGate(repo.root) }),
    ...(worktreeManager ? { worktreeManager } : {}),
  });
  return { ...result, output: lines.join("\n") };
}

export const runFolder = (repo: TargetRepo) => {
  const runs = path.join(repo.root, ".turbo", "runs");
  return path.join(runs, readdirSync(runs)[0]!);
};
