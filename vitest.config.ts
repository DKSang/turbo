import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

const SLOW_FIRST = "slow-worktree.test.ts";

class SlowFirstSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    return [...sorted.filter((f) => f.moduleId.endsWith(SLOW_FIRST)), ...sorted.filter((f) => !f.moduleId.endsWith(SLOW_FIRST))];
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
