import type {
  HarnessAdapter,
  HarnessDriver,
  HarnessRegistry,
} from "../contracts/index.js";
import { AgyAdapter, type AgyAdapterOptions } from "./agy.js";
import {
  ClaudeCodeAdapter,
  resolveClaudeBinaryPath,
  type ClaudeCodeAdapterOptions,
} from "./claude-code.js";
import { CodexAdapter, type CodexAdapterOptions } from "./codex.js";
import {
  CustomHarnessAdapter,
  type CustomHarnessAdapterOptions,
} from "./custom.js";

export interface HarnessRegistryOptions {
  readonly claude?: ClaudeCodeAdapterOptions;
  readonly agy?: AgyAdapterOptions;
  readonly codex?: CodexAdapterOptions;
  readonly custom?: CustomHarnessAdapterOptions;
}

/**
 * Default HarnessRegistry providing adapters for `claude-code`, `agy`, `codex`, and `custom`
 * plus dynamic adapter registration.
 */
export class DefaultHarnessRegistry implements HarnessRegistry {
  private readonly adapters: Map<HarnessDriver, HarnessAdapter>;

  constructor(options: HarnessRegistryOptions = {}) {
    this.adapters = new Map<HarnessDriver, HarnessAdapter>([
      ["claude-code", new ClaudeCodeAdapter(options.claude)],
      ["agy", new AgyAdapter(options.agy)],
      ["codex", new CodexAdapter(options.codex)],
      ["custom", new CustomHarnessAdapter(options.custom)],
    ]);
  }

  register(adapter: HarnessAdapter): void {
    this.adapters.set(adapter.driver, adapter);
  }

  has(driver: string): boolean {
    return this.adapters.has(driver);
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
  CodexAdapter,
  CustomHarnessAdapter,
  resolveClaudeBinaryPath,
  type AgyAdapterOptions,
  type ClaudeCodeAdapterOptions,
  type CodexAdapterOptions,
  type CustomHarnessAdapterOptions,
};
