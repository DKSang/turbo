import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

const SLOW_FIRST = [
  "worktree-pool.test.ts",
  "baseline-gate.test.ts",
  "baseline-cache.test.ts",
  "gate-bench.test.ts",
  "two-layer-guardrail.test.ts",
  "agy-adapter.test.ts",
  "slow-worktree.test.ts",
  "safety-hooks.test.ts",
  "swarm-bridge.test.ts",
  "parallel-tasks.test.ts",
  "reviewer.test.ts",
];

function slowRank(moduleId: string): number {
  const index = SLOW_FIRST.findIndex((name) => moduleId.endsWith(name));
  return index === -1 ? SLOW_FIRST.length : index;
}

class SlowFirstSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    return [...sorted].sort((a, b) => slowRank(a.moduleId) - slowRank(b.moduleId));
  }
}

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/kit/setup.ts"],
    maxWorkers: 3,
    sequence: { sequencer: SlowFirstSequencer },
    testTimeout: 90_000,
    hookTimeout: 90_000,
  },
});
