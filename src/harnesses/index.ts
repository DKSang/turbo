import type {
  HarnessAdapter,
  HarnessDriver,
  HarnessRegistry,
} from "../contracts/index.js";
import { AgyAdapter, type AgyAdapterOptions } from "./agy.js";
import {
  ClaudeCodeAdapter,
  type ClaudeCodeAdapterOptions,
} from "./claude-code.js";

export interface HarnessRegistryOptions {
  readonly claude?: ClaudeCodeAdapterOptions;
  readonly agy?: AgyAdapterOptions;
}

/**
 * Default HarnessRegistry providing adapters for `claude-code` and `agy`.
 */
export class DefaultHarnessRegistry implements HarnessRegistry {
  private readonly adapters: ReadonlyMap<HarnessDriver, HarnessAdapter>;

  constructor(options: HarnessRegistryOptions = {}) {
    this.adapters = new Map<HarnessDriver, HarnessAdapter>([
      ["claude-code", new ClaudeCodeAdapter(options.claude)],
      ["agy", new AgyAdapter(options.agy)],
    ]);
  }

  get(driver: HarnessDriver): HarnessAdapter {
    const adapter = this.adapters.get(driver);
    if (adapter === undefined) {
      throw new Error(`Unsupported harness driver: ${String(driver)}`);
    }
    return adapter;
  }
}

/**
 * Creates a DefaultHarnessRegistry for resolving harness adapters by driver.
 */
export function createHarnessRegistry(
  options: HarnessRegistryOptions = {},
): HarnessRegistry {
  return new DefaultHarnessRegistry(options);
}

export {
  AgyAdapter,
  ClaudeCodeAdapter,
  type AgyAdapterOptions,
  type ClaudeCodeAdapterOptions,
};
