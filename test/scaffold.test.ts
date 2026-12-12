import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createSandbox, noSandbox, run } from "../src/index.js";

const readJson = (rel: string) =>
  JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf-8"));

describe("Sandcastle dependency", () => {
  it("is pinned to an exact version, not a range", () => {
    const pkg = readJson("../package.json");
    expect(pkg.dependencies["@ai-hero/sandcastle"]).toBe("0.19.0");
  });

  it("resolves to that exact version in the lockfile", () => {
    const lock = readJson("../package-lock.json");
    expect(lock.packages["node_modules/@ai-hero/sandcastle"].version).toBe("0.19.0");
  });

  it("exposes the entry points Turbo builds on", () => {
    expect(typeof run).toBe("function");
    expect(typeof createSandbox).toBe("function");
    expect(typeof noSandbox).toBe("function");
  });
});
