import { describe, expect, it } from "vitest";
import config from "../vitest.config.js";

const MOST_WORKERS_THE_PROCESS_HEAVY_SUITE_SURVIVES = 4;

describe("the vitest configuration", () => {
  it("caps the workers, so a plain `npm test` does not run one process-heavy test file per core", () => {
    const workers = config.test?.maxWorkers;

    expect(typeof workers).toBe("number");
    expect(workers).toBeGreaterThanOrEqual(1);
    expect(workers).toBeLessThanOrEqual(MOST_WORKERS_THE_PROCESS_HEAVY_SUITE_SURVIVES);
  });
});
