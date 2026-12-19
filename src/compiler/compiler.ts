import { resolve } from "node:path";
import type {
  AutomationTarget,
  BenchmarkTarget,
  CompiledAutomation,
  CompiledAwsProvider,
  CompiledBenchmarkSuite,
  CompiledBenchmarkTask,
  CompiledCloudProviders,
  CompiledFactory,
  CompiledGcpProvider,
  CompiledHarnessConfig,
  CompiledHookSource,
  CompiledIntegration,
  CompiledRunner,
  CompiledScorer,
  CompiledTrigger,
  CompiledWebhook,
  CompiledWorker,
  CompileOptions,
  CompilerService,
  Diagnostic,
  McpServerConfig,
  MergeGatePolicy,
  NetworkPolicy,
  RepoAttachment,
  RepoForgeKind,
  RepoRef,
  RunnerOs,
  ScorerTarget,
  StartingRepoRef,
  ValidationResult,
  WorkerRole,
} from "../contracts/index.js";
import { FactoryCompileError } from "../contracts/index.js";
import { compileBlueprint } from "./blueprint.js";
import { createComponentResolver, type ComponentResolver } from "./components.js";
import {
  parseFrontmatterMarkdown,
  parseMergeGatePolicy,
  parseYamlMapping,
  readSafeRelativeFile,
  scanTreeRejectingSymlinks,
  toPosixPath,
} from "./parser.js";
import { createSchemaValidator, type SchemaValidator } from "./schemas.js";
import { expandPromptTemplate } from "./templates.js";
import {
  normalizeMcpServers,
  type ParsedAutomationResource,
  type ParsedBenchmarkSuiteResource,
  type ParsedRunnerResource,
  type ParsedScorerResource,
  type ParsedWebhookResource,
  type ParsedWorkerResource,
  type RawAutomationFrontmatter,
  type RawBenchmarkSuiteDoc,
  type RawBenchmarkTaskDoc,
  type RawBlueprint,
  type RawFactoryDoc,
  type RawHarnessConfig,
  type RawHookSource,
  type RawNetworkPolicy,
  type RawRunnerDoc,
  type RawScorerDefaults,
  type RawScorerFrontmatter,
  type RawSettingsDoc,
  type RawSharedRef,
  type RawStartingRepoRef,
  type RawWebhookDoc,
  type RawWorkerDefaults,
  type RawWorkerFrontmatter,
  type SkillEntry,
} from "./types.js";

const FORBIDDEN_DELIVERY_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
]);

const VALID_HEADER_NAME_RX = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const VALID_WORKER_ROLES = new Set<WorkerRole>([
  "foreman",
  "triage",
  "spec",
  "implement",
  "review",
  "verify",
  "custom",
]);

interface ExecutionSettingsState {
  model?: string;
  harness?: CompiledHarnessConfig;
  runner?: string;
  secrets: readonly string[];
  mcpServers: Readonly<Record<string, McpServerConfig>>;
  hooks?: readonly RawHookSource[];
  networkPolicy?: NetworkPolicy;
  requiredRepos: readonly RepoRef[];
}

function applyHarnessOverride(
  baseModel: string | undefined,
  baseHarness: CompiledHarnessConfig | undefined,
  incomingModel: string | null | undefined,
  incomingHarness: RawHarnessConfig | undefined,
  filePath: string,
  diagnostics: Diagnostic[],
): { readonly model?: string; readonly harness?: CompiledHarnessConfig } {
  if (incomingModel !== undefined && incomingModel !== null) {
    return { model: incomingModel, harness: undefined };
  }

  if (incomingHarness !== undefined) {
    const incomingType =
      incomingHarness.type !== undefined && incomingHarness.type !== null
        ? incomingHarness.type
        : baseHarness?.type;

    const typeChanged =
      incomingHarness.type !== undefined &&
      incomingHarness.type !== null &&
      baseHarness !== undefined &&
      incomingHarness.type !== baseHarness.type;

    const baseForType = typeChanged ? undefined : baseHarness;

    let resolvedModel: string | undefined;
    if (incomingHarness.model === null || incomingHarness.model === undefined) {
      resolvedModel = baseForType?.model;
    } else {
      resolvedModel = incomingHarness.model;
    }

    let resolvedReasoning: string | undefined;
    if (incomingHarness.reasoningLevel === undefined) {
      resolvedReasoning = baseForType?.reasoningLevel;
    } else if (
      incomingHarness.reasoningLevel === null ||
      incomingHarness.reasoningLevel === ""
    ) {
      resolvedReasoning = undefined;
    } else {
      resolvedReasoning = incomingHarness.reasoningLevel;
    }

    let resolvedAuth = baseForType?.auth;
    if (incomingHarness.auth === null) {
      resolvedAuth = undefined;
    } else if (incomingHarness.auth !== undefined) {
      resolvedAuth = incomingHarness.auth;
    }

    let resolvedBaseUrl = baseForType?.baseUrl;
    const rawBaseUrl = incomingHarness["x-turbo-baseUrl"];
    if (rawBaseUrl !== undefined) {
      if (rawBaseUrl === null || rawBaseUrl === "") {
        resolvedBaseUrl = undefined;
      } else if (typeof rawBaseUrl === "string") {
        resolvedBaseUrl = rawBaseUrl;
      } else {
        diagnostics.push({
          code: "HARNESS_INVALID_EXTENSION",
          severity: "error",
          message: "harness.x-turbo-baseUrl must be a string",
          filePath,
        });
      }
    }

    let resolvedCommand = baseForType?.command;
    const rawCommand = incomingHarness["x-turbo-command"];
    if (rawCommand !== undefined) {
      if (rawCommand === null || rawCommand === "") {
        resolvedCommand = undefined;
      } else if (typeof rawCommand === "string" && rawCommand.trim().length > 0) {
        resolvedCommand = rawCommand;
      } else {
        diagnostics.push({
          code: "HARNESS_INVALID_EXTENSION",
          severity: "error",
          message: "harness.x-turbo-command must be a non-empty string",
          filePath,
        });
      }
    }

    let resolvedArgs = baseForType?.args;
    const rawArgs = incomingHarness["x-turbo-args"];
    if (rawArgs !== undefined) {
      if (rawArgs === null) {
        resolvedArgs = undefined;
      } else if (
        Array.isArray(rawArgs) &&
        rawArgs.every((item): item is string => typeof item === "string")
      ) {
        resolvedArgs = [...rawArgs];
      } else {
        diagnostics.push({
          code: "HARNESS_INVALID_EXTENSION",
          severity: "error",
          message: "harness.x-turbo-args must be an array of strings",
          filePath,
        });
      }
    }

    if (!incomingType || resolvedModel === undefined) {
      diagnostics.push({
        code: "HARNESS_INCOMPLETE_CONFIG",
        severity: "error",
        message: "Resolved harness configuration must have both type and model",
        filePath,
      });
      return { model: undefined, harness: undefined };
    }

    return {
      model: undefined,
      harness: {
        type: incomingType,
        model: resolvedModel,
        ...(resolvedReasoning !== undefined
          ? { reasoningLevel: resolvedReasoning }
          : {}),
        ...(resolvedAuth !== undefined ? { auth: resolvedAuth } : {}),
        ...(resolvedBaseUrl !== undefined ? { baseUrl: resolvedBaseUrl } : {}),
        ...(resolvedCommand !== undefined ? { command: resolvedCommand } : {}),
        ...(resolvedArgs !== undefined ? { args: resolvedArgs } : {}),
      },
    };
  }

  return { model: baseModel, harness: baseHarness };
}

function normalizeNetworkPolicy(
  raw: RawNetworkPolicy | null | undefined,
  inherited: NetworkPolicy | undefined,
): NetworkPolicy | undefined {
  if (raw === undefined || raw === null) {
    return inherited;
  }
  const hasAllowed = raw.allowedHosts !== undefined;
  const hasDenied = raw.deniedHosts !== undefined;
  if (!hasAllowed && !hasDenied) {
    return {
      denyAllEgress: true,
      allowedHosts: [],
      deniedHosts: [],
    };
  }
  return {
    denyAllEgress: false,
    allowedHosts: raw.allowedHosts ?? [],
    deniedHosts: raw.deniedHosts ?? [],
  };
}

function isAbsoluteForAnyOs(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[/\\]/.test(p) || p.startsWith("\\\\");
}

function validateAndCompileHooks(params: {
  readonly rawHooks: readonly RawHookSource[];
  readonly origin: "worker" | "factory";
  readonly resolveRepo: (ref: RepoRef, filePath: string) => RepoRef | undefined;
  readonly filePath: string;
  readonly diagnostics: Diagnostic[];
}): readonly CompiledHookSource[] {
  const out: CompiledHookSource[] = [];
  for (const h of params.rawHooks) {
    let resolvedRepo: RepoRef | undefined;
    if (h.repository) {
      if (
        h.path.startsWith("/") ||
        h.path.startsWith("\\") ||
        h.path.includes("\\") ||
        /^[A-Za-z]:/.test(h.path) ||
        h.path.split("/").some((s) => s === "..")
      ) {
        params.diagnostics.push({
          code: "HOOK_INVALID_REPO_PATH",
          severity: "error",
          message: `Repository hook path "${h.path}" must be relative, use '/' separators, and contain no '..' segments`,
          filePath: params.filePath,
        });
      }
      resolvedRepo = params.resolveRepo(h.repository, params.filePath);
    } else {
      if (h.allowDeferred === true) {
        params.diagnostics.push({
          code: "HOOK_DEFERRED_REQUIRES_REPO",
          severity: "error",
          message: "Hook with allowDeferred: true must specify repository",
          filePath: params.filePath,
        });
      }
      if (!isAbsoluteForAnyOs(h.path)) {
        params.diagnostics.push({
          code: "HOOK_RELATIVE_PATH_FORBIDDEN",
          severity: "error",
          message: `Hook path "${h.path}" without repository must be an absolute path`,
          filePath: params.filePath,
        });
      }
    }

    out.push({
      format: h.format,
      path: h.path,
      ...(resolvedRepo !== undefined ? { repository: resolvedRepo } : {}),
      strict: h.strict ?? false,
      onAsk: h.onAsk ?? "deny",
      allowDeferred: h.allowDeferred ?? false,
      origin: params.origin,
    });
  }
  return out;
}

function refToStringKey(ref: RawSharedRef): string {
  if (typeof ref === "string") {
    return ref;
  }
  const src =
    typeof ref.source === "string"
      ? ref.source
      : `${ref.source.codeForge ?? ""}:${ref.source.owner}/${ref.source.repo}@${ref.source.ref ?? ""}`;
  return `${src}:${ref.path ?? ""}:${ref.name}`;
}

function parseImportRefAliasAndName(
  ref: string,
): { readonly alias: string; readonly name: string } | undefined {
  if (ref.startsWith("warp/") || ref.startsWith("@")) {
    return undefined;
  }
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) {
    return undefined;
  }
  return { alias: ref.slice(0, slash), name: ref.slice(slash + 1) };
}

function extractSkillNameAndEntry(
  factoryRoot: string,
  relFile: string,
): SkillEntry | undefined {
  if (!relFile.endsWith("/SKILL.md") && relFile !== "SKILL.md") {
    return undefined;
  }
  const readRes = readSafeRelativeFile(factoryRoot, relFile);
  if (!readRes.ok || readRes.content === undefined || !readRes.resolvedPath) {
    return undefined;
  }
  const withoutSuffix = relFile.slice(0, -"/SKILL.md".length);
  const parts = withoutSuffix.split("/");
  let skillName = parts[parts.length - 1] || "default";
  if (withoutSuffix.startsWith("skills/")) {
    skillName = withoutSuffix.slice("skills/".length);
  } else {
    const idx = parts.indexOf("skills");
    if (idx !== -1 && idx < parts.length - 1) {
      skillName = parts.slice(idx + 1).join("/");
    }
  }
  const norm = readRes.content.replace(/\r\n/g, "\n");
  if (norm.startsWith("---\n")) {
    const fm = parseFrontmatterMarkdown(norm, relFile);
    const fmName = fm.frontmatter?.["name"];
    if (typeof fmName === "string" && fmName.trim().length > 0) {
      skillName = fmName.trim();
    }
  }
  return {
    name: skillName,
    filePath: toPosixPath(readRes.resolvedPath),
    relativePath: relFile,
  };
}

function mapHostToForge(host: string): string {
  const lower = host.toLowerCase();
  if (lower === "github.com") {
    return "github";
  }
  if (lower === "dev.azure.com") {
    return "azure-devops";
  }
  if (lower === "gitlab.com") {
    return "gitlab";
  }
  if (lower === "bitbucket.org") {
    return "bitbucket";
  }
  return lower;
}

function parseStartingRepoRef(
  raw: RawStartingRepoRef,
  filePath: string,
  diagnostics: Diagnostic[],
): StartingRepoRef | undefined {
  if (typeof raw === "string") {
    const colon = raw.indexOf(":");
    const at = raw.lastIndexOf("@");
    if (colon <= 0 || at <= colon) {
      diagnostics.push({
        code: "BENCHMARK_INVALID_STARTING_REF",
        severity: "error",
        message: `Invalid startingRepoRef "${raw}"`,
        filePath,
      });
      return undefined;
    }
    const host = raw.slice(0, colon);
    const pathPart = raw.slice(colon + 1, at);
    const sha = raw.slice(at + 1);
    const lastSlash = pathPart.lastIndexOf("/");
    if (lastSlash <= 0 || !/^[0-9a-fA-F]{40}$/.test(sha)) {
      diagnostics.push({
        code: "BENCHMARK_INVALID_STARTING_REF",
        severity: "error",
        message: `startingRepoRef "${raw}" must include a 40-character hexadecimal SHA`,
        filePath,
      });
      return undefined;
    }
    return {
      codeForge: mapHostToForge(host),
      owner: pathPart.slice(0, lastSlash),
      repo: pathPart.slice(lastSlash + 1),
      commitSha: sha,
    };
  }

  if (!/^[0-9a-fA-F]{40}$/.test(raw.ref)) {
    diagnostics.push({
      code: "BENCHMARK_INVALID_STARTING_REF",
      severity: "error",
      message: `startingRepoRef ref "${raw.ref}" must be a 40-character hexadecimal SHA`,
      filePath,
    });
    return undefined;
  }
  return {
    codeForge: raw.codeForge,
    owner: raw.owner,
    repo: raw.repo,
    commitSha: raw.ref,
  };
}

/**
 * Compiles and validates an Open Factory Spec v0.2.0 directory tree into a
 * self-contained `CompiledFactory`.
 */
export class FactoryCompiler implements CompilerService {
  private readonly schemaValidator: SchemaValidator;

  constructor() {
    this.schemaValidator = createSchemaValidator();
  }

  async compile(
    factoryRoot: string,
    options?: CompileOptions,
  ): Promise<CompiledFactory> {
    const result = await this.validate(factoryRoot, options);
    if (!result.valid || !result.value) {
      const firstErrors = result.diagnostics
        .filter((d) => d.severity === "error")
        .slice(0, 5)
        .map((d) => (d.filePath ? `${d.filePath}: ${d.message}` : d.message))
        .join("; ");
      throw new FactoryCompileError(
        `Factory compilation failed: ${firstErrors || "validation error"}`,
        result.diagnostics,
      );
    }
    return result.value;
  }

  async validate(
    factoryRoot: string,
    options?: CompileOptions,
  ): Promise<ValidationResult<CompiledFactory>> {
    const diagnostics: Diagnostic[] = [];
    const resolvedRoot = resolve(factoryRoot);

    const treeScan = scanTreeRejectingSymlinks(resolvedRoot);
    diagnostics.push(...treeScan.diagnostics);

    if (
      treeScan.diagnostics.some(
        (d) =>
          d.code === "FACTORY_ROOT_NOT_FOUND" ||
          d.code === "FACTORY_ROOT_NOT_DIRECTORY",
      )
    ) {
      return { valid: false, diagnostics };
    }

    if (!treeScan.files.includes("factory.yaml")) {
      const hasSymlinkFactory = treeScan.diagnostics.some(
        (d) => d.filePath === "factory.yaml" && d.code === "FACTORY_SYMLINK_FORBIDDEN",
      );
      if (!hasSymlinkFactory) {
        diagnostics.push({
          code: "FACTORY_YAML_MISSING",
          severity: "error",
          message: "factory.yaml is required at the Factory root",
          filePath: "factory.yaml",
        });
      }
      return { valid: false, diagnostics };
    }

    const factoryRead = readSafeRelativeFile(resolvedRoot, "factory.yaml");
    if (!factoryRead.ok || factoryRead.content === undefined) {
      diagnostics.push(...factoryRead.diagnostics);
      return { valid: false, diagnostics };
    }

    const factoryYaml = parseYamlMapping(factoryRead.content, "factory.yaml");
    if (!factoryYaml.ok || !factoryYaml.value) {
      diagnostics.push(...factoryYaml.diagnostics);
      return { valid: false, diagnostics };
    }

    const factorySchemaDiags = this.schemaValidator.validate(
      "factory",
      factoryYaml.value,
      {
        filePath: "factory.yaml",
        resourceKind: "factory",
      },
    );
    diagnostics.push(...factorySchemaDiags);
    if (factorySchemaDiags.length > 0) {
      return { valid: false, diagnostics };
    }

    const rawFactory = factoryYaml.value as RawFactoryDoc;
    const declaredForges = rawFactory.codeForges ?? [];

    const resolver = createComponentResolver({
      factoryRoot: resolvedRoot,
      factoryFiles: treeScan.files,
      factoryCodeForges: declaredForges,
      schemaValidator: this.schemaValidator,
      options,
      diagnostics,
    });

    const effectiveFactorySettings = this.resolveFactorySettings({
      rawFactory,
      resolver,
      diagnostics,
    });

    const repositories = this.compileRepositories(
      rawFactory,
      declaredForges,
      diagnostics,
    );

    const resolveRepoRef = (ref: RepoRef, filePath: string): RepoRef | undefined => {
      const matches = repositories.filter(
        (r) =>
          r.owner === ref.owner &&
          r.name === ref.name &&
          (ref.codeForge === undefined || r.codeForge === ref.codeForge),
      );
      if (matches.length === 0) {
        diagnostics.push({
          code: "UNKNOWN_REPOSITORY_REF",
          severity: "error",
          message: `Repository "${ref.owner}/${ref.name}"${ref.codeForge ? ` (${ref.codeForge})` : ""} is not declared in factory.yaml repositories`,
          filePath,
        });
        return undefined;
      }
      if (matches.length > 1 && ref.codeForge === undefined) {
        diagnostics.push({
          code: "AMBIGUOUS_REPOSITORY_REF",
          severity: "error",
          message: `Repository "${ref.owner}/${ref.name}" matches multiple codeForges; specify codeForge`,
          filePath,
        });
        return undefined;
      }
      const matched = matches[0];
      return matched
        ? {
            owner: matched.owner,
            name: matched.name,
            codeForge: matched.codeForge,
          }
        : undefined;
    };

    const localSharedSkills: SkillEntry[] = [];
    for (const rel of treeScan.files) {
      if (rel.startsWith("skills/") && rel.endsWith("/SKILL.md")) {
        const entry = extractSkillNameAndEntry(resolvedRoot, rel);
        if (entry) {
          localSharedSkills.push(entry);
        }
      }
    }

    const localRunners = this.scanRunners(resolvedRoot, treeScan.files, resolver, diagnostics);
    const localWorkers = this.scanWorkers(resolvedRoot, treeScan.files, resolver, diagnostics);
    const localAutomations = this.scanAutomations(resolvedRoot, treeScan.files, resolver, diagnostics);
    const localScorers = this.scanScorers(resolvedRoot, treeScan.files, resolver, diagnostics);
    const localWebhooks = this.scanWebhooks(resolvedRoot, treeScan.files, diagnostics);
    const localSuites = this.scanBenchmarks(resolvedRoot, treeScan.files, diagnostics);
    const localOverrideRouters = this.scanOverrideRouters(
      resolvedRoot,
      treeScan.files,
      resolver,
      diagnostics,
    );

    const directRefs = this.collectDirectImportRefs({
      rawFactory,
      effectiveSettings: effectiveFactorySettings,
      localWorkers,
      localAutomations,
      localScorers,
      localSuites,
    });

    const usesWarpCore =
      directRefs.warpWorkers.size > 0 ||
      Array.from(localWorkers.values()).some(
        (w) => typeof w.frontmatter.extends === "string" && w.frontmatter.extends.startsWith("warp/"),
      ) ||
      blueprintUsesWarpCore(rawFactory.blueprint, resolver, new Set<string>());

    const effectiveFactorySkillsMap = new Map<string, SkillEntry>();
    if (usesWarpCore) {
      for (const warpSkill of resolver.warpCoreSkills) {
        effectiveFactorySkillsMap.set(warpSkill.name, warpSkill);
      }
    }
    for (const impSkill of resolver.importedSkills) {
      effectiveFactorySkillsMap.set(impSkill.name, impSkill);
    }
    for (const localSkill of localSharedSkills) {
      effectiveFactorySkillsMap.set(localSkill.name, localSkill);
    }

    const compiledRunners = this.compileAllRunners({
      localRunners,
      directRunnerRefs: directRefs.runners,
      resolver,
      diagnostics,
    });

    const factoryHooks = validateAndCompileHooks({
      rawHooks: effectiveFactorySettings.hooks ?? [],
      origin: "factory",
      resolveRepo: resolveRepoRef,
      filePath: "factory.yaml",
      diagnostics,
    });

    const factoryNetworkPolicy = normalizeNetworkPolicy(
      effectiveFactorySettings.networkPolicy,
      undefined,
    );

    const workerDefaults = effectiveFactorySettings.workerDefaults;
    const defaultRunnerResolved = this.resolveRunnerRef(
      workerDefaults?.runner ?? undefined,
      compiledRunners,
      "factory.yaml",
      diagnostics,
    );

    const compiledWorkersMap = this.compileAllWorkers({
      localWorkers,
      directWorkerRefs: directRefs.workers,
      directWarpWorkerRefs: directRefs.warpWorkers,
      resolver,
      workerDefaults,
      defaultRunnerResolved,
      factoryHooks,
      factoryNetworkPolicy,
      effectiveFactorySkillsMap,
      compiledRunners,
      resolveRepoRef,
      diagnostics,
    });

    const checkRouterRef = (
      model: string | undefined,
      filePath: string,
    ): void => {
      if (!model || !model.startsWith("router:")) {
        return;
      }
      const ref = model.slice("router:".length);
      if (!localOverrideRouters.has(ref) && !resolver.hasRouter(ref)) {
        diagnostics.push({
          code: "UNKNOWN_ROUTER_REF",
          severity: "error",
          message: `Model router reference "${model}" does not resolve to an imported or overridden router`,
          filePath,
        });
      }
    };

    if (rawFactory.blueprint?.extends !== undefined) {
      let currentExtends: RawSharedRef | undefined = rawFactory.blueprint.extends;
      let mergedForemanStaffing = rawFactory.blueprint.staffing?.["foreman"];
      let mergedWorkers: Record<string, string> = {
        ...(rawFactory.blueprint.workers ?? {}),
      };
      let terminalBlueprint: RawBlueprint | undefined;
      const visitedExtends = new Set<string>();

      while (currentExtends !== undefined) {
        const key = refToStringKey(currentExtends);
        if (visitedExtends.has(key)) {
          break;
        }
        visitedExtends.add(key);
        const bpRes = resolver.resolveBlueprint(currentExtends, "factory.yaml", []);
        if (!bpRes) {
          break;
        }
        const bp = bpRes.resource.blueprint;
        if (mergedForemanStaffing === undefined && bp.staffing?.["foreman"] !== undefined) {
          mergedForemanStaffing = bp.staffing["foreman"];
        }
        if (bp.workers) {
          mergedWorkers = { ...bp.workers, ...mergedWorkers };
        }
        if (bp.extends !== undefined) {
          currentExtends = bp.extends;
        } else {
          terminalBlueprint = bp;
          currentExtends = undefined;
        }
      }

      if (terminalBlueprint) {
        let rootWorkerCandidate =
          mergedForemanStaffing ?? terminalBlueprint.worker;
        if (rootWorkerCandidate) {
          const warpBare = rootWorkerCandidate.replace(/@[^@\s][^@\r\n]*$/, "");
          const replaced =
            mergedWorkers[warpBare] ?? mergedWorkers[rootWorkerCandidate];
          if (replaced) {
            rootWorkerCandidate = replaced;
          }
          if (
            rootWorkerCandidate.startsWith("warp/") ||
            parseImportRefAliasAndName(rootWorkerCandidate)
          ) {
            this.resolveOrMaterializeWorkerRef({
              rawWorker: rootWorkerCandidate,
              compiledWorkersMap,
              resolver,
              workerDefaults,
              defaultRunnerResolved,
              factoryHooks,
              factoryNetworkPolicy,
              effectiveFactorySkillsMap,
              compiledRunners,
              resolveRepoRef,
              demoteWarpForeman: false,
              filePath: "factory.yaml",
              diagnostics,
            });
          }
        }
      }
    }

    for (const worker of compiledWorkersMap.values()) {
      checkRouterRef(worker.model, `workers/${worker.name}/worker.md`);
    }

    const foremanCandidates = Array.from(compiledWorkersMap.values()).filter(
      (w) => w.workerRole === "foreman",
    );
    let foremanWorker = "";
    if (compiledWorkersMap.size === 0) {
      diagnostics.push({
        code: "FACTORY_NO_WORKERS",
        severity: "error",
        message: "Factory must have at least one effective worker",
        filePath: "factory.yaml",
      });
    } else if (foremanCandidates.length === 0) {
      diagnostics.push({
        code: "FACTORY_MISSING_FOREMAN",
        severity: "error",
        message: 'Factory must have exactly one effective worker with workerRole "foreman"',
        filePath: "factory.yaml",
      });
    } else if (foremanCandidates.length > 1) {
      diagnostics.push({
        code: "FACTORY_MULTIPLE_FOREMEN",
        severity: "error",
        message: `Factory must have exactly one foreman, found ${foremanCandidates.length}: ${foremanCandidates.map((w) => w.name).join(", ")}`,
        filePath: "factory.yaml",
      });
      foremanWorker = foremanCandidates[0]?.name ?? "";
    } else {
      foremanWorker = foremanCandidates[0]?.name ?? "";
    }

    const hasBlueprint = rawFactory.blueprint !== undefined;

    for (const [wName, wParsed] of localWorkers.entries()) {
      if (wParsed.frontmatter.spawnableBy !== undefined) {
        if (hasBlueprint) {
          diagnostics.push({
            code: "WORKER_SPAWNABLE_BY_WITH_BLUEPRINT",
            severity: "error",
            message: `Worker "${wName}" cannot declare spawnableBy when factory.yaml defines a blueprint`,
            filePath: wParsed.filePath,
          });
        } else {
          const resolvedSpawnable: string[] = [];
          for (const sp of wParsed.frontmatter.spawnableBy) {
            const normalized = this.normalizeExistingWorkerName(
              sp,
              compiledWorkersMap,
              wParsed.filePath,
              diagnostics,
            );
            if (normalized) {
              resolvedSpawnable.push(normalized);
            }
          }
          const existing = compiledWorkersMap.get(wName);
          if (existing) {
            compiledWorkersMap.set(wName, {
              ...existing,
              spawnableBy: resolvedSpawnable,
            });
          }
        }
      } else {
        const existing = compiledWorkersMap.get(wName);
        if (existing && foremanWorker.length > 0 && !hasBlueprint) {
          compiledWorkersMap.set(wName, {
            ...existing,
            spawnableBy: [foremanWorker],
          });
        }
      }
    }

    for (const [wName, w] of compiledWorkersMap.entries()) {
      if (w.spawnableBy.length === 0 && foremanWorker.length > 0 && !hasBlueprint) {
        const localSrc = localWorkers.get(wName);
        if (!localSrc || localSrc.frontmatter.spawnableBy === undefined) {
          compiledWorkersMap.set(wName, {
            ...w,
            spawnableBy: [foremanWorker],
          });
        }
      }
    }

    let compiledBlueprint = undefined;
    let stageNames: ReadonlySet<string> = new Set<string>();

    if (rawFactory.blueprint) {
      const bpRes = compileBlueprint({
        rawBlueprint: rawFactory.blueprint,
        factoryRoot: resolvedRoot,
        foremanWorker,
        resolver,
        resolveWorkerRef: (rawW, diagPath, diags) =>
          this.resolveOrMaterializeWorkerRef({
            rawWorker: rawW,
            compiledWorkersMap,
            resolver,
            workerDefaults,
            defaultRunnerResolved,
            factoryHooks,
            factoryNetworkPolicy,
            effectiveFactorySkillsMap,
            compiledRunners,
            resolveRepoRef,
            demoteWarpForeman: foremanWorker.length > 0,
            filePath: diagPath,
            diagnostics: diags,
          }),
        getWorkerExtendsRef: (wName) => compiledWorkersMap.get(wName)?.extendsRef,
        checkRouterRef,
        diagnostics,
      });
      compiledBlueprint = bpRes.blueprint;
      stageNames = bpRes.stageNames;
    }

    const compiledAutomations = this.compileAllAutomations({
      localAutomations,
      resolver,
      workerDefaults,
      compiledWorkersMap,
      compiledRunners,
      foremanWorker,
      hasBlueprint,
      stageNames,
      resolveRepoRef,
      checkRouterRef,
      diagnostics,
    });

    const compiledScorers = this.compileAllScorers({
      localScorers,
      resolver,
      scorerDefaults: effectiveFactorySettings.scorerDefaults,
      compiledWorkersMap,
      compiledRunners,
      hasBlueprint,
      stageNames,
      checkRouterRef,
      diagnostics,
    });

    const compiledBenchmarks = this.compileAllBenchmarks({
      localSuites,
      compiledWorkersMap,
      compiledRunners,
      hasBlueprint,
      stageNames,
      checkRouterRef,
      diagnostics,
    });

    resolver.validateWarpVersionConsistency(diagnostics);

    const extensions: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(rawFactory)) {
      if (key.startsWith("x-")) {
        extensions[key] = val;
      }
    }

    const cloudProviders = compileCloudProviders(effectiveFactorySettings.cloudProviders);
    const integrations = compileIntegrations(effectiveFactorySettings.integrations);
    const mergeGate = parseMergeGatePolicy(
      effectiveFactorySettings.mergeGate,
      "factory.yaml",
      diagnostics,
    );

    const hasErrors = diagnostics.some((d) => d.severity === "error");
    if (hasErrors) {
      return { valid: false, diagnostics };
    }

    const workersRecord: Record<string, CompiledWorker> = {};
    for (const [k, v] of compiledWorkersMap.entries()) {
      workersRecord[k] = v;
    }

    const runnersRecord: Record<string, CompiledRunner> = {};
    for (const [k, v] of compiledRunners.entries()) {
      runnersRecord[k] = v;
    }

    const webhooksRecord: Record<string, CompiledWebhook> = {};
    for (const w of localWebhooks) {
      webhooksRecord[w.name] = {
        name: w.name,
        authMode: w.data.authMode ?? "token",
        ...(w.data.signatureScheme !== undefined
          ? { signatureScheme: w.data.signatureScheme as CompiledWebhook["signatureScheme"] }
          : {}),
        secretName: w.data.secretName,
        ...(w.data.deliveryIdHeader !== undefined
          ? { deliveryIdHeader: w.data.deliveryIdHeader }
          : {}),
        enabled: w.data.enabled ?? true,
      };
    }

    const compiledFactory: CompiledFactory = {
      rootDir: resolvedRoot,
      schemaVersion: "0.2.0",
      name: rawFactory.name,
      ...(rawFactory.description ? { description: rawFactory.description } : {}),
      codeForges: declaredForges,
      repositories,
      secrets: effectiveFactorySettings.secrets ?? [],
      mcpServers: effectiveFactorySettings.mcpServers
        ? normalizeMcpServers(effectiveFactorySettings.mcpServers)
        : {},
      hooks: factoryHooks,
      ...(factoryNetworkPolicy !== undefined
        ? { networkPolicy: factoryNetworkPolicy }
        : {}),
      ...(cloudProviders !== undefined ? { cloudProviders } : {}),
      ...(integrations !== undefined ? { integrations } : {}),
      ...(mergeGate !== undefined ? { mergeGate } : {}),
      foremanWorker,
      ...(compiledBlueprint !== undefined
        ? { blueprint: compiledBlueprint }
        : {}),
      workers: workersRecord,
      runners: runnersRecord,
      automations: compiledAutomations,
      webhooks: webhooksRecord,
      scorers: compiledScorers,
      benchmarks: compiledBenchmarks,
      sharedSkillPaths: Array.from(effectiveFactorySkillsMap.values()).map(
        (s) => s.filePath,
      ),
      diagnostics,
      ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
    };

    return {
      valid: true,
      value: compiledFactory,
      diagnostics,
    };
  }

  private resolveFactorySettings(params: {
    readonly rawFactory: RawFactoryDoc;
    readonly resolver: ComponentResolver;
    readonly diagnostics: Diagnostic[];
  }): {
    readonly secrets?: readonly string[];
    readonly mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
    readonly hooks?: readonly RawHookSource[];
    readonly networkPolicy?: RawNetworkPolicy | null;
    readonly cloudProviders?: Record<string, unknown>;
    readonly integrations?: readonly Record<string, unknown>[];
    readonly mergeGate?: unknown;
    readonly workerDefaults?: RawWorkerDefaults;
    readonly scorerDefaults?: RawScorerDefaults;
  } {
    const resolveSettingsBlock = (
      ref: RawSharedRef,
      stack: ReadonlySet<string>,
      currentSourceDir: string | undefined,
      diagPath: string,
    ): RawSettingsDoc | undefined => {
      const key = refToStringKey(ref);
      if (stack.has(key)) {
        params.diagnostics.push({
          code: "SETTINGS_EXTENDS_CYCLE",
          severity: "error",
          message: `Cyclic settings extends detected at "${key}"`,
          filePath: diagPath,
        });
        return undefined;
      }
      const resolved = params.resolver.resolveSettings(
        ref,
        diagPath,
        params.diagnostics,
        currentSourceDir,
      );
      if (!resolved) {
        return undefined;
      }
      const nextStack = new Set(stack);
      nextStack.add(key);

      let merged: Record<string, unknown> = {};
      if (resolved.resource.data.extends !== undefined) {
        const parents = Array.isArray(resolved.resource.data.extends)
          ? resolved.resource.data.extends
          : [resolved.resource.data.extends];
        for (const p of parents) {
          const parentDoc = resolveSettingsBlock(
            p,
            nextStack,
            resolved.sourceDir,
            resolved.resource.filePath,
          );
          if (parentDoc) {
            merged = applySettingsKeys(merged, parentDoc);
          }
        }
      }
      return applySettingsKeys(
        merged,
        resolved.resource.data,
      ) as unknown as RawSettingsDoc;
    };

    let base: Record<string, unknown> = {};
    if (params.rawFactory.extends !== undefined) {
      const parentRefs = Array.isArray(params.rawFactory.extends)
        ? params.rawFactory.extends
        : [params.rawFactory.extends];
      for (const ref of parentRefs) {
        const resolvedBlock = resolveSettingsBlock(
          ref,
          new Set<string>(),
          undefined,
          "factory.yaml",
        );
        if (resolvedBlock) {
          base = applySettingsKeys(base, resolvedBlock);
        }
      }
    }

    const factoryOverrides: RawSettingsDoc = {
      ...(params.rawFactory.secrets !== undefined
        ? { secrets: params.rawFactory.secrets }
        : {}),
      ...(params.rawFactory.mcpServers !== undefined
        ? { mcpServers: params.rawFactory.mcpServers }
        : {}),
      ...(params.rawFactory.hooks !== undefined
        ? { hooks: params.rawFactory.hooks }
        : {}),
      ...(params.rawFactory.networkPolicy !== undefined
        ? { networkPolicy: params.rawFactory.networkPolicy }
        : {}),
      ...(params.rawFactory.cloudProviders !== undefined
        ? { cloudProviders: params.rawFactory.cloudProviders }
        : {}),
      ...(params.rawFactory.integrations !== undefined
        ? { integrations: params.rawFactory.integrations }
        : {}),
      ...(params.rawFactory["x-turbo-mergeGate"] !== undefined
        ? { "x-turbo-mergeGate": params.rawFactory["x-turbo-mergeGate"] }
        : {}),
      ...(params.rawFactory.workerDefaults !== undefined
        ? { workerDefaults: params.rawFactory.workerDefaults }
        : {}),
      ...(params.rawFactory.agentDefaults !== undefined
        ? { agentDefaults: params.rawFactory.agentDefaults }
        : {}),
      ...(params.rawFactory.scorerDefaults !== undefined
        ? { scorerDefaults: params.rawFactory.scorerDefaults }
        : {}),
    };

    const merged = applySettingsKeys(base, factoryOverrides) as RawSettingsDoc;
    return {
      secrets: merged.secrets,
      mcpServers: merged.mcpServers,
      hooks: merged.hooks,
      networkPolicy: merged.networkPolicy,
      cloudProviders: merged.cloudProviders,
      integrations: merged.integrations,
      mergeGate: merged["x-turbo-mergeGate"],
      workerDefaults: merged.workerDefaults ?? merged.agentDefaults,
      scorerDefaults: merged.scorerDefaults,
    };
  }

  private compileRepositories(
    rawFactory: RawFactoryDoc,
    declaredForges: readonly RepoForgeKind[],
    diagnostics: Diagnostic[],
  ): readonly RepoAttachment[] {
    const out: RepoAttachment[] = [];
    const seen = new Set<string>();

    for (const repo of rawFactory.repositories) {
      let codeForge = repo.codeForge;
      if (declaredForges.length > 1 && codeForge === undefined) {
        diagnostics.push({
          code: "REPOSITORY_MISSING_CODE_FORGE",
          severity: "error",
          message: `Repository "${repo.owner}/${repo.name}" must specify codeForge when multiple codeForges are declared`,
          filePath: "factory.yaml",
        });
        continue;
      }
      if (codeForge === undefined) {
        if (declaredForges.length === 1 && declaredForges[0] !== undefined) {
          codeForge = declaredForges[0];
        } else {
          diagnostics.push({
            code: "REPOSITORY_MISSING_CODE_FORGE",
            severity: "error",
            message: `Repository "${repo.owner}/${repo.name}" must specify codeForge when factory.yaml codeForges is omitted`,
            filePath: "factory.yaml",
          });
          continue;
        }
      }

      const key = `${codeForge}:${repo.owner}/${repo.name}`;
      if (seen.has(key)) {
        diagnostics.push({
          code: "REPOSITORY_DUPLICATE",
          severity: "error",
          message: `Duplicate repository "${key}" in factory.yaml`,
          filePath: "factory.yaml",
        });
        continue;
      }
      seen.add(key);

      let project: string | undefined;
      const rawProject = repo["x-turbo-project"];
      if (rawProject !== undefined && rawProject !== null) {
        if (typeof rawProject === "string" && rawProject.trim().length > 0) {
          project = rawProject.trim();
        } else {
          diagnostics.push({
            code: "REPOSITORY_INVALID_EXTENSION",
            severity: "error",
            message: `Repository "${repo.owner}/${repo.name}" x-turbo-project must be a non-empty string`,
            filePath: "factory.yaml",
          });
        }
      } else if (codeForge === "azure-devops") {
        const segments = repo.owner
          .split("/")
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
        if (segments.length === 2 && segments[1]) {
          project = segments[1];
        }
      }

      let defaultBranch: string | undefined;
      const rawDefaultBranch = repo["x-turbo-defaultBranch"];
      if (rawDefaultBranch !== undefined && rawDefaultBranch !== null) {
        if (
          typeof rawDefaultBranch === "string" &&
          rawDefaultBranch.trim().length > 0
        ) {
          defaultBranch = rawDefaultBranch.trim();
        } else {
          diagnostics.push({
            code: "REPOSITORY_INVALID_EXTENSION",
            severity: "error",
            message: `Repository "${repo.owner}/${repo.name}" x-turbo-defaultBranch must be a non-empty string`,
            filePath: "factory.yaml",
          });
        }
      }

      out.push({
        codeForge,
        owner: repo.owner,
        name: repo.name,
        ...(project !== undefined ? { project } : {}),
        ...(defaultBranch !== undefined ? { defaultBranch } : {}),
        deferred: repo.deferred ?? false,
      });
    }
    return out;
  }

  private scanRunners(
    factoryRoot: string,
    files: readonly string[],
    resolver: ComponentResolver,
    diagnostics: Diagnostic[],
  ): Map<string, ParsedRunnerResource> {
    const map = new Map<string, ParsedRunnerResource>();
    for (const rel of files) {
      if (!rel.startsWith("runners/") || !rel.endsWith(".yaml")) {
        continue;
      }
      const rest = rel.slice("runners/".length, -".yaml".length);
      let canonicalName = rest;
      let isOverride = false;
      if (rest.startsWith("@")) {
        const slash = rest.indexOf("/");
        if (slash <= 1 || slash === rest.length - 1) {
          diagnostics.push({
            code: "INVALID_RESOURCE_PATH",
            severity: "error",
            message: `Invalid direct-override runner path "${rel}"`,
            filePath: rel,
          });
          continue;
        }
        const alias = rest.slice(1, slash);
        const name = rest.slice(slash + 1);
        if (!resolver.isSelectedImported("runners", alias, name)) {
          diagnostics.push({
            code: "ORPHAN_DIRECT_OVERRIDE",
            severity: "error",
            message: `Runner override "${rel}" does not match a selected imported runner from imports/${alias}.yaml`,
            filePath: rel,
          });
          continue;
        }
        isOverride = true;
        canonicalName = `@${alias}/${name}`;
      } else if (rest.includes("/")) {
        continue;
      }

      const readRes = readSafeRelativeFile(factoryRoot, rel);
      if (!readRes.ok || readRes.content === undefined) {
        diagnostics.push(...readRes.diagnostics);
        continue;
      }
      const yamlRes = parseYamlMapping(readRes.content, rel);
      if (!yamlRes.ok || !yamlRes.value) {
        diagnostics.push(...yamlRes.diagnostics);
        continue;
      }
      const schemaDiags = this.schemaValidator.validate("runner", yamlRes.value, {
        filePath: rel,
        resourceKind: "runner",
        resourceId: canonicalName,
      });
      diagnostics.push(...schemaDiags);
      if (schemaDiags.length > 0) {
        continue;
      }

      map.set(canonicalName, {
        canonicalName,
        isOverride,
        filePath: rel,
        data: yamlRes.value as unknown as RawRunnerDoc,
      });
    }
    return map;
  }

  private scanWorkers(
    factoryRoot: string,
    files: readonly string[],
    resolver: ComponentResolver,
    diagnostics: Diagnostic[],
  ): Map<string, ParsedWorkerResource> {
    const map = new Map<string, ParsedWorkerResource>();
    const skillsByWorker = new Map<string, SkillEntry[]>();

    for (const rel of files) {
      if (!rel.startsWith("workers/") || !rel.endsWith("/SKILL.md")) {
        continue;
      }
      const parts = rel.split("/");
      let ownerKey: string | undefined;
      if (parts[1]?.startsWith("@") && parts[3] === "skills") {
        ownerKey = `${parts[1]}/${parts[2] ?? ""}`;
      } else if (!parts[1]?.startsWith("@") && parts[2] === "skills") {
        ownerKey = parts[1];
      }
      if (!ownerKey) {
        continue;
      }
      const entry = extractSkillNameAndEntry(factoryRoot, rel);
      if (entry) {
        const list = skillsByWorker.get(ownerKey) ?? [];
        list.push(entry);
        skillsByWorker.set(ownerKey, list);
      }
    }

    for (const rel of files) {
      if (!rel.startsWith("workers/") || !rel.endsWith("/worker.md")) {
        continue;
      }
      const parts = rel.split("/");
      let canonicalName: string;
      let isOverride = false;
      if (parts.length === 3 && !parts[1]?.startsWith("@")) {
        canonicalName = parts[1] ?? "";
      } else if (parts.length === 4 && parts[1]?.startsWith("@")) {
        const alias = parts[1].slice(1);
        const name = parts[2] ?? "";
        if (!resolver.isSelectedImported("workers", alias, name)) {
          diagnostics.push({
            code: "ORPHAN_DIRECT_OVERRIDE",
            severity: "error",
            message: `Worker override "${rel}" does not match a selected imported worker from imports/${alias}.yaml`,
            filePath: rel,
          });
          continue;
        }
        canonicalName = `@${alias}/${name}`;
        isOverride = true;
      } else {
        continue;
      }

      const readRes = readSafeRelativeFile(factoryRoot, rel);
      if (!readRes.ok || readRes.content === undefined) {
        diagnostics.push(...readRes.diagnostics);
        continue;
      }
      const fmRes = parseFrontmatterMarkdown(readRes.content, rel);
      if (!fmRes.ok || !fmRes.frontmatter) {
        diagnostics.push(...fmRes.diagnostics);
        continue;
      }
      const schemaDiags = this.schemaValidator.validate(
        "worker",
        fmRes.frontmatter,
        {
          filePath: rel,
          resourceKind: "worker",
          resourceId: canonicalName,
        },
      );
      diagnostics.push(...schemaDiags);
      if (schemaDiags.length > 0) {
        continue;
      }

      map.set(canonicalName, {
        canonicalName,
        isOverride,
        filePath: rel,
        frontmatter: fmRes.frontmatter as unknown as RawWorkerFrontmatter,
        body: fmRes.body ?? "",
        skills: skillsByWorker.get(canonicalName) ?? [],
      });
    }

    return map;
  }

  private scanAutomations(
    factoryRoot: string,
    files: readonly string[],
    resolver: ComponentResolver,
    diagnostics: Diagnostic[],
  ): Map<string, ParsedAutomationResource> {
    const map = new Map<string, ParsedAutomationResource>();
    for (const rel of files) {
      if (!rel.startsWith("automations/") || !rel.endsWith("/automation.md")) {
        continue;
      }
      const parts = rel.split("/");
      let canonicalName: string;
      let isOverride = false;
      if (parts.length === 3 && !parts[1]?.startsWith("@")) {
        canonicalName = parts[1] ?? "";
      } else if (parts.length === 4 && parts[1]?.startsWith("@")) {
        const alias = parts[1].slice(1);
        const name = parts[2] ?? "";
        if (!resolver.isSelectedImported("automations", alias, name)) {
          diagnostics.push({
            code: "ORPHAN_DIRECT_OVERRIDE",
            severity: "error",
            message: `Automation override "${rel}" does not match a selected imported automation from imports/${alias}.yaml`,
            filePath: rel,
          });
          continue;
        }
        canonicalName = `@${alias}/${name}`;
        isOverride = true;
      } else {
        continue;
      }

      const readRes = readSafeRelativeFile(factoryRoot, rel);
      if (!readRes.ok || readRes.content === undefined) {
        diagnostics.push(...readRes.diagnostics);
        continue;
      }
      const fmRes = parseFrontmatterMarkdown(readRes.content, rel);
      if (!fmRes.ok || !fmRes.frontmatter) {
        diagnostics.push(...fmRes.diagnostics);
        continue;
      }
      const schemaDiags = this.schemaValidator.validate(
        "automation",
        fmRes.frontmatter,
        {
          filePath: rel,
          resourceKind: "automation",
          resourceId: canonicalName,
        },
      );
      diagnostics.push(...schemaDiags);
      if (schemaDiags.length > 0) {
        continue;
      }

      map.set(canonicalName, {
        canonicalName,
        isOverride,
        filePath: rel,
        frontmatter: fmRes.frontmatter as unknown as RawAutomationFrontmatter,
        body: fmRes.body ?? "",
      });
    }
    return map;
  }

  private scanScorers(
    factoryRoot: string,
    files: readonly string[],
    resolver: ComponentResolver,
    diagnostics: Diagnostic[],
  ): Map<string, ParsedScorerResource> {
    const map = new Map<string, ParsedScorerResource>();
    for (const rel of files) {
      if (!rel.startsWith("scorers/") || !rel.endsWith("/scorer.md")) {
        continue;
      }
      const parts = rel.split("/");
      let canonicalSlug: string;
      let isOverride = false;
      if (parts.length === 3 && !parts[1]?.startsWith("@")) {
        canonicalSlug = parts[1] ?? "";
      } else if (parts.length === 4 && parts[1]?.startsWith("@")) {
        const alias = parts[1].slice(1);
        const name = parts[2] ?? "";
        if (!resolver.isSelectedImported("scorers", alias, name)) {
          diagnostics.push({
            code: "ORPHAN_DIRECT_OVERRIDE",
            severity: "error",
            message: `Scorer override "${rel}" does not match a selected imported scorer from imports/${alias}.yaml`,
            filePath: rel,
          });
          continue;
        }
        canonicalSlug = `@${alias}/${name}`;
        isOverride = true;
      } else {
        continue;
      }

      const readRes = readSafeRelativeFile(factoryRoot, rel);
      if (!readRes.ok || readRes.content === undefined) {
        diagnostics.push(...readRes.diagnostics);
        continue;
      }
      const fmRes = parseFrontmatterMarkdown(readRes.content, rel);
      if (!fmRes.ok || !fmRes.frontmatter) {
        diagnostics.push(...fmRes.diagnostics);
        continue;
      }
      const schemaDiags = this.schemaValidator.validate(
        "scorer",
        fmRes.frontmatter,
        {
          filePath: rel,
          resourceKind: "scorer",
          resourceId: canonicalSlug,
        },
      );
      diagnostics.push(...schemaDiags);
      if (schemaDiags.length > 0) {
        continue;
      }

      map.set(canonicalSlug, {
        canonicalSlug,
        isOverride,
        filePath: rel,
        frontmatter: fmRes.frontmatter as unknown as RawScorerFrontmatter,
        body: fmRes.body ?? "",
      });
    }
    return map;
  }

  private scanWebhooks(
    factoryRoot: string,
    files: readonly string[],
    diagnostics: Diagnostic[],
  ): readonly ParsedWebhookResource[] {
    const out: ParsedWebhookResource[] = [];
    for (const rel of files) {
      if (!rel.startsWith("webhooks/") || !rel.endsWith(".yaml")) {
        continue;
      }
      const name = rel.slice("webhooks/".length, -".yaml".length);
      if (name.includes("/")) {
        continue;
      }
      const readRes = readSafeRelativeFile(factoryRoot, rel);
      if (!readRes.ok || readRes.content === undefined) {
        diagnostics.push(...readRes.diagnostics);
        continue;
      }
      const yamlRes = parseYamlMapping(readRes.content, rel);
      if (!yamlRes.ok || !yamlRes.value) {
        diagnostics.push(...yamlRes.diagnostics);
        continue;
      }
      const schemaDiags = this.schemaValidator.validate("webhook", yamlRes.value, {
        filePath: rel,
        resourceKind: "webhook",
        resourceId: name,
      });
      diagnostics.push(...schemaDiags);
      if (schemaDiags.length > 0) {
        continue;
      }

      const doc = yamlRes.value as unknown as RawWebhookDoc;
      if (doc.deliveryIdHeader !== undefined) {
        if (!VALID_HEADER_NAME_RX.test(doc.deliveryIdHeader)) {
          diagnostics.push({
            code: "WEBHOOK_INVALID_DELIVERY_HEADER",
            severity: "error",
            message: `Invalid HTTP header name "${doc.deliveryIdHeader}"`,
            filePath: rel,
          });
        } else if (
          FORBIDDEN_DELIVERY_HEADERS.has(doc.deliveryIdHeader.toLowerCase())
        ) {
          diagnostics.push({
            code: "WEBHOOK_FORBIDDEN_DELIVERY_HEADER",
            severity: "error",
            message: `deliveryIdHeader "${doc.deliveryIdHeader}" cannot name a credential-bearing header`,
            filePath: rel,
          });
        }
      }

      out.push({ name, filePath: rel, data: doc });
    }
    return out;
  }

  private scanBenchmarks(
    factoryRoot: string,
    files: readonly string[],
    diagnostics: Diagnostic[],
  ): readonly ParsedBenchmarkSuiteResource[] {
    const out: ParsedBenchmarkSuiteResource[] = [];
    for (const rel of files) {
      if (!rel.startsWith("benchmarks/") || !rel.endsWith("/suite.yaml")) {
        continue;
      }
      const parts = rel.split("/");
      if (parts.length !== 3) {
        continue;
      }
      const slug = parts[1] ?? "";
      const readRes = readSafeRelativeFile(factoryRoot, rel);
      if (!readRes.ok || readRes.content === undefined) {
        diagnostics.push(...readRes.diagnostics);
        continue;
      }
      const yamlRes = parseYamlMapping(readRes.content, rel);
      if (!yamlRes.ok || !yamlRes.value) {
        diagnostics.push(...yamlRes.diagnostics);
        continue;
      }
      const schemaDiags = this.schemaValidator.validate(
        "benchmark-suite",
        yamlRes.value,
        {
          filePath: rel,
          resourceKind: "benchmark-suite",
          resourceId: slug,
        },
      );
      diagnostics.push(...schemaDiags);
      if (schemaDiags.length > 0) {
        continue;
      }

      const suiteDoc = yamlRes.value as unknown as RawBenchmarkSuiteDoc;
      const tasksPrefix = `benchmarks/${slug}/tasks/`;
      const taskFilesOnDisk = files
        .filter(
          (f) =>
            f.startsWith(tasksPrefix) &&
            f.endsWith(".yaml") &&
            !f.slice(tasksPrefix.length).includes("/"),
        )
        .map((f) => f.slice(tasksPrefix.length, -".yaml".length));

      const tasks: {
        readonly slug: string;
        readonly filePath: string;
        readonly data: RawBenchmarkTaskDoc;
      }[] = [];

      const declaredSlugs = suiteDoc.tasks ?? [];
      const declaredSet = new Set(declaredSlugs);
      const onDiskSet = new Set(taskFilesOnDisk);

      for (const taskSlug of declaredSlugs) {
        if (!onDiskSet.has(taskSlug)) {
          diagnostics.push({
            code: "BENCHMARK_MISSING_TASK_FILE",
            severity: "error",
            message: `Benchmark suite "${slug}" lists task "${taskSlug}", but "${tasksPrefix}${taskSlug}.yaml" does not exist`,
            filePath: rel,
          });
          continue;
        }
        const taskRel = `${tasksPrefix}${taskSlug}.yaml`;
        const tRead = readSafeRelativeFile(factoryRoot, taskRel);
        if (!tRead.ok || tRead.content === undefined) {
          diagnostics.push(...tRead.diagnostics);
          continue;
        }
        const tYaml = parseYamlMapping(tRead.content, taskRel);
        if (!tYaml.ok || !tYaml.value) {
          diagnostics.push(...tYaml.diagnostics);
          continue;
        }
        const tDiags = this.schemaValidator.validate(
          "benchmark-task",
          tYaml.value,
          {
            filePath: taskRel,
            resourceKind: "benchmark-task",
            resourceId: `${slug}/${taskSlug}`,
          },
        );
        diagnostics.push(...tDiags);
        if (tDiags.length === 0) {
          tasks.push({
            slug: taskSlug,
            filePath: taskRel,
            data: tYaml.value as unknown as RawBenchmarkTaskDoc,
          });
        }
      }

      for (const diskSlug of taskFilesOnDisk) {
        if (!declaredSet.has(diskSlug)) {
          const unlistedRel = `${tasksPrefix}${diskSlug}.yaml`;
          diagnostics.push({
            code: "BENCHMARK_UNLISTED_TASK_FILE",
            severity: "error",
            message: `Task file "${unlistedRel}" is not listed in suite.yaml tasks`,
            filePath: unlistedRel,
          });
          const uRead = readSafeRelativeFile(factoryRoot, unlistedRel);
          if (uRead.ok && uRead.content !== undefined) {
            const uYaml = parseYamlMapping(uRead.content, unlistedRel);
            diagnostics.push(...uYaml.diagnostics);
            if (uYaml.ok && uYaml.value) {
              diagnostics.push(
                ...this.schemaValidator.validate("benchmark-task", uYaml.value, {
                  filePath: unlistedRel,
                  resourceKind: "benchmark-task",
                  resourceId: `${slug}/${diskSlug}`,
                }),
              );
            }
          }
        }
      }

      out.push({
        slug,
        filePath: rel,
        data: suiteDoc,
        tasks,
        taskFilesOnDisk,
      });
    }
    return out;
  }

  private scanOverrideRouters(
    factoryRoot: string,
    files: readonly string[],
    resolver: ComponentResolver,
    diagnostics: Diagnostic[],
  ): Set<string> {
    const set = new Set<string>();
    for (const rel of files) {
      if (!rel.startsWith("routers/") || !rel.endsWith(".yaml")) {
        continue;
      }
      const rest = rel.slice("routers/".length, -".yaml".length);
      if (rest.startsWith("@")) {
        const slash = rest.indexOf("/");
        if (slash <= 1 || slash === rest.length - 1) {
          diagnostics.push({
            code: "INVALID_RESOURCE_PATH",
            severity: "error",
            message: `Invalid direct-override router path "${rel}"`,
            filePath: rel,
          });
          continue;
        }
        const alias = rest.slice(1, slash);
        const name = rest.slice(slash + 1);
        if (!resolver.isSelectedImported("routers", alias, name)) {
          diagnostics.push({
            code: "ORPHAN_DIRECT_OVERRIDE",
            severity: "error",
            message: `Router override "${rel}" does not match a selected imported router from imports/${alias}.yaml`,
            filePath: rel,
          });
          continue;
        }
        set.add(`${alias}/${name}`);
      } else if (!rest.includes("/")) {
        set.add(rest);
      }
      const readRes = readSafeRelativeFile(factoryRoot, rel);
      if (readRes.ok && readRes.content !== undefined) {
        const parsed = parseYamlMapping(readRes.content, rel);
        diagnostics.push(...parsed.diagnostics);
      }
    }
    return set;
  }

  private collectDirectImportRefs(params: {
    readonly rawFactory: RawFactoryDoc;
    readonly effectiveSettings: {
      readonly workerDefaults?: RawWorkerDefaults;
      readonly scorerDefaults?: RawScorerDefaults;
    };
    readonly localWorkers: ReadonlyMap<string, ParsedWorkerResource>;
    readonly localAutomations: ReadonlyMap<string, ParsedAutomationResource>;
    readonly localScorers: ReadonlyMap<string, ParsedScorerResource>;
    readonly localSuites: readonly ParsedBenchmarkSuiteResource[];
  }): {
    readonly runners: Set<string>;
    readonly workers: Set<string>;
    readonly warpWorkers: Set<string>;
  } {
    const runners = new Set<string>();
    const workers = new Set<string>();
    const warpWorkers = new Set<string>();

    const recordRunner = (r: string | null | undefined): void => {
      if (r && parseImportRefAliasAndName(r)) {
        runners.add(r);
      }
    };
    const recordWorker = (w: string | undefined): void => {
      if (!w) {
        return;
      }
      if (w.startsWith("warp/")) {
        warpWorkers.add(w);
      } else if (parseImportRefAliasAndName(w)) {
        workers.add(w);
      }
    };

    recordRunner(params.effectiveSettings.workerDefaults?.runner);
    recordRunner(params.effectiveSettings.scorerDefaults?.runner);

    for (const w of params.localWorkers.values()) {
      recordRunner(w.frontmatter.runner);
      if (w.frontmatter.spawnableBy) {
        for (const sp of w.frontmatter.spawnableBy) {
          recordWorker(sp);
        }
      }
    }

    for (const a of params.localAutomations.values()) {
      recordWorker(a.frontmatter.worker);
      recordRunner(a.frontmatter.runner);
    }

    for (const s of params.localScorers.values()) {
      recordRunner(s.frontmatter.runner);
      if (s.frontmatter.workers) {
        for (const w of s.frontmatter.workers) {
          recordWorker(w);
        }
      }
    }

    for (const suite of params.localSuites) {
      recordWorker(suite.data.worker);
      recordRunner(suite.data.correctnessScorer?.runner);
      if (suite.data.configurations) {
        for (const cfg of suite.data.configurations) {
          if (cfg.workers) {
            for (const w of cfg.workers) {
              recordWorker(w.worker);
            }
          }
        }
      }
    }

    if (params.rawFactory.blueprint) {
      const scanBp = (bp: RawFactoryDoc["blueprint"]): void => {
        if (!bp) {
          return;
        }
        recordWorker(bp.worker);
        if (bp.staffing) {
          for (const w of Object.values(bp.staffing)) {
            recordWorker(w);
          }
        }
        if (bp.workers) {
          for (const w of Object.values(bp.workers)) {
            recordWorker(w);
          }
        }
        if (bp.stages) {
          for (const st of Object.values(bp.stages)) {
            recordWorker(st.worker);
            if (st.staffing) {
              for (const w of Object.values(st.staffing)) {
                recordWorker(w);
              }
            }
            if (st.workers) {
              for (const w of Object.values(st.workers)) {
                recordWorker(w);
              }
            }
            if (st.stages) {
              scanBp({ worker: st.worker, stages: st.stages });
            }
          }
        }
      };
      scanBp(params.rawFactory.blueprint);
    }

    return { runners, workers, warpWorkers };
  }

  private compileAllRunners(params: {
    readonly localRunners: ReadonlyMap<string, ParsedRunnerResource>;
    readonly directRunnerRefs: ReadonlySet<string>;
    readonly resolver: ComponentResolver;
    readonly diagnostics: Diagnostic[];
  }): Map<string, CompiledRunner> {
    const extendedSharedRefs = new Set<string>();
    for (const r of params.localRunners.values()) {
      if (!r.isOverride && typeof r.data.extends === "string") {
        extendedSharedRefs.add(r.data.extends);
      }
    }

    const resolveRunnerInheritance = (
      raw: ParsedRunnerResource,
      stack: ReadonlySet<string>,
      currentSourceDir: string | undefined,
    ): RawRunnerDoc => {
      if (raw.data.extends === undefined) {
        return raw.data;
      }
      const key = refToStringKey(raw.data.extends);
      if (stack.has(key)) {
        params.diagnostics.push({
          code: "RUNNER_EXTENDS_CYCLE",
          severity: "error",
          message: `Cyclic runner extends detected at "${key}"`,
          filePath: raw.filePath,
        });
        return raw.data;
      }
      const parent = params.resolver.resolveRunner(
        raw.data.extends,
        raw.filePath,
        params.diagnostics,
        currentSourceDir,
      );
      if (!parent) {
        return raw.data;
      }
      const nextStack = new Set(stack);
      nextStack.add(key);
      const resolvedParent = resolveRunnerInheritance(
        parent.resource,
        nextStack,
        parent.sourceDir,
      );
      return mergeRunnerDocs(resolvedParent, raw.data);
    };

    const toCompiledRunner = (
      name: string,
      raw: RawRunnerDoc,
      filePath: string,
    ): CompiledRunner => {
      const os: RunnerOs = raw.platform?.os ?? "linux";
      if (os === "linux") {
        if (!raw.platform?.linux?.dockerImage) {
          params.diagnostics.push({
            code: "RUNNER_INVALID_PLATFORM",
            severity: "error",
            message: `Linux runner "${name}" must declare platform.linux.dockerImage`,
            filePath,
          });
        }
        if (raw.platform?.mac !== undefined) {
          params.diagnostics.push({
            code: "RUNNER_INVALID_PLATFORM",
            severity: "error",
            message: `Linux runner "${name}" cannot declare platform.mac`,
            filePath,
          });
        }
      } else if (os === "macos") {
        if (raw.platform?.linux !== undefined) {
          params.diagnostics.push({
            code: "RUNNER_INVALID_PLATFORM",
            severity: "error",
            message: `macOS runner "${name}" cannot declare platform.linux`,
            filePath,
          });
        }
      } else if (os === "windows") {
        if (
          raw.platform?.linux !== undefined ||
          raw.platform?.mac !== undefined
        ) {
          params.diagnostics.push({
            code: "RUNNER_INVALID_PLATFORM",
            severity: "error",
            message: `Windows runner "${name}" cannot declare platform.linux or platform.mac`,
            filePath,
          });
        }
      }

      const setupCommands = (raw.setupCommands ?? []).filter(
        (c): c is string => typeof c === "string",
      );

      return {
        name,
        ...(raw.description ? { description: raw.description } : {}),
        kind:
          os === "linux" && raw.platform?.linux?.dockerImage
            ? "docker"
            : "local-worktree",
        os,
        ...(raw.platform?.arch !== undefined ? { arch: raw.platform.arch } : {}),
        ...(raw.platform?.linux?.dockerImage !== undefined
          ? { dockerImage: raw.platform.linux.dockerImage }
          : {}),
        ...(raw.platform?.linux?.registryCredentialSecretName !== undefined
          ? {
              registryCredentialSecretName:
                raw.platform.linux.registryCredentialSecretName,
            }
          : {}),
        ...(raw.platform?.mac?.version !== undefined
          ? { macVersion: raw.platform.mac.version }
          : {}),
        ...(raw.instanceShape !== undefined
          ? { instanceShape: raw.instanceShape }
          : {}),
        capabilities: {
          computerUse: raw.capabilities?.computerUse ?? false,
        },
        setupCommands,
        ...(typeof raw.extends === "string" ? { extendsRef: raw.extends } : {}),
      };
    };

    const compiled = new Map<string, CompiledRunner>();
    for (const [name, r] of params.localRunners.entries()) {
      const merged = resolveRunnerInheritance(r, new Set<string>(), undefined);
      compiled.set(name, toCompiledRunner(name, merged, r.filePath));
    }

    for (const bundle of params.resolver.imports.values()) {
      for (const itemName of bundle.selectedRunners) {
        const canonical = `@${bundle.alias}/${itemName}`;
        const ref = `${bundle.alias}/${itemName}`;
        if (compiled.has(canonical)) {
          continue;
        }
        if (
          extendedSharedRefs.has(ref) &&
          !params.directRunnerRefs.has(ref)
        ) {
          continue;
        }
        const resolved = params.resolver.resolveRunner(
          ref,
          `imports/${bundle.alias}.yaml`,
          params.diagnostics,
        );
        if (resolved) {
          const merged = resolveRunnerInheritance(
            resolved.resource,
            new Set<string>(),
            resolved.sourceDir,
          );
          compiled.set(
            canonical,
            toCompiledRunner(canonical, merged, resolved.resource.filePath),
          );
        }
      }
    }

    return compiled;
  }

  private resolveRunnerRef(
    rawRunner: string | undefined,
    compiledRunners: ReadonlyMap<string, CompiledRunner>,
    filePath: string,
    diagnostics: Diagnostic[],
  ): string | undefined {
    if (rawRunner === undefined) {
      return undefined;
    }
    if (compiledRunners.has(rawRunner)) {
      return rawRunner;
    }
    const parsed = parseImportRefAliasAndName(rawRunner);
    if (parsed) {
      const atName = `@${parsed.alias}/${parsed.name}`;
      if (compiledRunners.has(atName)) {
        return atName;
      }
    }
    diagnostics.push({
      code: "UNKNOWN_RUNNER_REF",
      severity: "error",
      message: `Referenced runner "${rawRunner}" does not exist`,
      filePath,
    });
    return undefined;
  }

  private compileSingleWorker(params: {
    readonly canonicalName: string;
    readonly parsed: ParsedWorkerResource;
    readonly currentSourceDir: string | undefined;
    readonly resolver: ComponentResolver;
    readonly workerDefaults: RawWorkerDefaults | undefined;
    readonly defaultRunnerResolved: string | undefined;
    readonly factoryHooks: readonly CompiledHookSource[];
    readonly factoryNetworkPolicy: NetworkPolicy | undefined;
    readonly effectiveFactorySkillsMap: ReadonlyMap<string, SkillEntry>;
    readonly compiledRunners: ReadonlyMap<string, CompiledRunner>;
    readonly resolveRepoRef: (ref: RepoRef, filePath: string) => RepoRef | undefined;
    readonly diagnostics: Diagnostic[];
  }): CompiledWorker {
    const resolveChain = (
      w: ParsedWorkerResource,
      stack: ReadonlySet<string>,
      sourceDir: string | undefined,
    ): {
      readonly sharedBase?: ExecutionSettingsState & {
        readonly role?: string | null;
        readonly description?: string | null;
        readonly prompt: string;
        readonly skills: readonly SkillEntry[];
      };
    } => {
      if (w.frontmatter.extends === undefined) {
        return {};
      }
      const key = refToStringKey(w.frontmatter.extends);
      if (stack.has(key)) {
        params.diagnostics.push({
          code: "WORKER_EXTENDS_CYCLE",
          severity: "error",
          message: `Cyclic worker extends detected at "${key}"`,
          filePath: w.filePath,
        });
        return {};
      }
      const parent = params.resolver.resolveWorker(
        w.frontmatter.extends,
        w.filePath,
        params.diagnostics,
        sourceDir,
      );
      if (!parent) {
        return {};
      }
      const nextStack = new Set(stack);
      nextStack.add(key);
      const grand = resolveChain(
        parent.resource,
        nextStack,
        parent.sourceDir,
      );

      let state: ExecutionSettingsState = grand.sharedBase ?? {
        secrets: [],
        mcpServers: {},
        requiredRepos: [],
      };

      const pFm = parent.resource.frontmatter;
      const mh = applyHarnessOverride(
        state.model,
        state.harness,
        pFm.model,
        pFm.harness,
        parent.resource.filePath,
        params.diagnostics,
      );
      const pRunner =
        pFm.runner === undefined || pFm.runner === null
          ? state.runner
          : this.resolveRunnerRef(
              pFm.runner,
              params.compiledRunners,
              parent.resource.filePath,
              params.diagnostics,
            );
      const pRepos =
        pFm.requiredRepos !== undefined
          ? pFm.requiredRepos
              .map((r) => params.resolveRepoRef(r, parent.resource.filePath))
              .filter((r): r is RepoRef => r !== undefined)
          : state.requiredRepos;

      state = {
        model: mh.model,
        harness: mh.harness,
        runner: pRunner,
        secrets: pFm.secrets !== undefined ? pFm.secrets : state.secrets,
        mcpServers:
          pFm.mcpServers !== undefined
            ? normalizeMcpServers(pFm.mcpServers)
            : state.mcpServers,
        hooks: parent.resource.isWarpHosted
          ? undefined
          : pFm.hooks !== undefined
            ? pFm.hooks
            : state.hooks,
        networkPolicy: normalizeNetworkPolicy(
          pFm.networkPolicy,
          state.networkPolicy,
        ),
        requiredRepos: pRepos,
      };

      let promptText = parent.resource.body;
      if (grand.sharedBase && parent.resource.frontmatter.extends !== undefined) {
        const expandedParent = expandPromptTemplate({
          prompt: grand.sharedBase.prompt,
          values: pFm.params,
          localBodyOverride: parent.resource.body,
          filePath: parent.resource.filePath,
          resourceKind: "worker",
          resourceId: parent.resource.canonicalName,
        });
        params.diagnostics.push(...expandedParent.diagnostics);
        promptText = expandedParent.text;
      }

      const role =
        pFm.workerRole !== undefined
          ? pFm.workerRole
          : grand.sharedBase?.role;

      return {
        sharedBase: {
          ...state,
          role,
          description: pFm.description ?? grand.sharedBase?.description,
          prompt: promptText,
          skills: [
            ...(grand.sharedBase?.skills ?? []),
            ...parent.resource.skills,
          ],
        },
      };
    };

    const { sharedBase } = resolveChain(
      params.parsed,
      new Set<string>(),
      params.currentSourceDir,
    );

    let state: ExecutionSettingsState = {
      model: sharedBase?.model,
      harness: sharedBase?.harness,
      runner: sharedBase?.runner,
      secrets: sharedBase?.secrets ?? [],
      mcpServers: sharedBase?.mcpServers ?? {},
      hooks: sharedBase?.hooks,
      networkPolicy: sharedBase?.networkPolicy ?? params.factoryNetworkPolicy,
      requiredRepos: sharedBase?.requiredRepos ?? [],
    };

    if (params.workerDefaults) {
      const wd = params.workerDefaults;
      const mh = applyHarnessOverride(
        state.model,
        state.harness,
        wd.model,
        wd.harness,
        "factory.yaml",
        params.diagnostics,
      );
      state = {
        ...state,
        model: mh.model,
        harness: mh.harness,
        runner:
          wd.runner !== undefined && wd.runner !== null
            ? params.defaultRunnerResolved
            : state.runner,
        secrets: wd.secrets !== undefined ? wd.secrets : state.secrets,
        mcpServers:
          wd.mcpServers !== undefined
            ? normalizeMcpServers(wd.mcpServers)
            : state.mcpServers,
        hooks: wd.hooks !== undefined ? wd.hooks : state.hooks,
      };
    }

    const fm = params.parsed.frontmatter;
    const mhLocal = applyHarnessOverride(
      state.model,
      state.harness,
      fm.model,
      fm.harness,
      params.parsed.filePath,
      params.diagnostics,
    );
    const localRunner =
      fm.runner === undefined || fm.runner === null
        ? state.runner
        : this.resolveRunnerRef(
            fm.runner,
            params.compiledRunners,
            params.parsed.filePath,
            params.diagnostics,
          );
    const localRepos =
      fm.requiredRepos !== undefined
        ? fm.requiredRepos
            .map((r) => params.resolveRepoRef(r, params.parsed.filePath))
            .filter((r): r is RepoRef => r !== undefined)
        : state.requiredRepos;

    const workerHooksRaw =
      fm.hooks !== undefined ? fm.hooks : (state.hooks ?? []);
    const workerHooks = validateAndCompileHooks({
      rawHooks: workerHooksRaw,
      origin: "worker",
      resolveRepo: params.resolveRepoRef,
      filePath: params.parsed.filePath,
      diagnostics: params.diagnostics,
    });
    const combinedHooks: CompiledHookSource[] = [
      ...workerHooks,
      ...params.factoryHooks,
    ];

    const finalNetworkPolicy = normalizeNetworkPolicy(
      fm.networkPolicy,
      state.networkPolicy,
    );

    let finalPrompt = params.parsed.body;
    if (fm.extends !== undefined && sharedBase) {
      const expanded = expandPromptTemplate({
        prompt: sharedBase.prompt,
        values: fm.params,
        localBodyOverride: params.parsed.body,
        filePath: params.parsed.filePath,
        resourceKind: "worker",
        resourceId: params.canonicalName,
      });
      params.diagnostics.push(...expanded.diagnostics);
      finalPrompt = expanded.text;
    } else if (fm.extends === undefined) {
      const expanded = expandPromptTemplate({
        prompt: params.parsed.body,
        values: undefined,
        filePath: params.parsed.filePath,
        resourceKind: "worker",
        resourceId: params.canonicalName,
      });
      params.diagnostics.push(...expanded.diagnostics);
      finalPrompt = expanded.text;
    }

    const rawRole =
      fm.workerRole === null
        ? "custom"
        : fm.workerRole !== undefined
          ? fm.workerRole
          : sharedBase?.role ?? "custom";
    const normalizedRole: WorkerRole =
      rawRole !== null &&
      rawRole !== undefined &&
      VALID_WORKER_ROLES.has(rawRole as WorkerRole)
        ? (rawRole as WorkerRole)
        : "custom";

    const mergedSkills = new Map<string, SkillEntry>();
    for (const [k, v] of params.effectiveFactorySkillsMap.entries()) {
      mergedSkills.set(k, v);
    }
    if (sharedBase) {
      for (const s of sharedBase.skills) {
        mergedSkills.set(s.name, s);
      }
    }
    for (const s of params.parsed.skills) {
      mergedSkills.set(s.name, s);
    }

    const description =
      fm.description === null
        ? undefined
        : fm.description ?? sharedBase?.description ?? undefined;

    return {
      name: params.canonicalName,
      ...(description !== undefined ? { description } : {}),
      workerRole: normalizedRole,
      spawnableBy: [],
      ...(mhLocal.model !== undefined ? { model: mhLocal.model } : {}),
      ...(mhLocal.harness !== undefined ? { harness: mhLocal.harness } : {}),
      ...(localRunner !== undefined ? { runner: localRunner } : {}),
      secrets: fm.secrets !== undefined ? fm.secrets : state.secrets,
      mcpServers:
        fm.mcpServers !== undefined
          ? normalizeMcpServers(fm.mcpServers)
          : state.mcpServers,
      requiredRepos: localRepos,
      hooks: combinedHooks,
      ...(finalNetworkPolicy !== undefined
        ? { networkPolicy: finalNetworkPolicy }
        : {}),
      prompt: finalPrompt,
      skillPaths: Array.from(mergedSkills.values()).map((s) => s.filePath),
      ...(typeof fm.extends === "string" ? { extendsRef: fm.extends } : {}),
    };
  }

  private compileAllWorkers(params: {
    readonly localWorkers: ReadonlyMap<string, ParsedWorkerResource>;
    readonly directWorkerRefs: ReadonlySet<string>;
    readonly directWarpWorkerRefs: ReadonlySet<string>;
    readonly resolver: ComponentResolver;
    readonly workerDefaults: RawWorkerDefaults | undefined;
    readonly defaultRunnerResolved: string | undefined;
    readonly factoryHooks: readonly CompiledHookSource[];
    readonly factoryNetworkPolicy: NetworkPolicy | undefined;
    readonly effectiveFactorySkillsMap: ReadonlyMap<string, SkillEntry>;
    readonly compiledRunners: ReadonlyMap<string, CompiledRunner>;
    readonly resolveRepoRef: (ref: RepoRef, filePath: string) => RepoRef | undefined;
    readonly diagnostics: Diagnostic[];
  }): Map<string, CompiledWorker> {
    const extendedSharedRefs = new Set<string>();
    for (const w of params.localWorkers.values()) {
      if (!w.isOverride && typeof w.frontmatter.extends === "string") {
        extendedSharedRefs.add(w.frontmatter.extends);
      }
    }

    const compiled = new Map<string, CompiledWorker>();

    for (const [name, parsed] of params.localWorkers.entries()) {
      compiled.set(
        name,
        this.compileSingleWorker({
          canonicalName: name,
          parsed,
          currentSourceDir: undefined,
          resolver: params.resolver,
          workerDefaults: params.workerDefaults,
          defaultRunnerResolved: params.defaultRunnerResolved,
          factoryHooks: params.factoryHooks,
          factoryNetworkPolicy: params.factoryNetworkPolicy,
          effectiveFactorySkillsMap: params.effectiveFactorySkillsMap,
          compiledRunners: params.compiledRunners,
          resolveRepoRef: params.resolveRepoRef,
          diagnostics: params.diagnostics,
        }),
      );
    }

    for (const bundle of params.resolver.imports.values()) {
      for (const itemName of bundle.selectedWorkers) {
        const canonical = `@${bundle.alias}/${itemName}`;
        const ref = `${bundle.alias}/${itemName}`;
        if (compiled.has(canonical)) {
          continue;
        }
        if (
          extendedSharedRefs.has(ref) &&
          !params.directWorkerRefs.has(ref)
        ) {
          continue;
        }
        const resolved = params.resolver.resolveWorker(
          ref,
          `imports/${bundle.alias}.yaml`,
          params.diagnostics,
        );
        if (resolved) {
          compiled.set(
            canonical,
            this.compileSingleWorker({
              canonicalName: canonical,
              parsed: resolved.resource,
              currentSourceDir: resolved.sourceDir,
              resolver: params.resolver,
              workerDefaults: params.workerDefaults,
              defaultRunnerResolved: params.defaultRunnerResolved,
              factoryHooks: params.factoryHooks,
              factoryNetworkPolicy: params.factoryNetworkPolicy,
              effectiveFactorySkillsMap: params.effectiveFactorySkillsMap,
              compiledRunners: params.compiledRunners,
              resolveRepoRef: params.resolveRepoRef,
              diagnostics: params.diagnostics,
            }),
          );
        }
      }
    }

    for (const warpRef of params.directWarpWorkerRefs) {
      this.resolveOrMaterializeWorkerRef({
        rawWorker: warpRef,
        compiledWorkersMap: compiled,
        resolver: params.resolver,
        workerDefaults: params.workerDefaults,
        defaultRunnerResolved: params.defaultRunnerResolved,
        factoryHooks: params.factoryHooks,
        factoryNetworkPolicy: params.factoryNetworkPolicy,
        effectiveFactorySkillsMap: params.effectiveFactorySkillsMap,
        compiledRunners: params.compiledRunners,
        resolveRepoRef: params.resolveRepoRef,
        demoteWarpForeman: false,
        filePath: "factory.yaml",
        diagnostics: params.diagnostics,
      });
    }

    return compiled;
  }

  private resolveOrMaterializeWorkerRef(params: {
    readonly rawWorker: string;
    readonly compiledWorkersMap: Map<string, CompiledWorker>;
    readonly resolver: ComponentResolver;
    readonly workerDefaults: RawWorkerDefaults | undefined;
    readonly defaultRunnerResolved: string | undefined;
    readonly factoryHooks: readonly CompiledHookSource[];
    readonly factoryNetworkPolicy: NetworkPolicy | undefined;
    readonly effectiveFactorySkillsMap: ReadonlyMap<string, SkillEntry>;
    readonly compiledRunners: ReadonlyMap<string, CompiledRunner>;
    readonly resolveRepoRef: (ref: RepoRef, filePath: string) => RepoRef | undefined;
    readonly demoteWarpForeman: boolean;
    readonly filePath: string;
    readonly diagnostics: Diagnostic[];
  }): string | undefined {
    const { rawWorker } = params;
    if (params.compiledWorkersMap.has(rawWorker)) {
      return rawWorker;
    }

    const importParsed = parseImportRefAliasAndName(rawWorker);
    if (importParsed) {
      const canonical = `@${importParsed.alias}/${importParsed.name}`;
      if (params.compiledWorkersMap.has(canonical)) {
        return canonical;
      }
      const resolved = params.resolver.resolveWorker(
        rawWorker,
        params.filePath,
        params.diagnostics,
      );
      if (resolved) {
        const compiled = this.compileSingleWorker({
          canonicalName: canonical,
          parsed: resolved.resource,
          currentSourceDir: resolved.sourceDir,
          resolver: params.resolver,
          workerDefaults: params.workerDefaults,
          defaultRunnerResolved: params.defaultRunnerResolved,
          factoryHooks: params.factoryHooks,
          factoryNetworkPolicy: params.factoryNetworkPolicy,
          effectiveFactorySkillsMap: params.effectiveFactorySkillsMap,
          compiledRunners: params.compiledRunners,
          resolveRepoRef: params.resolveRepoRef,
          diagnostics: params.diagnostics,
        });
        params.compiledWorkersMap.set(
          canonical,
          params.demoteWarpForeman && compiled.workerRole === "foreman"
            ? { ...compiled, workerRole: "custom" }
            : compiled,
        );
        return canonical;
      }
      return undefined;
    }

    const warpMatch = /^(warp\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*)@([^@\s][^@\r\n]*)$/.exec(
      rawWorker,
    );
    if (warpMatch) {
      const canonical = warpMatch[1] ?? rawWorker;
      params.resolver.recordWarpWorkerRef(
        rawWorker,
        params.filePath,
        params.diagnostics,
      );
      if (params.compiledWorkersMap.has(canonical)) {
        return canonical;
      }
      const resolved = params.resolver.resolveWorker(
        rawWorker,
        params.filePath,
        params.diagnostics,
      );
      if (resolved) {
        const compiled = this.compileSingleWorker({
          canonicalName: canonical,
          parsed: resolved.resource,
          currentSourceDir: resolved.sourceDir,
          resolver: params.resolver,
          workerDefaults: params.workerDefaults,
          defaultRunnerResolved: params.defaultRunnerResolved,
          factoryHooks: params.factoryHooks,
          factoryNetworkPolicy: params.factoryNetworkPolicy,
          effectiveFactorySkillsMap: params.effectiveFactorySkillsMap,
          compiledRunners: params.compiledRunners,
          resolveRepoRef: params.resolveRepoRef,
          diagnostics: params.diagnostics,
        });
        params.compiledWorkersMap.set(
          canonical,
          params.demoteWarpForeman && compiled.workerRole === "foreman"
            ? { ...compiled, workerRole: "custom" }
            : compiled,
        );
        return canonical;
      }
      return undefined;
    }

    params.diagnostics.push({
      code: "UNKNOWN_WORKER_REF",
      severity: "error",
      message: `Referenced worker "${rawWorker}" does not exist`,
      filePath: params.filePath,
    });
    return undefined;
  }

  private normalizeExistingWorkerName(
    rawWorker: string,
    compiledWorkersMap: ReadonlyMap<string, CompiledWorker>,
    filePath: string,
    diagnostics: Diagnostic[],
  ): string | undefined {
    if (compiledWorkersMap.has(rawWorker)) {
      return rawWorker;
    }
    const parsed = parseImportRefAliasAndName(rawWorker);
    if (parsed) {
      const canonical = `@${parsed.alias}/${parsed.name}`;
      if (compiledWorkersMap.has(canonical)) {
        return canonical;
      }
    }
    const warpMatch = /^(warp\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*)@/.exec(
      rawWorker,
    );
    if (warpMatch && warpMatch[1] && compiledWorkersMap.has(warpMatch[1])) {
      return warpMatch[1];
    }
    diagnostics.push({
      code: "UNKNOWN_WORKER_REF",
      severity: "error",
      message: `Referenced worker "${rawWorker}" does not exist`,
      filePath,
    });
    return undefined;
  }

  private compileAllAutomations(params: {
    readonly localAutomations: ReadonlyMap<string, ParsedAutomationResource>;
    readonly resolver: ComponentResolver;
    readonly workerDefaults: RawWorkerDefaults | undefined;
    readonly compiledWorkersMap: ReadonlyMap<string, CompiledWorker>;
    readonly compiledRunners: ReadonlyMap<string, CompiledRunner>;
    readonly foremanWorker: string;
    readonly hasBlueprint: boolean;
    readonly stageNames: ReadonlySet<string>;
    readonly resolveRepoRef: (ref: RepoRef, filePath: string) => RepoRef | undefined;
    readonly checkRouterRef: (model: string | undefined, filePath: string) => void;
    readonly diagnostics: Diagnostic[];
  }): Readonly<Record<string, CompiledAutomation>> {
    const extendedSharedRefs = new Set<string>();
    for (const a of params.localAutomations.values()) {
      if (!a.isOverride && typeof a.frontmatter.extends === "string") {
        extendedSharedRefs.add(a.frontmatter.extends);
      }
    }

    const resolveChain = (
      auto: ParsedAutomationResource,
      stack: ReadonlySet<string>,
      sourceDir: string | undefined,
    ): { readonly fm: RawAutomationFrontmatter; readonly body: string } => {
      if (auto.frontmatter.extends === undefined) {
        return { fm: auto.frontmatter, body: auto.body };
      }
      const key = refToStringKey(auto.frontmatter.extends);
      if (stack.has(key)) {
        params.diagnostics.push({
          code: "AUTOMATION_EXTENDS_CYCLE",
          severity: "error",
          message: `Cyclic automation extends detected at "${key}"`,
          filePath: auto.filePath,
        });
        return { fm: auto.frontmatter, body: auto.body };
      }
      const parent = params.resolver.resolveAutomation(
        auto.frontmatter.extends,
        auto.filePath,
        params.diagnostics,
        sourceDir,
      );
      if (!parent) {
        return { fm: auto.frontmatter, body: auto.body };
      }
      const nextStack = new Set(stack);
      nextStack.add(key);
      const resolvedParent = resolveChain(
        parent.resource,
        nextStack,
        parent.sourceDir,
      );
      return {
        fm: mergeAutomationFrontmatter(resolvedParent.fm, auto.frontmatter),
        body: auto.body.trim().length > 0 ? auto.body : resolvedParent.body,
      };
    };

    const compileOne = (
      name: string,
      parsed: ParsedAutomationResource,
      sourceDir: string | undefined,
    ): CompiledAutomation => {
      const { fm, body } = resolveChain(parsed, new Set<string>(), sourceDir);

      const triggersRaw = fm.triggers ?? [];
      if (triggersRaw.length === 0) {
        params.diagnostics.push({
          code: "AUTOMATION_MISSING_TRIGGERS",
          severity: "error",
          message: `Automation "${name}" must declare at least one trigger`,
          filePath: parsed.filePath,
        });
      }

      let unnamedSchedules = 0;
      const scheduleNames = new Set<string>();
      const triggers: CompiledTrigger[] = [];

      for (const t of triggersRaw) {
        const isCron = t.provider === "schedule" && t.event === "cron_fired";
        if (isCron) {
          if (!t.schedule) {
            params.diagnostics.push({
              code: "AUTOMATION_MISSING_SCHEDULE",
              severity: "error",
              message: `Schedule trigger on "${name}" must declare schedule.cron`,
              filePath: parsed.filePath,
            });
          } else if (
            t.schedule.name === undefined ||
            t.schedule.name === null ||
            t.schedule.name.trim().length === 0
          ) {
            unnamedSchedules += 1;
            if (unnamedSchedules > 1) {
              params.diagnostics.push({
                code: "AUTOMATION_MULTIPLE_UNNAMED_SCHEDULES",
                severity: "error",
                message: `Automation "${name}" may omit schedule.name on at most one inline schedule`,
                filePath: parsed.filePath,
              });
            }
          } else {
            if (scheduleNames.has(t.schedule.name)) {
              params.diagnostics.push({
                code: "AUTOMATION_DUPLICATE_SCHEDULE_NAME",
                severity: "error",
                message: `Duplicate schedule name "${t.schedule.name}" in automation "${name}"`,
                filePath: parsed.filePath,
              });
            }
            scheduleNames.add(t.schedule.name);
          }
        } else if (t.schedule !== undefined) {
          params.diagnostics.push({
            code: "AUTOMATION_UNEXPECTED_SCHEDULE",
            severity: "error",
            message: `Non-schedule trigger "${t.provider}/${t.event}" on "${name}" cannot declare schedule`,
            filePath: parsed.filePath,
          });
        }

        triggers.push({
          provider: t.provider as CompiledTrigger["provider"],
          event: t.event,
          filter: t.filter ?? {},
          ...(t.schedule
            ? {
                schedule: {
                  ...(t.schedule.name ? { name: t.schedule.name } : {}),
                  cron: t.schedule.cron,
                },
              }
            : {}),
        });
      }

      if (fm.stage !== undefined && fm.worker !== undefined) {
        params.diagnostics.push({
          code: "AUTOMATION_AMBIGUOUS_TARGET",
          severity: "error",
          message: `Automation "${name}" cannot target both worker and stage`,
          filePath: parsed.filePath,
        });
      }

      if (fm.stage !== undefined) {
        if (!params.hasBlueprint) {
          params.diagnostics.push({
            code: "AUTOMATION_STAGE_REQUIRES_BLUEPRINT",
            severity: "error",
            message: `Automation "${name}" targets stage "${fm.stage}", but factory.yaml defines no blueprint`,
            filePath: parsed.filePath,
          });
        } else if (!params.stageNames.has(fm.stage)) {
          params.diagnostics.push({
            code: "AUTOMATION_UNKNOWN_STAGE",
            severity: "error",
            message: `Automation "${name}" targets unknown blueprint stage "${fm.stage}"`,
            filePath: parsed.filePath,
          });
        }

        const forbiddenFields: string[] = [];
        if (fm.model !== undefined) forbiddenFields.push("model");
        if (fm.harness !== undefined) forbiddenFields.push("harness");
        if (fm.runner !== undefined) forbiddenFields.push("runner");
        if (fm.secrets !== undefined) forbiddenFields.push("secrets");
        if (fm.mcpServers !== undefined) forbiddenFields.push("mcpServers");
        if (fm.requiredRepos !== undefined) forbiddenFields.push("requiredRepos");

        if (forbiddenFields.length > 0) {
          params.diagnostics.push({
            code: "AUTOMATION_STAGE_OVERRIDE_FORBIDDEN",
            severity: "error",
            message: `Stage-targeted automation "${name}" cannot declare execution overrides: ${forbiddenFields.join(", ")}`,
            filePath: parsed.filePath,
          });
        }

        const target: AutomationTarget = { kind: "stage", stage: fm.stage };
        return {
          name,
          ...(fm.displayName ? { displayName: fm.displayName } : {}),
          enabled: fm.enabled ?? true,
          target,
          triggers,
          prompt: body,
          ...(typeof fm.extends === "string" ? { extendsRef: fm.extends } : {}),
        };
      }

      const rawWorkerName = fm.worker ?? params.foremanWorker;
      const resolvedWorkerName =
        this.normalizeExistingWorkerName(
          rawWorkerName,
          params.compiledWorkersMap,
          parsed.filePath,
          params.diagnostics,
        ) ?? rawWorkerName;
      const targetWorker = params.compiledWorkersMap.get(resolvedWorkerName);

      const baseModel =
        targetWorker?.model ??
        (params.workerDefaults?.model !== null
          ? params.workerDefaults?.model
          : undefined);
      const baseHarness = targetWorker?.harness;
      const mh = applyHarnessOverride(
        baseModel,
        baseHarness,
        fm.model,
        fm.harness,
        parsed.filePath,
        params.diagnostics,
      );
      params.checkRouterRef(mh.model, parsed.filePath);

      const resolvedRunner =
        fm.runner === undefined || fm.runner === null
          ? targetWorker?.runner
          : this.resolveRunnerRef(
              fm.runner,
              params.compiledRunners,
              parsed.filePath,
              params.diagnostics,
            );

      const autoRepos = (fm.requiredRepos ?? [])
        .map((r) => params.resolveRepoRef(r, parsed.filePath))
        .filter((r): r is RepoRef => r !== undefined);

      const combinedRepos: RepoRef[] = [];
      const seenRepoKeys = new Set<string>();
      for (const r of [...(targetWorker?.requiredRepos ?? []), ...autoRepos]) {
        const rk = `${r.codeForge ?? ""}:${r.owner}/${r.name}`;
        if (!seenRepoKeys.has(rk)) {
          seenRepoKeys.add(rk);
          combinedRepos.push(r);
        }
      }

      const target: AutomationTarget = {
        kind: "worker",
        worker: resolvedWorkerName,
      };

      return {
        name,
        ...(fm.displayName ? { displayName: fm.displayName } : {}),
        enabled: fm.enabled ?? true,
        target,
        triggers,
        prompt: body,
        ...(mh.model !== undefined ? { model: mh.model } : {}),
        ...(mh.harness !== undefined ? { harness: mh.harness } : {}),
        ...(resolvedRunner !== undefined ? { runner: resolvedRunner } : {}),
        secrets:
          fm.secrets !== undefined
            ? fm.secrets
            : (targetWorker?.secrets ?? []),
        mcpServers:
          fm.mcpServers !== undefined
            ? normalizeMcpServers(fm.mcpServers)
            : (targetWorker?.mcpServers ?? {}),
        requiredRepos: combinedRepos,
        ...(typeof fm.extends === "string" ? { extendsRef: fm.extends } : {}),
      };
    };

    const out: Record<string, CompiledAutomation> = {};
    for (const [name, parsed] of params.localAutomations.entries()) {
      out[name] = compileOne(name, parsed, undefined);
    }

    for (const bundle of params.resolver.imports.values()) {
      for (const itemName of bundle.selectedAutomations) {
        const canonical = `@${bundle.alias}/${itemName}`;
        const ref = `${bundle.alias}/${itemName}`;
        if (out[canonical] !== undefined || extendedSharedRefs.has(ref)) {
          continue;
        }
        const resolved = params.resolver.resolveAutomation(
          ref,
          `imports/${bundle.alias}.yaml`,
          params.diagnostics,
        );
        if (resolved) {
          out[canonical] = compileOne(
            canonical,
            resolved.resource,
            resolved.sourceDir,
          );
        }
      }
    }

    return out;
  }

  private compileAllScorers(params: {
    readonly localScorers: ReadonlyMap<string, ParsedScorerResource>;
    readonly resolver: ComponentResolver;
    readonly scorerDefaults: RawScorerDefaults | undefined;
    readonly compiledWorkersMap: ReadonlyMap<string, CompiledWorker>;
    readonly compiledRunners: ReadonlyMap<string, CompiledRunner>;
    readonly hasBlueprint: boolean;
    readonly stageNames: ReadonlySet<string>;
    readonly checkRouterRef: (model: string | undefined, filePath: string) => void;
    readonly diagnostics: Diagnostic[];
  }): Readonly<Record<string, CompiledScorer>> {
    const extendedSharedRefs = new Set<string>();
    for (const s of params.localScorers.values()) {
      if (!s.isOverride && typeof s.frontmatter.extends === "string") {
        extendedSharedRefs.add(s.frontmatter.extends);
      }
    }

    const resolveChain = (
      scorer: ParsedScorerResource,
      stack: ReadonlySet<string>,
      sourceDir: string | undefined,
    ): { readonly fm: RawScorerFrontmatter; readonly body: string } => {
      if (scorer.frontmatter.extends === undefined) {
        return { fm: scorer.frontmatter, body: scorer.body };
      }
      const key = refToStringKey(scorer.frontmatter.extends);
      if (stack.has(key)) {
        params.diagnostics.push({
          code: "SCORER_EXTENDS_CYCLE",
          severity: "error",
          message: `Cyclic scorer extends detected at "${key}"`,
          filePath: scorer.filePath,
        });
        return { fm: scorer.frontmatter, body: scorer.body };
      }
      const parent = params.resolver.resolveScorer(
        scorer.frontmatter.extends,
        scorer.filePath,
        params.diagnostics,
        sourceDir,
      );
      if (!parent) {
        return { fm: scorer.frontmatter, body: scorer.body };
      }
      const nextStack = new Set(stack);
      nextStack.add(key);
      const resolvedParent = resolveChain(
        parent.resource,
        nextStack,
        parent.sourceDir,
      );
      return {
        fm: mergeScorerFrontmatter(resolvedParent.fm, scorer.frontmatter),
        body: scorer.body.trim().length > 0 ? scorer.body : resolvedParent.body,
      };
    };

    const seenNames = new Map<string, string>();
    const out: Record<string, CompiledScorer> = {};

    const compileOne = (
      slug: string,
      parsed: ParsedScorerResource,
      sourceDir: string | undefined,
    ): CompiledScorer => {
      const { fm, body } = resolveChain(parsed, new Set<string>(), sourceDir);

      if (body.trim().length === 0) {
        params.diagnostics.push({
          code: "SCORER_EMPTY_RUBRIC",
          severity: "error",
          message: `Scorer "${slug}" must have a non-empty evaluation rubric body`,
          filePath: parsed.filePath,
        });
      }

      const prevSlug = seenNames.get(fm.name);
      if (prevSlug) {
        params.diagnostics.push({
          code: "SCORER_DUPLICATE_NAME",
          severity: "error",
          message: `Duplicate scorer name "${fm.name}" (${prevSlug} and ${parsed.filePath})`,
          filePath: parsed.filePath,
        });
      } else {
        seenNames.set(fm.name, parsed.filePath);
      }

      const targetCount =
        (fm.workers !== undefined ? 1 : 0) +
        (fm.stages !== undefined ? 1 : 0) +
        (fm.scopeMode !== undefined ? 1 : 0);

      let target: ScorerTarget = { kind: "task" };
      if (targetCount !== 1) {
        params.diagnostics.push({
          code: "SCORER_INVALID_TARGET",
          severity: "error",
          message: `Scorer "${slug}" must target exactly one of workers, stages, or scopeMode: task`,
          filePath: parsed.filePath,
        });
      } else if (fm.workers !== undefined) {
        const resolvedWorkers: string[] = [];
        for (const w of fm.workers) {
          const nw = this.normalizeExistingWorkerName(
            w,
            params.compiledWorkersMap,
            parsed.filePath,
            params.diagnostics,
          );
          if (nw) {
            resolvedWorkers.push(nw);
          }
        }
        target = { kind: "workers", workers: resolvedWorkers };
      } else if (fm.stages !== undefined) {
        if (!params.hasBlueprint) {
          params.diagnostics.push({
            code: "SCORER_STAGE_REQUIRES_BLUEPRINT",
            severity: "error",
            message: `Scorer "${slug}" targets stages, but factory.yaml defines no blueprint`,
            filePath: parsed.filePath,
          });
        } else {
          for (const st of fm.stages) {
            if (!params.stageNames.has(st)) {
              params.diagnostics.push({
                code: "SCORER_UNKNOWN_STAGE",
                severity: "error",
                message: `Scorer "${slug}" targets unknown blueprint stage "${st}"`,
                filePath: parsed.filePath,
              });
            }
          }
        }
        target = { kind: "stages", stages: fm.stages };
      } else {
        target = { kind: "task" };
      }

      const labels = (fm.labels ?? []).map((l) => ({
        value: l.value,
        score: l.score,
        ...(l.description ? { description: l.description } : {}),
      }));
      const passingScore = fm.passingScore ?? 1;

      if (labels.length < 2) {
        params.diagnostics.push({
          code: "SCORER_INVALID_LABELS",
          severity: "error",
          message: `Scorer "${slug}" must declare at least 2 labels`,
          filePath: parsed.filePath,
        });
      } else {
        const labelValues = new Set<string>();
        let hasPass = false;
        let hasFail = false;
        for (const l of labels) {
          if (labelValues.has(l.value)) {
            params.diagnostics.push({
              code: "SCORER_DUPLICATE_LABEL",
              severity: "error",
              message: `Scorer "${slug}" has duplicate label value "${l.value}"`,
              filePath: parsed.filePath,
            });
          }
          labelValues.add(l.value);
          if (l.score >= passingScore) {
            hasPass = true;
          } else {
            hasFail = true;
          }
        }
        if (!hasPass || !hasFail) {
          params.diagnostics.push({
            code: "SCORER_INVALID_LABELS",
            severity: "error",
            message: `Scorer "${slug}" labels must include at least one label with score >= passingScore (${passingScore}) and one with score < passingScore`,
            filePath: parsed.filePath,
          });
        }
      }

      const model = fm.model ?? params.scorerDefaults?.model;
      params.checkRouterRef(model, parsed.filePath);

      const runnerRaw =
        fm.runner === undefined || fm.runner === null
          ? params.scorerDefaults?.runner ?? undefined
          : fm.runner;
      const runner = this.resolveRunnerRef(
        runnerRaw,
        params.compiledRunners,
        parsed.filePath,
        params.diagnostics,
      );

      const secrets =
        fm.secrets !== undefined
          ? fm.secrets
          : (params.scorerDefaults?.secrets ?? []);

      const mcpServers =
        fm.mcpServers !== undefined
          ? normalizeMcpServers(fm.mcpServers)
          : params.scorerDefaults?.mcpServers !== undefined
            ? normalizeMcpServers(params.scorerDefaults.mcpServers)
            : {};

      return {
        slug,
        name: fm.name,
        ...(fm.description ? { description: fm.description } : {}),
        target,
        output: fm.output ?? "classification",
        labels,
        passingScore,
        samplingRate: (fm.samplingRate ?? 100) / 100,
        ...(model !== undefined ? { model } : {}),
        ...(runner !== undefined ? { runner } : {}),
        secrets,
        mcpServers,
        rubric: body,
        ...(typeof fm.extends === "string" ? { extendsRef: fm.extends } : {}),
      };
    };

    for (const [slug, parsed] of params.localScorers.entries()) {
      out[slug] = compileOne(slug, parsed, undefined);
    }

    for (const bundle of params.resolver.imports.values()) {
      for (const itemName of bundle.selectedScorers) {
        const canonical = `@${bundle.alias}/${itemName}`;
        const ref = `${bundle.alias}/${itemName}`;
        if (out[canonical] !== undefined || extendedSharedRefs.has(ref)) {
          continue;
        }
        const resolved = params.resolver.resolveScorer(
          ref,
          `imports/${bundle.alias}.yaml`,
          params.diagnostics,
        );
        if (resolved) {
          out[canonical] = compileOne(
            canonical,
            resolved.resource,
            resolved.sourceDir,
          );
        }
      }
    }

    return out;
  }

  private compileAllBenchmarks(params: {
    readonly localSuites: readonly ParsedBenchmarkSuiteResource[];
    readonly compiledWorkersMap: ReadonlyMap<string, CompiledWorker>;
    readonly compiledRunners: ReadonlyMap<string, CompiledRunner>;
    readonly hasBlueprint: boolean;
    readonly stageNames: ReadonlySet<string>;
    readonly checkRouterRef: (model: string | undefined, filePath: string) => void;
    readonly diagnostics: Diagnostic[];
  }): Readonly<Record<string, CompiledBenchmarkSuite>> {
    const out: Record<string, CompiledBenchmarkSuite> = {};
    const seenSuiteNames = new Map<string, string>();

    for (const suite of params.localSuites) {
      const prev = seenSuiteNames.get(suite.data.name);
      if (prev) {
        params.diagnostics.push({
          code: "BENCHMARK_DUPLICATE_SUITE_NAME",
          severity: "error",
          message: `Duplicate benchmark suite name "${suite.data.name}" (${prev} and ${suite.filePath})`,
          filePath: suite.filePath,
        });
      } else {
        seenSuiteNames.set(suite.data.name, suite.filePath);
      }

      let target: BenchmarkTarget = { kind: "task" };
      if (suite.data.worker !== undefined) {
        const nw =
          this.normalizeExistingWorkerName(
            suite.data.worker,
            params.compiledWorkersMap,
            suite.filePath,
            params.diagnostics,
          ) ?? suite.data.worker;
        target = { kind: "worker", worker: nw };
      } else if (suite.data.stage !== undefined) {
        if (!params.hasBlueprint) {
          params.diagnostics.push({
            code: "BENCHMARK_STAGE_REQUIRES_BLUEPRINT",
            severity: "error",
            message: `Benchmark suite "${suite.slug}" targets stage "${suite.data.stage}", but factory.yaml defines no blueprint`,
            filePath: suite.filePath,
          });
        } else if (!params.stageNames.has(suite.data.stage)) {
          params.diagnostics.push({
            code: "BENCHMARK_UNKNOWN_STAGE",
            severity: "error",
            message: `Benchmark suite "${suite.slug}" targets unknown blueprint stage "${suite.data.stage}"`,
            filePath: suite.filePath,
          });
        }
        target = { kind: "stage", stage: suite.data.stage };
      } else {
        target = { kind: "task" };
      }

      const csRunner = this.resolveRunnerRef(
        suite.data.correctnessScorer?.runner,
        params.compiledRunners,
        suite.filePath,
        params.diagnostics,
      );
      params.checkRouterRef(suite.data.correctnessScorer?.model, suite.filePath);

      const seenConfigNames = new Set<string>();
      const configurations = (suite.data.configurations ?? []).map((cfg) => {
        if (seenConfigNames.has(cfg.name)) {
          params.diagnostics.push({
            code: "BENCHMARK_DUPLICATE_CONFIG_NAME",
            severity: "error",
            message: `Duplicate configuration name "${cfg.name}" in suite "${suite.slug}"`,
            filePath: suite.filePath,
          });
        }
        seenConfigNames.add(cfg.name);

        const workers = (cfg.workers ?? []).map((wo) => {
          const nw =
            this.normalizeExistingWorkerName(
              wo.worker,
              params.compiledWorkersMap,
              suite.filePath,
              params.diagnostics,
            ) ?? wo.worker;
          params.checkRouterRef(wo.model, suite.filePath);
          return {
            worker: nw,
            ...(wo.model !== undefined ? { model: wo.model } : {}),
            ...(wo.harness !== undefined
              ? {
                  harness: applyHarnessOverride(
                    undefined,
                    undefined,
                    undefined,
                    wo.harness,
                    suite.filePath,
                    params.diagnostics,
                  ).harness,
                }
              : {}),
          };
        });

        return {
          name: cfg.name,
          workers,
        };
      });

      const tasks: CompiledBenchmarkTask[] = suite.tasks.map((t) => {
        const refs: StartingRepoRef[] = [];
        for (const rawRef of t.data.startingRepoRefs ?? []) {
          const parsedRef = parseStartingRepoRef(
            rawRef,
            t.filePath,
            params.diagnostics,
          );
          if (parsedRef) {
            refs.push(parsedRef);
          }
        }
        return {
          slug: t.slug,
          title: t.data.title,
          prompt: t.data.prompt,
          successCriteria: t.data.successCriteria,
          tags: t.data.tags ?? [],
          startingRepoRefs: refs,
        };
      });

      out[suite.slug] = {
        slug: suite.slug,
        name: suite.data.name,
        ...(suite.data.description ? { description: suite.data.description } : {}),
        target,
        ...(suite.data.correctnessScorer !== undefined
          ? {
              correctnessScorer: {
                ...(csRunner !== undefined ? { runner: csRunner } : {}),
                ...(suite.data.correctnessScorer.model !== undefined
                  ? { model: suite.data.correctnessScorer.model }
                  : {}),
              },
            }
          : {}),
        configurations,
        tasks,
      };
    }

    return out;
  }
}

function blueprintUsesWarpCore(
  bp: RawBlueprint | undefined,
  resolver: ComponentResolver,
  visited: Set<string>,
): boolean {
  if (!bp) {
    return false;
  }
  const refUsesWarp = (ref: RawSharedRef | undefined): boolean => {
    if (typeof ref === "string") {
      return ref.startsWith("warp/");
    }
    return false;
  };

  if (refUsesWarp(bp.extends)) {
    return true;
  }
  if (typeof bp.worker === "string" && bp.worker.startsWith("warp/")) {
    return true;
  }
  if (bp.staffing) {
    for (const w of Object.values(bp.staffing)) {
      if (w.startsWith("warp/")) {
        return true;
      }
    }
  }
  if (bp.workers) {
    for (const [k, v] of Object.entries(bp.workers)) {
      if (k.startsWith("warp/") || v.startsWith("warp/")) {
        return true;
      }
    }
  }

  if (bp.extends !== undefined) {
    const key = refToStringKey(bp.extends);
    if (!visited.has(key)) {
      visited.add(key);
      const resolved = resolver.resolveBlueprint(bp.extends, "factory.yaml", []);
      if (resolved && blueprintUsesWarpCore(resolved.resource.blueprint, resolver, visited)) {
        return true;
      }
    }
  }

  if (bp.stages) {
    for (const st of Object.values(bp.stages)) {
      if (refUsesWarp(st.extends)) {
        return true;
      }
      if (typeof st.worker === "string" && st.worker.startsWith("warp/")) {
        return true;
      }
      if (st.staffing) {
        for (const w of Object.values(st.staffing)) {
          if (w.startsWith("warp/")) {
            return true;
          }
        }
      }
      if (st.workers) {
        for (const [k, v] of Object.entries(st.workers)) {
          if (k.startsWith("warp/") || v.startsWith("warp/")) {
            return true;
          }
        }
      }
      if (st.extends !== undefined) {
        const key = refToStringKey(st.extends);
        if (!visited.has(key)) {
          visited.add(key);
          const resolved = resolver.resolveBlueprint(st.extends, "factory.yaml", []);
          if (
            resolved &&
            blueprintUsesWarpCore(resolved.resource.blueprint, resolver, visited)
          ) {
            return true;
          }
        }
      }
      if (
        st.stages &&
        blueprintUsesWarpCore({ worker: st.worker, stages: st.stages }, resolver, visited)
      ) {
        return true;
      }
    }
  }

  return false;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function compileCloudProviders(
  raw: Record<string, unknown> | undefined,
): CompiledCloudProviders | undefined {
  if (!raw) {
    return undefined;
  }
  let gcp: CompiledGcpProvider | undefined;
  const rawGcp = raw["gcp"];
  if (isPlainObject(rawGcp)) {
    const projectNumber = rawGcp["projectNumber"];
    const poolId = rawGcp["workloadIdentityFederationPoolId"];
    const providerId = rawGcp["workloadIdentityFederationProviderId"];
    const serviceAccountEmail = rawGcp["serviceAccountEmail"];
    if (
      typeof projectNumber === "string" &&
      typeof poolId === "string" &&
      typeof providerId === "string"
    ) {
      gcp = {
        projectNumber,
        ...(typeof serviceAccountEmail === "string"
          ? { serviceAccountEmail }
          : {}),
        workloadIdentityFederationPoolId: poolId,
        workloadIdentityFederationProviderId: providerId,
      };
    }
  }

  let aws: CompiledAwsProvider | undefined;
  const rawAws = raw["aws"];
  if (isPlainObject(rawAws)) {
    const roleArn = rawAws["roleArn"];
    if (typeof roleArn === "string") {
      aws = { roleArn };
    }
  }

  if (gcp === undefined && aws === undefined) {
    return undefined;
  }
  return {
    ...(gcp !== undefined ? { gcp } : {}),
    ...(aws !== undefined ? { aws } : {}),
  };
}

function compileIntegrations(
  raw: readonly Record<string, unknown>[] | undefined,
): readonly CompiledIntegration[] | undefined {
  if (!raw) {
    return undefined;
  }
  return raw.map((entry) => {
    const rawType = entry["type"];
    const type = typeof rawType === "string" ? rawType : "";
    const rawName = entry["x-turbo-name"];
    const name =
      typeof rawName === "string" && rawName.trim().length > 0
        ? rawName.trim()
        : type;

    const config: Record<string, unknown> = {};
    const rawConfig = entry["x-turbo-config"];
    if (isPlainObject(rawConfig)) {
      for (const [k, v] of Object.entries(rawConfig)) {
        config[k] = v;
      }
    }
    for (const [k, v] of Object.entries(entry)) {
      if (
        k.startsWith("x-") &&
        k !== "x-turbo-name" &&
        k !== "x-turbo-config"
      ) {
        config[k] = v;
      }
    }

    return {
      name,
      type,
      ...(Object.keys(config).length > 0 ? { config } : {}),
    };
  });
}

function applySettingsKeys(
  base: Record<string, unknown>,
  incoming: RawSettingsDoc,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  const normalizedIncoming: Record<string, unknown> = { ...incoming };
  delete normalizedIncoming["extends"];
  if (normalizedIncoming["agentDefaults"] !== undefined) {
    normalizedIncoming["workerDefaults"] = normalizedIncoming["agentDefaults"];
    delete normalizedIncoming["agentDefaults"];
  }
  for (const [k, v] of Object.entries(normalizedIncoming)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function mergeRunnerDocs(
  parent: RawRunnerDoc,
  child: RawRunnerDoc,
): RawRunnerDoc {
  return {
    ...parent,
    ...child,
    ...(child.platform !== undefined || parent.platform !== undefined
      ? {
          platform: {
            ...(parent.platform ?? {}),
            ...(child.platform ?? {}),
          },
        }
      : {}),
    ...(child.capabilities !== undefined || parent.capabilities !== undefined
      ? {
          capabilities: {
            ...(parent.capabilities ?? {}),
            ...(child.capabilities ?? {}),
          },
        }
      : {}),
  };
}

function mergeAutomationFrontmatter(
  parent: RawAutomationFrontmatter,
  child: RawAutomationFrontmatter,
): RawAutomationFrontmatter {
  const hasChildStage = child.stage !== undefined;
  const hasChildWorker = child.worker !== undefined;
  const cleanedParent: Record<string, unknown> = { ...parent };
  if (hasChildStage) {
    delete cleanedParent["worker"];
  }
  if (hasChildWorker) {
    delete cleanedParent["stage"];
  }
  if (child.model !== undefined && child.model !== null) {
    delete cleanedParent["harness"];
  }
  if (child.harness !== undefined) {
    delete cleanedParent["model"];
  }
  return {
    ...(cleanedParent as RawAutomationFrontmatter),
    ...child,
  };
}

function mergeScorerFrontmatter(
  parent: RawScorerFrontmatter,
  child: RawScorerFrontmatter,
): RawScorerFrontmatter {
  const cleanedParent: Record<string, unknown> = { ...parent };
  if (
    child.workers !== undefined ||
    child.stages !== undefined ||
    child.scopeMode !== undefined
  ) {
    delete cleanedParent["workers"];
    delete cleanedParent["stages"];
    delete cleanedParent["scopeMode"];
  }
  return {
    ...(cleanedParent as unknown as RawScorerFrontmatter),
    ...child,
  };
}

/**
 * Creates a default `CompilerService` instance backed by `FactoryCompiler`.
 */
export function createCompilerService(): CompilerService {
  return new FactoryCompiler();
}
