import type { ForgeAdapter, ForgeRegistry, ForgeType } from "../contracts/index.js";
import {
  AzureDevOpsForgeAdapter,
  type AzureDevOpsForgeAdapterOptions,
} from "./azure-devops.js";
import { GitHubForgeAdapter, type GitHubForgeAdapterOptions } from "./github.js";
import {
  GitLabForgeAdapter,
  type GitLabForgeAdapterOptions,
} from "./gitlab.js";
import { ForgeError } from "./shared.js";

export interface CreateForgeRegistryOptions {
  readonly adapters?: readonly ForgeAdapter[];
  readonly github?: GitHubForgeAdapterOptions;
  readonly azureDevOps?: AzureDevOpsForgeAdapterOptions;
  readonly gitlab?: GitLabForgeAdapterOptions;
}

/**
 * Default in-memory ForgeRegistry that fails closed when a requested forge is unregistered.
 */
export class DefaultForgeRegistry implements ForgeRegistry {
  private readonly adapters = new Map<ForgeType, ForgeAdapter>();

  constructor(adapters: readonly ForgeAdapter[] = []) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.forge, adapter);
    }
  }

  get(forge: ForgeType): ForgeAdapter {
    const adapter = this.adapters.get(forge);
    if (!adapter) {
      throw new ForgeError(forge, `No forge adapter registered for "${forge}"`, {
        code: "FORGE_NOT_REGISTERED",
      });
    }
    return adapter;
  }

  has(forge: ForgeType): boolean {
    return this.adapters.has(forge);
  }
}

/**
 * Builds a ForgeRegistry populated with the supplied adapters or default GitHub, Azure DevOps, and GitLab adapters.
 */
export function createForgeRegistry(options: CreateForgeRegistryOptions = {}): ForgeRegistry {
  if (options.adapters !== undefined) {
    return new DefaultForgeRegistry(options.adapters);
  }
  return new DefaultForgeRegistry([
    new GitHubForgeAdapter(options.github),
    new AzureDevOpsForgeAdapter(options.azureDevOps),
    new GitLabForgeAdapter(options.gitlab),
  ]);
}
