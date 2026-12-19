import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  SCHEMA_IDS,
  resolveSchemasDir,
  type CompileOptions,
  type Diagnostic,
  type RepoForgeKind,
} from "../contracts/index.js";
import {
  parseFrontmatterMarkdown,
  parseYamlMapping,
  readSafeRelativeFile,
  scanTreeRejectingSymlinks,
  toPosixPath,
} from "./parser.js";
import type { SchemaValidator } from "./schemas.js";
import type {
  ParsedAutomationResource,
  ParsedBlueprintResource,
  ParsedRunnerResource,
  ParsedScorerResource,
  ParsedSettingsResource,
  ParsedWorkerResource,
  RawAutomationFrontmatter,
  RawBlueprint,
  RawBundleDef,
  RawComponentExportsDoc,
  RawCrossSourceRef,
  RawImportDoc,
  RawImportSelector,
  RawImportSource,
  RawRunnerDoc,
  RawScorerFrontmatter,
  RawSettingsDoc,
  RawSharedRef,
  RawWorkerFrontmatter,
  SkillEntry,
} from "./types.js";

export interface ImportedSourceBundle {
  readonly alias: string;
  readonly rootDir: string;
  readonly sourceDir: string;
  readonly selectedWorkers: ReadonlySet<string>;
  readonly selectedRunners: ReadonlySet<string>;
  readonly selectedAutomations: ReadonlySet<string>;
  readonly selectedScorers: ReadonlySet<string>;
  readonly selectedRouters: ReadonlySet<string>;
  readonly selectedSettings: ReadonlySet<string>;
  readonly selectedBlueprints: ReadonlySet<string>;
  readonly selectedSkills: readonly SkillEntry[];
}

export interface ComponentResolver {
  readonly warpCoreRoot?: string;
  readonly warpCoreSkills: readonly SkillEntry[];
  readonly imports: ReadonlyMap<string, ImportedSourceBundle>;
  readonly importedSkills: readonly SkillEntry[];
  resolveBlueprint(
    ref: RawSharedRef,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
  ): {
    readonly resource: ParsedBlueprintResource;
    readonly sourceResolver: (subRef: RawSharedRef, diagPath: string, diags: Diagnostic[]) => string | undefined;
    readonly selectedVersion?: string;
    readonly sourceDir: string;
  } | undefined;
  resolveWorker(
    ref: RawSharedRef,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
    currentSourceDir?: string,
  ): {
    readonly resource: ParsedWorkerResource;
    readonly sourceDir: string;
  } | undefined;
  resolveSettings(
    ref: RawSharedRef,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
    currentSourceDir?: string,
  ): {
    readonly resource: ParsedSettingsResource;
    readonly sourceDir: string;
  } | undefined;
  resolveRunner(
    ref: RawSharedRef,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
    currentSourceDir?: string,
  ): {
    readonly resource: ParsedRunnerResource;
    readonly sourceDir: string;
  } | undefined;
  resolveAutomation(
    ref: RawSharedRef,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
    currentSourceDir?: string,
  ): {
    readonly resource: ParsedAutomationResource;
    readonly sourceDir: string;
  } | undefined;
  resolveScorer(
    ref: RawSharedRef,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
    currentSourceDir?: string,
  ): {
    readonly resource: ParsedScorerResource;
    readonly sourceDir: string;
  } | undefined;
  hasRouter(aliasAndName: string): boolean;
  isSelectedImported(
    kind: "workers" | "runners" | "automations" | "scorers" | "routers",
    alias: string,
    name: string,
  ): boolean;
  recordWarpWorkerRef(ref: string, diagnosticFilePath: string, diagnostics: Diagnostic[]): void;
  validateWarpVersionConsistency(diagnostics: Diagnostic[]): void;
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

function parseSemver(raw: string): ParsedSemver | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(raw.trim());
  if (!m) {
    return undefined;
  }
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
  };
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) {
    return a.major - b.major;
  }
  if (a.minor !== b.minor) {
    return a.minor - b.minor;
  }
  return a.patch - b.patch;
}

export function satisfiesSemver(version: string, selector: string): boolean {
  const v = parseSemver(version);
  if (!v) {
    return false;
  }
  const sel = selector.trim();
  if (sel === "latest" || sel === "*") {
    return true;
  }
  const exact = parseSemver(sel);
  if (exact) {
    return compareSemver(v, exact) === 0;
  }
  if (sel.startsWith("^")) {
    const body = sel.slice(1).trim();
    const parts = body.split(".").map((p) => Number(p));
    if (parts.some((n) => Number.isNaN(n) || n < 0)) {
      return false;
    }
    const maj = parts[0] ?? 0;
    const min = parts[1];
    const pat = parts[2];
    if (min === undefined) {
      return v.major === maj;
    }
    if (pat === undefined) {
      if (maj === 0) {
        return v.major === 0 && v.minor === min;
      }
      return v.major === maj && v.minor >= min;
    }
    const minBound: ParsedSemver = { major: maj, minor: min, patch: pat };
    if (compareSemver(v, minBound) < 0) {
      return false;
    }
    if (maj > 0) {
      return v.major === maj;
    }
    if (min > 0) {
      return v.major === 0 && v.minor === min;
    }
    return v.major === 0 && v.minor === 0 && v.patch === pat;
  }
  if (sel.startsWith("~")) {
    const body = sel.slice(1).trim();
    const parts = body.split(".").map((p) => Number(p));
    if (parts.some((n) => Number.isNaN(n) || n < 0)) {
      return false;
    }
    const maj = parts[0] ?? 0;
    const min = parts[1];
    const pat = parts[2];
    if (min === undefined) {
      return v.major === maj;
    }
    if (pat === undefined) {
      return v.major === maj && v.minor === min;
    }
    return v.major === maj && v.minor === min && v.patch >= pat;
  }
  return false;
}

interface ParsedSourceDescriptor {
  readonly host?: string;
  readonly codeForge?: string;
  readonly owner: string;
  readonly repo: string;
  readonly ref?: string | null;
  readonly rawString?: string;
}

function parseImportSource(
  source: RawImportSource,
): ParsedSourceDescriptor | undefined {
  if (typeof source !== "string") {
    return {
      ...(source.codeForge ? { codeForge: source.codeForge } : {}),
      owner: source.owner,
      repo: source.repo,
      ...(source.ref !== undefined ? { ref: source.ref } : {}),
    };
  }
  const trimmed = source.trim();
  const atIdx = trimmed.lastIndexOf("@");
  let mainPart = trimmed;
  let ref: string | undefined;
  if (atIdx !== -1) {
    mainPart = trimmed.slice(0, atIdx);
    ref = trimmed.slice(atIdx + 1).trim();
  }
  const colonIdx = mainPart.indexOf(":");
  let host: string | undefined;
  let repoPath = mainPart;
  if (colonIdx !== -1) {
    host = mainPart.slice(0, colonIdx).trim();
    repoPath = mainPart.slice(colonIdx + 1).trim();
  }
  const slashIdx = repoPath.lastIndexOf("/");
  if (slashIdx <= 0 || slashIdx === repoPath.length - 1) {
    return undefined;
  }
  const owner = repoPath.slice(0, slashIdx);
  const repo = repoPath.slice(slashIdx + 1);
  return {
    ...(host ? { host, codeForge: inferForgeFromHost(host) } : {}),
    owner,
    repo,
    ...(ref !== undefined ? { ref } : {}),
    rawString: trimmed,
  };
}

function inferForgeFromHost(host: string): string {
  const lower = host.toLowerCase();
  if (lower === "github.com" || lower === "github") {
    return "github";
  }
  if (lower === "gitlab.com" || lower === "gitlab") {
    return "gitlab";
  }
  if (lower === "bitbucket.org" || lower === "bitbucket") {
    return "bitbucket";
  }
  if (lower === "dev.azure.com" || lower === "azure-devops") {
    return "azure-devops";
  }
  return lower;
}

function forgeToHost(forge: string | undefined): string {
  switch (forge) {
    case "gitlab":
      return "gitlab.com";
    case "bitbucket":
      return "bitbucket.org";
    case "azure-devops":
      return "dev.azure.com";
    case "github":
    default:
      return "github.com";
  }
}

function isBareGitRepo(dirPath: string): boolean {
  return (
    existsSync(join(dirPath, "HEAD")) &&
    existsSync(join(dirPath, "objects")) &&
    existsSync(join(dirPath, "refs")) &&
    !existsSync(join(dirPath, "warp-factory-component-exports.yaml"))
  );
}

function resolveSourceDirectory(params: {
  readonly factoryRoot: string;
  readonly alias?: string;
  readonly source: RawImportSource;
  readonly subpath?: string;
  readonly factoryCodeForges: readonly RepoForgeKind[];
  readonly options?: CompileOptions;
  readonly diagnosticFilePath: string;
  readonly diagnostics: Diagnostic[];
}): { readonly repoRoot: string; readonly sourceDir: string } | undefined {
  const parsed = parseImportSource(params.source);
  if (!parsed) {
    params.diagnostics.push({
      code: "IMPORT_INVALID_SOURCE",
      severity: "error",
      message: "Invalid shared-source specification",
      filePath: params.diagnosticFilePath,
    });
    return undefined;
  }

  if (
    params.factoryCodeForges.length > 1 &&
    !parsed.codeForge &&
    !parsed.host
  ) {
    params.diagnostics.push({
      code: "IMPORT_AMBIGUOUS_FORGE",
      severity: "error",
      message: `Import "${params.alias ?? `${parsed.owner}/${parsed.repo}`}" must declare codeForge or host when factory.yaml declares multiple codeForges`,
      filePath: params.diagnosticFilePath,
    });
    return undefined;
  }

  const sharedRoots = params.options?.sharedSourceRoots ?? {};
  const candidateKeys = [
    ...(params.alias ? [params.alias] : []),
    ...(parsed.rawString ? [parsed.rawString] : []),
    ...(parsed.host ? [`${parsed.host}:${parsed.owner}/${parsed.repo}`] : []),
    ...(parsed.codeForge ? [`${parsed.codeForge}:${parsed.owner}/${parsed.repo}`] : []),
    `${parsed.owner}/${parsed.repo}`,
  ];

  let mappedRoot: string | undefined;
  for (const key of candidateKeys) {
    const found = sharedRoots[key];
    if (found !== undefined) {
      mappedRoot = found;
      break;
    }
  }

  let repoDir: string | undefined;

  if (mappedRoot !== undefined) {
    if (existsSync(mappedRoot) && !isBareGitRepo(mappedRoot)) {
      repoDir = resolve(mappedRoot);
    } else if (params.options?.resolveImports !== false) {
      repoDir = syncGitImportCache({
        factoryRoot: params.factoryRoot,
        cloneUrl: mappedRoot,
        cacheId: params.alias ?? `${parsed.owner}/${parsed.repo}`,
        ref: parsed.ref ?? undefined,
        diagnosticFilePath: params.diagnosticFilePath,
        diagnostics: params.diagnostics,
      });
    } else {
      params.diagnostics.push({
        code: "IMPORT_RESOLUTION_DISABLED",
        severity: "error",
        message: `Import "${params.alias ?? parsed.owner + "/" + parsed.repo}" requires Git resolution, which is disabled`,
        filePath: params.diagnosticFilePath,
      });
      return undefined;
    }
  } else if (parsed.codeForge === "local" || parsed.host === "local") {
    const localCandidate = resolve(params.factoryRoot, parsed.owner, parsed.repo);
    if (existsSync(localCandidate)) {
      repoDir = localCandidate;
    } else {
      params.diagnostics.push({
        code: "IMPORT_SOURCE_NOT_FOUND",
        severity: "error",
        message: `Local shared source "${parsed.owner}/${parsed.repo}" could not be found`,
        filePath: params.diagnosticFilePath,
      });
      return undefined;
    }
  } else {
    const host = parsed.host ?? forgeToHost(parsed.codeForge ?? params.factoryCodeForges[0]);
    const cloneUrl = ["https:", "", host, parsed.owner, `${parsed.repo}.git`].join(
      "/",
    );
    const cacheDir = getImportCacheDir(
      params.factoryRoot,
      params.alias ?? `${host}/${parsed.owner}/${parsed.repo}`,
    );
    if (params.options?.resolveImports === false) {
      if (existsSync(cacheDir)) {
        repoDir = cacheDir;
      } else {
        params.diagnostics.push({
          code: "IMPORT_RESOLUTION_DISABLED",
          severity: "error",
          message: `Cannot resolve external import "${cloneUrl}" when resolveImports is false`,
          filePath: params.diagnosticFilePath,
        });
        return undefined;
      }
    } else {
      repoDir = syncGitImportCache({
        factoryRoot: params.factoryRoot,
        cloneUrl,
        cacheId: params.alias ?? `${host}/${parsed.owner}/${parsed.repo}`,
        ref: parsed.ref ?? undefined,
        diagnosticFilePath: params.diagnosticFilePath,
        diagnostics: params.diagnostics,
      });
    }
  }

  if (!repoDir) {
    return undefined;
  }

  let sourceDir = repoDir;
  if (params.subpath) {
    if (
      params.subpath.startsWith("/") ||
      params.subpath.includes("\\") ||
      params.subpath.includes(":") ||
      params.subpath.split("/").some((s) => s === "..")
    ) {
      params.diagnostics.push({
        code: "IMPORT_INVALID_PATH",
        severity: "error",
        message: `Invalid shared-source path "${params.subpath}"`,
        filePath: params.diagnosticFilePath,
      });
      return undefined;
    }
    sourceDir = resolve(repoDir, params.subpath);
    if (!existsSync(sourceDir)) {
      params.diagnostics.push({
        code: "IMPORT_PATH_NOT_FOUND",
        severity: "error",
        message: `Shared-source subpath "${params.subpath}" does not exist in "${repoDir}"`,
        filePath: params.diagnosticFilePath,
      });
      return undefined;
    }
  }

  const symlinkScan = scanTreeRejectingSymlinks(sourceDir);
  if (symlinkScan.diagnostics.length > 0) {
    params.diagnostics.push(...symlinkScan.diagnostics);
    return undefined;
  }

  return { repoRoot: repoDir, sourceDir };
}

function getImportCacheDir(factoryRoot: string, cacheId: string): string {
  const safeName = cacheId.replace(/[^A-Za-z0-9._-]/g, "_");
  const digest = createHash("sha256").update(cacheId).digest("hex").slice(0, 8);
  return join(factoryRoot, ".factory-state", "imports", `${safeName}-${digest}`);
}

function syncGitImportCache(params: {
  readonly factoryRoot: string;
  readonly cloneUrl: string;
  readonly cacheId: string;
  readonly ref?: string;
  readonly diagnosticFilePath: string;
  readonly diagnostics: Diagnostic[];
}): string | undefined {
  const cacheDir = getImportCacheDir(params.factoryRoot, params.cacheId);
  try {
    mkdirSync(join(params.factoryRoot, ".factory-state", "imports"), {
      recursive: true,
    });
    if (!existsSync(join(cacheDir, ".git"))) {
      execFileSync(
        "git",
        ["clone", "--quiet", params.cloneUrl, cacheDir],
        { encoding: "utf8", timeout: 30000, stdio: "pipe" },
      );
    } else {
      execFileSync(
        "git",
        ["-C", cacheDir, "fetch", "--quiet", "--tags", "--prune", "origin"],
        { encoding: "utf8", timeout: 30000, stdio: "pipe" },
      );
    }

    if (params.ref && params.ref.trim().length > 0) {
      const targetRef = params.ref.trim();
      const targetSha = resolveGitRef(cacheDir, targetRef);
      if (!targetSha) {
        params.diagnostics.push({
          code: "IMPORT_REF_NOT_FOUND",
          severity: "error",
          message: `Ref "${targetRef}" not found in shared source "${params.cloneUrl}"`,
          filePath: params.diagnosticFilePath,
        });
        return undefined;
      }
      execFileSync(
        "git",
        ["-C", cacheDir, "checkout", "--quiet", "--detach", targetSha],
        { encoding: "utf8", timeout: 30000, stdio: "pipe" },
      );
    } else {
      const defaultRef = resolveDefaultBranchSha(cacheDir);
      if (defaultRef) {
        execFileSync(
          "git",
          ["-C", cacheDir, "checkout", "--quiet", "--detach", defaultRef],
          { encoding: "utf8", timeout: 30000, stdio: "pipe" },
        );
      }
    }
    return cacheDir;
  } catch (err) {
    params.diagnostics.push({
      code: "IMPORT_FETCH_FAILED",
      severity: "error",
      message: `Failed to fetch shared source "${params.cloneUrl}": ${err instanceof Error ? err.message : String(err)}`,
      filePath: params.diagnosticFilePath,
    });
    return undefined;
  }
}

function resolveGitRef(repoDir: string, ref: string): string | undefined {
  if (/^[0-9a-f]{40}$/.test(ref)) {
    try {
      const verified = execFileSync(
        "git",
        ["-C", repoDir, "rev-parse", "--verify", `${ref}^{commit}`],
        { encoding: "utf8", stdio: "pipe" },
      ).trim();
      return verified;
    } catch {
      return undefined;
    }
  }
  const candidates = [
    `refs/remotes/origin/${ref}`,
    `refs/tags/${ref}`,
    `refs/heads/${ref}`,
  ];
  for (const fullRef of candidates) {
    try {
      const sha = execFileSync(
        "git",
        ["-C", repoDir, "rev-parse", "--verify", `${fullRef}^{commit}`],
        { encoding: "utf8", stdio: "pipe" },
      ).trim();
      if (sha.length === 40) {
        return sha;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function resolveDefaultBranchSha(repoDir: string): string | undefined {
  for (const candidate of [
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
    "refs/remotes/origin/master",
    "HEAD",
  ]) {
    try {
      const sha = execFileSync(
        "git",
        ["-C", repoDir, "rev-parse", "--verify", `${candidate}^{commit}`],
        { encoding: "utf8", stdio: "pipe" },
      ).trim();
      if (sha.length === 40) {
        return sha;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function findWarpCoreRoot(
  factoryRoot: string,
  options?: CompileOptions,
): string | undefined {
  const fromOptions = options?.sharedSourceRoots?.["warp/core"];
  if (fromOptions !== undefined && existsSync(fromOptions)) {
    return resolve(fromOptions);
  }
  const localComponents = join(factoryRoot, "components", "core");
  if (existsSync(localComponents)) {
    return resolve(localComponents);
  }
  const repoRoot = resolve(resolveSchemasDir(), "..", "..");
  const repoComponents = join(repoRoot, "components", "core");
  if (existsSync(repoComponents)) {
    return resolve(repoComponents);
  }
  return undefined;
}

function collectSkillsFromDir(
  skillsRoot: string,
  prefixRel: string,
): readonly SkillEntry[] {
  if (!existsSync(skillsRoot)) {
    return [];
  }
  const scan = scanTreeRejectingSymlinks(skillsRoot);
  if (scan.diagnostics.length > 0) {
    return [];
  }
  const skills: SkillEntry[] = [];
  for (const rel of scan.files) {
    if (rel === "SKILL.md" || rel.endsWith("/SKILL.md")) {
      const abs = join(skillsRoot, rel);
      const raw = readFileSync(abs, "utf8");
      const relDir =
        rel === "SKILL.md" ? "" : rel.slice(0, -"/SKILL.md".length);
      let skillName = relDir || "default";
      if (raw.startsWith("---\n") || raw.startsWith("---\r\n")) {
        const fm = parseFrontmatterMarkdown(raw, abs);
        const frontName = fm.frontmatter?.["name"];
        if (typeof frontName === "string" && frontName.trim().length > 0) {
          skillName = frontName.trim();
        }
      }
      skills.push({
        name: skillName,
        filePath: toPosixPath(resolve(abs)),
        relativePath: prefixRel ? `${prefixRel}/${rel}` : rel,
      });
    }
  }
  return skills;
}

function globToRegex(pattern: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i] ?? "";
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 2;
        if (pattern[i] === "/") {
          i += 1;
        }
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  out += "$";
  return new RegExp(out);
}

function matchSkillSelector(skill: SkillEntry, selector: string): boolean {
  if (skill.name === selector) {
    return true;
  }
  const dirRel = skill.relativePath.endsWith("/SKILL.md")
    ? skill.relativePath.slice(0, -"/SKILL.md".length)
    : skill.relativePath;
  if (dirRel === selector || skill.relativePath === selector) {
    return true;
  }
  if (/[*?[\]]/.test(selector)) {
    const rx = globToRegex(selector);
    return rx.test(skill.name) || rx.test(dirRel) || rx.test(skill.relativePath);
  }
  return false;
}

function selectKindNames(params: {
  readonly kind: keyof RawBundleDef;
  readonly importDoc: RawImportDoc;
  readonly exportsDoc?: RawComponentExportsDoc;
  readonly diagnosticFilePath: string;
  readonly diagnostics: Diagnostic[];
}): ReadonlySet<string> {
  const included = new Set<string>();
  const excluded = new Set<string>();

  if (params.importDoc.bundles) {
    for (const bundleName of params.importDoc.bundles) {
      const bundle = params.exportsDoc?.bundles?.[bundleName];
      const list = bundle?.[params.kind];
      if (list) {
        for (const item of list) {
          included.add(item);
        }
      }
    }
  }

  const selector = params.importDoc[params.kind] as RawImportSelector | undefined;
  if (selector) {
    for (const item of selector.include) {
      included.add(item);
    }
    if (selector.exclude) {
      for (const item of selector.exclude) {
        excluded.add(item);
      }
    }
  }

  for (const ex of excluded) {
    included.delete(ex);
  }
  return included;
}

function componentExistsInSource(
  sourceDir: string,
  kind: "blueprints" | "workers" | "settings" | "runners" | "automations" | "scorers" | "routers",
  name: string,
): boolean {
  switch (kind) {
    case "blueprints":
      return existsSync(join(sourceDir, "blueprints", name, "blueprint.yaml"));
    case "workers":
      return (
        existsSync(join(sourceDir, "workers", name, "worker.md")) ||
        existsSync(join(sourceDir, "workers", name, "agent.md"))
      );
    case "settings":
      return existsSync(join(sourceDir, "settings", `${name}.yaml`));
    case "runners":
      return existsSync(join(sourceDir, "runners", `${name}.yaml`));
    case "automations":
      return existsSync(join(sourceDir, "automations", name, "automation.md"));
    case "scorers":
      return existsSync(join(sourceDir, "scorers", name, "scorer.md"));
    case "routers":
      return existsSync(join(sourceDir, "routers", `${name}.yaml`));
  }
}

export function createComponentResolver(params: {
  readonly factoryRoot: string;
  readonly factoryFiles: readonly string[];
  readonly factoryCodeForges: readonly RepoForgeKind[];
  readonly schemaValidator: SchemaValidator;
  readonly options?: CompileOptions;
  readonly diagnostics: Diagnostic[];
}): ComponentResolver {
  const warpCoreRoot = findWarpCoreRoot(params.factoryRoot, params.options);
  const warpCoreSkills: SkillEntry[] = [];
  if (warpCoreRoot) {
    const warpExportsPath = join(warpCoreRoot, "warp-factory-component-exports.yaml");
    if (existsSync(warpExportsPath)) {
      const exportsRead = readSafeRelativeFile(
        warpCoreRoot,
        "warp-factory-component-exports.yaml",
        warpExportsPath,
      );
      if (!exportsRead.ok || exportsRead.content === undefined) {
        params.diagnostics.push(...exportsRead.diagnostics);
      } else {
        const exportsYaml = parseYamlMapping(exportsRead.content, warpExportsPath);
        if (!exportsYaml.ok || !exportsYaml.value) {
          params.diagnostics.push(...exportsYaml.diagnostics);
        } else {
          const expDiags = params.schemaValidator.validate(
            "component-exports",
            exportsYaml.value,
            {
              filePath: warpExportsPath,
              resourceKind: "component-exports",
              resourceId: "warp/core",
            },
          );
          if (expDiags.length > 0) {
            params.diagnostics.push(...expDiags);
          } else {
            const exportsDoc = exportsYaml.value as unknown as RawComponentExportsDoc;
            const coreSkillSelectors = exportsDoc.bundles?.["core"]?.skills ?? [];
            if (coreSkillSelectors.length > 0) {
              const allWarpSkills = collectSkillsFromDir(
                join(warpCoreRoot, "skills"),
                "",
              );
              for (const skill of allWarpSkills) {
                if (coreSkillSelectors.some((pat) => matchSkillSelector(skill, pat))) {
                  warpCoreSkills.push(skill);
                }
              }
            }
          }
        }
      }
    }
  }

  const imports = new Map<string, ImportedSourceBundle>();
  const importedSkills: SkillEntry[] = [];
  const warpWorkerConstraints = new Map<
    string,
    { readonly selector: string; readonly filePath: string }[]
  >();

  const seenAliases = new Map<string, string>();
  for (const relFile of params.factoryFiles) {
    if (!relFile.startsWith("imports/")) {
      continue;
    }
    const rest = relFile.slice("imports/".length);
    if (rest.includes("/") || (!rest.endsWith(".yaml") && !rest.endsWith(".yml"))) {
      continue;
    }
    const alias = rest.endsWith(".yaml")
      ? rest.slice(0, -".yaml".length)
      : rest.slice(0, -".yml".length);

    if (
      alias.length === 0 ||
      /\s/.test(alias) ||
      alias === "warp" ||
      alias === "team"
    ) {
      params.diagnostics.push({
        code: "IMPORT_INVALID_ALIAS",
        severity: "error",
        message: `Import alias "${alias}" is invalid (must be space-free and not "warp" or "team")`,
        filePath: relFile,
        resourceKind: "import",
        resourceId: alias,
      });
      continue;
    }

    const previous = seenAliases.get(alias);
    if (previous) {
      params.diagnostics.push({
        code: "IMPORT_DUPLICATE_ALIAS",
        severity: "error",
        message: `Duplicate import alias "${alias}" (${previous} and ${relFile})`,
        filePath: relFile,
        resourceKind: "import",
        resourceId: alias,
      });
      continue;
    }
    seenAliases.set(alias, relFile);

    const readRes = readSafeRelativeFile(params.factoryRoot, relFile);
    if (!readRes.ok || readRes.content === undefined) {
      params.diagnostics.push(...readRes.diagnostics);
      continue;
    }

    const parsedYaml = parseYamlMapping(readRes.content, relFile);
    if (!parsedYaml.ok || !parsedYaml.value) {
      params.diagnostics.push(...parsedYaml.diagnostics);
      continue;
    }

    const schemaDiags = params.schemaValidator.validate(
      "import",
      parsedYaml.value,
      {
        filePath: relFile,
        resourceKind: "import",
        resourceId: alias,
      },
    );
    if (schemaDiags.length > 0) {
      params.diagnostics.push(...schemaDiags);
      continue;
    }

    const importDoc = parsedYaml.value as unknown as RawImportDoc;
    const resolvedDir = resolveSourceDirectory({
      factoryRoot: params.factoryRoot,
      alias,
      source: importDoc.source,
      subpath: importDoc.path,
      factoryCodeForges: params.factoryCodeForges,
      options: params.options,
      diagnosticFilePath: relFile,
      diagnostics: params.diagnostics,
    });
    if (!resolvedDir) {
      continue;
    }

    let exportsDoc: RawComponentExportsDoc | undefined;
    const exportsPath = join(resolvedDir.sourceDir, "warp-factory-component-exports.yaml");
    if (existsSync(exportsPath)) {
      const exportsRead = readSafeRelativeFile(
        resolvedDir.sourceDir,
        "warp-factory-component-exports.yaml",
        `${relFile} -> warp-factory-component-exports.yaml`,
      );
      if (!exportsRead.ok || exportsRead.content === undefined) {
        params.diagnostics.push(...exportsRead.diagnostics);
      } else {
        const exportsYaml = parseYamlMapping(
          exportsRead.content,
          exportsPath,
        );
        if (!exportsYaml.ok || !exportsYaml.value) {
          params.diagnostics.push(...exportsYaml.diagnostics);
        } else {
          const expDiags = params.schemaValidator.validate(
            "component-exports",
            exportsYaml.value,
            {
              filePath: exportsPath,
              resourceKind: "component-exports",
              resourceId: alias,
            },
          );
          if (expDiags.length > 0) {
            params.diagnostics.push(...expDiags);
          } else {
            exportsDoc = exportsYaml.value as unknown as RawComponentExportsDoc;
          }
        }
      }
    }

    if (importDoc.bundles) {
      if (!exportsDoc) {
        params.diagnostics.push({
          code: "IMPORT_MISSING_EXPORTS_MANIFEST",
          severity: "error",
          message: `Import "${alias}" selects bundles, but shared source has no warp-factory-component-exports.yaml`,
          filePath: relFile,
          resourceKind: "import",
          resourceId: alias,
        });
      } else {
        for (const bundleName of importDoc.bundles) {
          if (!exportsDoc.bundles?.[bundleName]) {
            params.diagnostics.push({
              code: "IMPORT_UNKNOWN_BUNDLE",
              severity: "error",
              message: `Import "${alias}" references unknown bundle "${bundleName}"`,
              filePath: relFile,
              resourceKind: "import",
              resourceId: alias,
            });
          }
        }
      }
    }

    const selectedBlueprints = selectKindNames({
      kind: "blueprints",
      importDoc,
      exportsDoc,
      diagnosticFilePath: relFile,
      diagnostics: params.diagnostics,
    });
    const selectedWorkers = selectKindNames({
      kind: "workers",
      importDoc,
      exportsDoc,
      diagnosticFilePath: relFile,
      diagnostics: params.diagnostics,
    });
    const selectedSettings = selectKindNames({
      kind: "settings",
      importDoc,
      exportsDoc,
      diagnosticFilePath: relFile,
      diagnostics: params.diagnostics,
    });
    const selectedRunners = selectKindNames({
      kind: "runners",
      importDoc,
      exportsDoc,
      diagnosticFilePath: relFile,
      diagnostics: params.diagnostics,
    });
    const selectedAutomations = selectKindNames({
      kind: "automations",
      importDoc,
      exportsDoc,
      diagnosticFilePath: relFile,
      diagnostics: params.diagnostics,
    });
    const selectedScorers = selectKindNames({
      kind: "scorers",
      importDoc,
      exportsDoc,
      diagnosticFilePath: relFile,
      diagnostics: params.diagnostics,
    });
    const selectedRouters = selectKindNames({
      kind: "routers",
      importDoc,
      exportsDoc,
      diagnosticFilePath: relFile,
      diagnostics: params.diagnostics,
    });

    const kindSets: readonly [
      "blueprints" | "workers" | "settings" | "runners" | "automations" | "scorers" | "routers",
      ReadonlySet<string>,
    ][] = [
      ["blueprints", selectedBlueprints],
      ["workers", selectedWorkers],
      ["settings", selectedSettings],
      ["runners", selectedRunners],
      ["automations", selectedAutomations],
      ["scorers", selectedScorers],
      ["routers", selectedRouters],
    ];

    for (const [kind, names] of kindSets) {
      for (const name of names) {
        if (!componentExistsInSource(resolvedDir.sourceDir, kind, name)) {
          params.diagnostics.push({
            code: "IMPORT_MISSING_COMPONENT",
            severity: "error",
            message: `Import "${alias}" selected ${kind} "${name}", which was not found in shared source`,
            filePath: relFile,
            resourceKind: "import",
            resourceId: alias,
          });
        }
      }
    }

    const allSourceSkills = collectSkillsFromDir(
      join(resolvedDir.sourceDir, "skills"),
      "",
    );
    const skillIncludes: string[] = [];
    const skillExcludes: string[] = [];
    if (importDoc.bundles) {
      for (const bName of importDoc.bundles) {
        const bSkills = exportsDoc?.bundles?.[bName]?.skills;
        if (bSkills) {
          skillIncludes.push(...bSkills);
        }
      }
    }
    if (importDoc.skills) {
      skillIncludes.push(...importDoc.skills.include);
      if (importDoc.skills.exclude) {
        skillExcludes.push(...importDoc.skills.exclude);
      }
    }
    const selectedSkills = allSourceSkills.filter((skill) => {
      const inc = skillIncludes.some((pat) => matchSkillSelector(skill, pat));
      const exc = skillExcludes.some((pat) => matchSkillSelector(skill, pat));
      return inc && !exc;
    });
    importedSkills.push(...selectedSkills);

    imports.set(alias, {
      alias,
      rootDir: resolvedDir.repoRoot,
      sourceDir: resolvedDir.sourceDir,
      selectedBlueprints,
      selectedWorkers,
      selectedSettings,
      selectedRunners,
      selectedAutomations,
      selectedScorers,
      selectedRouters,
      selectedSkills,
    });
  }

  const readBlueprintFromDir = (
    sourceDir: string,
    name: string,
    selector: string | undefined,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
  ): { readonly resource: ParsedBlueprintResource; readonly selectedVersion?: string } | undefined => {
    const candidates: { readonly dir: string; readonly yamlRel: string }[] = [];
    const bpRoot = join(sourceDir, "blueprints");
    if (existsSync(bpRoot)) {
      for (const entry of readdirSync(bpRoot)) {
        if (entry === name || entry.startsWith(`${name}@`)) {
          const candidateYaml = join(bpRoot, entry, "blueprint.yaml");
          if (existsSync(candidateYaml)) {
            candidates.push({
              dir: join(bpRoot, entry),
              yamlRel: `blueprints/${entry}/blueprint.yaml`,
            });
          }
        }
      }
    }
    if (candidates.length === 0 && existsSync(join(sourceDir, "blueprint.yaml"))) {
      candidates.push({
        dir: sourceDir,
        yamlRel: "blueprint.yaml",
      });
    }

    const matching: {
      readonly resource: ParsedBlueprintResource;
      readonly version: string;
    }[] = [];

    for (const candidate of candidates) {
      const readRes = readSafeRelativeFile(sourceDir, candidate.yamlRel, diagnosticFilePath);
      if (!readRes.ok || readRes.content === undefined) {
        diagnostics.push(...readRes.diagnostics);
        continue;
      }
      const yamlRes = parseYamlMapping(readRes.content, candidate.yamlRel);
      if (!yamlRes.ok || !yamlRes.value) {
        diagnostics.push(...yamlRes.diagnostics);
        continue;
      }
      const rawObj = yamlRes.value;
      const version =
        typeof rawObj["version"] === "string" ? rawObj["version"] : "1.0.0";
      const rawBlueprint =
        rawObj["blueprint"] !== undefined &&
        typeof rawObj["blueprint"] === "object" &&
        rawObj["blueprint"] !== null &&
        !Array.isArray(rawObj["blueprint"])
          ? (rawObj["blueprint"] as RawBlueprint)
          : (rawObj as unknown as RawBlueprint);

      const bpDiags = params.schemaValidator.validateSubSchema(
        `${SCHEMA_IDS.factory}#/$defs/blueprint`,
        rawBlueprint,
        {
          filePath: candidate.yamlRel,
          resourceKind: "blueprint",
          resourceId: name,
        },
      );
      if (bpDiags.length > 0) {
        diagnostics.push(...bpDiags);
        continue;
      }

      if (selector !== undefined && !satisfiesSemver(version, selector)) {
        continue;
      }
      matching.push({
        version,
        resource: {
          name,
          baseDir: candidate.dir,
          filePath: candidate.yamlRel,
          version,
          blueprint: rawBlueprint,
        },
      });
    }

    if (matching.length === 0) {
      return undefined;
    }
    matching.sort((a, b) => {
      const va = parseSemver(a.version) ?? { major: 0, minor: 0, patch: 0 };
      const vb = parseSemver(b.version) ?? { major: 0, minor: 0, patch: 0 };
      return compareSemver(vb, va);
    });
    const best = matching[0];
    if (!best) {
      return undefined;
    }
    return { resource: best.resource, selectedVersion: best.version };
  };

  const readWorkerFromDir = (
    sourceDir: string,
    rosterAndName: readonly string[],
    selector: string | undefined,
    isWarpHosted: boolean,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
  ): ParsedWorkerResource | undefined => {
    const baseSub = join(sourceDir, "workers", ...rosterAndName.slice(0, -1));
    const leafName = rosterAndName[rosterAndName.length - 1] ?? "";
    const candidates: { readonly dir: string; readonly fileRel: string }[] = [];

    if (existsSync(baseSub)) {
      for (const entry of readdirSync(baseSub)) {
        if (entry === leafName || entry.startsWith(`${leafName}@`)) {
          const workerMd = join(baseSub, entry, "worker.md");
          const agentMd = join(baseSub, entry, "agent.md");
          const relPrefix = ["workers", ...rosterAndName.slice(0, -1), entry].join("/");
          if (existsSync(workerMd)) {
            candidates.push({
              dir: join(baseSub, entry),
              fileRel: `${relPrefix}/worker.md`,
            });
          } else if (existsSync(agentMd)) {
            candidates.push({
              dir: join(baseSub, entry),
              fileRel: `${relPrefix}/agent.md`,
            });
          }
        }
      }
    }

    const matching: ParsedWorkerResource[] = [];
    for (const candidate of candidates) {
      const readRes = readSafeRelativeFile(sourceDir, candidate.fileRel, diagnosticFilePath);
      if (!readRes.ok || readRes.content === undefined) {
        diagnostics.push(...readRes.diagnostics);
        continue;
      }
      const fmRes = parseFrontmatterMarkdown(readRes.content, candidate.fileRel);
      if (!fmRes.ok || !fmRes.frontmatter) {
        diagnostics.push(...fmRes.diagnostics);
        continue;
      }
      const rawFm = fmRes.frontmatter;
      const version =
        typeof rawFm["version"] === "string" ? rawFm["version"] : "1.0.0";

      const isLegacyAgent =
        rawFm["agentType"] !== undefined || rawFm["version"] !== undefined;
      if (!isLegacyAgent) {
        const schemaDiags = params.schemaValidator.validate("worker", rawFm, {
          filePath: candidate.fileRel,
          resourceKind: "worker",
          resourceId: leafName,
        });
        if (schemaDiags.length > 0) {
          diagnostics.push(...schemaDiags);
          continue;
        }
      }

      if (selector !== undefined && !satisfiesSemver(version, selector)) {
        continue;
      }

      let normalizedFm = rawFm as unknown as RawWorkerFrontmatter;
      if (isLegacyAgent) {
        const mappedRole =
          rawFm["agentType"] === "FOREMAN" ? "foreman" : "custom";
        normalizedFm = {
          ...(typeof rawFm["description"] === "string"
            ? { description: rawFm["description"] }
            : {}),
          workerRole: mappedRole,
          ...(typeof rawFm["model"] === "string"
            ? { model: rawFm["model"] }
            : {}),
        };
      }

      const skills = collectSkillsFromDir(join(candidate.dir, "skills"), "");
      matching.push({
        canonicalName: rosterAndName.join("/"),
        isOverride: false,
        filePath: candidate.fileRel,
        frontmatter: normalizedFm,
        body: fmRes.body ?? "",
        skills,
        isWarpHosted,
        version,
      });
    }

    if (matching.length === 0) {
      return undefined;
    }
    matching.sort((a, b) => {
      const va = parseSemver(a.version ?? "1.0.0") ?? { major: 0, minor: 0, patch: 0 };
      const vb = parseSemver(b.version ?? "1.0.0") ?? { major: 0, minor: 0, patch: 0 };
      return compareSemver(vb, va);
    });
    return matching[0];
  };

  const resolveCrossSourceDir = (
    crossRef: RawCrossSourceRef,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
  ): string | undefined => {
    const resolved = resolveSourceDirectory({
      factoryRoot: params.factoryRoot,
      source: crossRef.source,
      subpath: crossRef.path,
      factoryCodeForges: params.factoryCodeForges,
      options: params.options,
      diagnosticFilePath,
      diagnostics,
    });
    return resolved?.sourceDir;
  };

  const parseImportRefString = (
    ref: string,
  ): { readonly alias: string; readonly name: string } | undefined => {
    const slash = ref.indexOf("/");
    if (slash <= 0 || slash === ref.length - 1) {
      return undefined;
    }
    const alias = ref.slice(0, slash);
    const name = ref.slice(slash + 1);
    return { alias, name };
  };

  const recordWarpWorkerRef = (
    ref: string,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
  ): void => {
    const m = /^warp\/([a-z0-9][a-z0-9_-]*)\/([a-z0-9][a-z0-9_-]*)@([^@\s][^@\r\n]*)$/.exec(
      ref,
    );
    if (!m) {
      return;
    }
    const key = `warp/${m[1]}/${m[2]}`;
    const selector = m[3] ?? "";
    const list = warpWorkerConstraints.get(key) ?? [];
    list.push({ selector, filePath: diagnosticFilePath });
    warpWorkerConstraints.set(key, list);
    void diagnostics;
  };

  const validateWarpVersionConsistency = (diagnostics: Diagnostic[]): void => {
    if (!warpCoreRoot) {
      return;
    }
    for (const [workerKey, entries] of warpWorkerConstraints.entries()) {
      if (entries.length <= 1) {
        continue;
      }
      const parts = workerKey.split("/");
      const roster = parts[1] ?? "";
      const name = parts[2] ?? "";
      const availableVersions = collectWarpWorkerVersions(warpCoreRoot, roster, name);
      if (availableVersions.length === 0) {
        continue;
      }
      const commonMatch = availableVersions.some((ver) =>
        entries.every((e) => satisfiesSemver(ver, e.selector)),
      );
      if (!commonMatch) {
        diagnostics.push({
          code: "WARP_CONFLICTING_VERSION_CONSTRAINTS",
          severity: "error",
          message: `Conflicting version constraints for "${workerKey}": ${entries.map((e) => e.selector).join(", ")}`,
          filePath: entries[0]?.filePath ?? "factory.yaml",
        });
      }
    }
  };

  const resolveWorker: ComponentResolver["resolveWorker"] = (
    ref,
    diagnosticFilePath,
    diagnostics,
    currentSourceDir,
  ) => {
    if (typeof ref !== "string") {
      const targetDir = resolveCrossSourceDir(ref, diagnosticFilePath, diagnostics);
      if (!targetDir) {
        return undefined;
      }
      const w = readWorkerFromDir(
        targetDir,
        [ref.name],
        undefined,
        false,
        diagnosticFilePath,
        diagnostics,
      );
      if (!w) {
        diagnostics.push({
          code: "COMPONENT_NOT_FOUND",
          severity: "error",
          message: `Cross-source worker "${ref.name}" not found`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      return { resource: w, sourceDir: targetDir };
    }

    const warpMatch = /^warp\/([a-z0-9][a-z0-9_-]*)\/([a-z0-9][a-z0-9_-]*)@([^@\s][^@\r\n]*)$/.exec(
      ref,
    );
    if (warpMatch) {
      recordWarpWorkerRef(ref, diagnosticFilePath, diagnostics);
      const roster = warpMatch[1] ?? "";
      const name = warpMatch[2] ?? "";
      const selector = warpMatch[3] ?? "";
      if (!warpCoreRoot) {
        diagnostics.push({
          code: "WARP_COMPONENT_UNRESOLVED",
          severity: "error",
          message: `Cannot resolve Warp hosted worker "${ref}": warp/core component root not found`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      const w = readWorkerFromDir(
        warpCoreRoot,
        [roster, name],
        selector,
        true,
        diagnosticFilePath,
        diagnostics,
      );
      if (!w) {
        diagnostics.push({
          code: "WARP_COMPONENT_UNRESOLVED",
          severity: "error",
          message: `Warp hosted worker "${ref}" not found or no version satisfies "${selector}"`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      return { resource: w, sourceDir: warpCoreRoot };
    }

    if (currentSourceDir && !ref.includes("/")) {
      const w = readWorkerFromDir(
        currentSourceDir,
        [ref],
        undefined,
        false,
        diagnosticFilePath,
        diagnostics,
      );
      if (!w) {
        diagnostics.push({
          code: "COMPONENT_NOT_FOUND",
          severity: "error",
          message: `Shared worker "${ref}" not found in source`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      return { resource: w, sourceDir: currentSourceDir };
    }

    const parsed = parseImportRefString(ref);
    if (!parsed) {
      diagnostics.push({
        code: "COMPONENT_INVALID_REF",
        severity: "error",
        message: `Invalid shared worker reference "${ref}"`,
        filePath: diagnosticFilePath,
      });
      return undefined;
    }

    const bundle = imports.get(parsed.alias);
    if (!bundle || !bundle.selectedWorkers.has(parsed.name)) {
      diagnostics.push({
        code: "IMPORT_COMPONENT_NOT_SELECTED",
        severity: "error",
        message: `Shared worker "${ref}" is not selected by imports/${parsed.alias}.yaml`,
        filePath: diagnosticFilePath,
      });
      return undefined;
    }
    const w = readWorkerFromDir(
      bundle.sourceDir,
      [parsed.name],
      undefined,
      false,
      diagnosticFilePath,
      diagnostics,
    );
    if (!w) {
      diagnostics.push({
        code: "COMPONENT_NOT_FOUND",
        severity: "error",
        message: `Shared worker "${ref}" not found in "${bundle.sourceDir}"`,
        filePath: diagnosticFilePath,
      });
      return undefined;
    }
    return { resource: w, sourceDir: bundle.sourceDir };
  };

  const resolveBlueprint: ComponentResolver["resolveBlueprint"] = (
    ref,
    diagnosticFilePath,
    diagnostics,
  ) => {
    if (typeof ref !== "string") {
      const targetDir = resolveCrossSourceDir(ref, diagnosticFilePath, diagnostics);
      if (!targetDir) {
        return undefined;
      }
      const res = readBlueprintFromDir(
        targetDir,
        ref.name,
        undefined,
        diagnosticFilePath,
        diagnostics,
      );
      if (!res) {
        diagnostics.push({
          code: "COMPONENT_NOT_FOUND",
          severity: "error",
          message: `Cross-source blueprint "${ref.name}" not found`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      return {
        resource: res.resource,
        selectedVersion: res.selectedVersion,
        sourceDir: targetDir,
        sourceResolver: (subRef, diagPath, diags) => {
          if (typeof subRef === "string" && !subRef.includes("/")) {
            return subRef;
          }
          void diagPath;
          void diags;
          return undefined;
        },
      };
    }

    const warpMatch = /^warp\/([a-z0-9][a-z0-9_-]*)@([^@\s][^@\r\n]*)$/.exec(
      ref,
    );
    if (warpMatch) {
      const name = warpMatch[1] ?? "";
      const selector = warpMatch[2] ?? "";
      if (!warpCoreRoot) {
        diagnostics.push({
          code: "WARP_COMPONENT_UNRESOLVED",
          severity: "error",
          message: `Cannot resolve Warp hosted blueprint "${ref}": warp/core component root not found`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      const res = readBlueprintFromDir(
        warpCoreRoot,
        name,
        selector,
        diagnosticFilePath,
        diagnostics,
      );
      if (!res) {
        diagnostics.push({
          code: "WARP_COMPONENT_UNRESOLVED",
          severity: "error",
          message: `Warp hosted blueprint "${ref}" not found or no version satisfies "${selector}"`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      return {
        resource: res.resource,
        selectedVersion: res.selectedVersion,
        sourceDir: warpCoreRoot,
        sourceResolver: (subRef) => (typeof subRef === "string" ? subRef : undefined),
      };
    }

    const parsed = parseImportRefString(ref);
    if (!parsed) {
      diagnostics.push({
        code: "COMPONENT_INVALID_REF",
        severity: "error",
        message: `Invalid shared blueprint reference "${ref}"`,
        filePath: diagnosticFilePath,
      });
      return undefined;
    }

    const bundle = imports.get(parsed.alias);
    if (!bundle || !bundle.selectedBlueprints.has(parsed.name)) {
      diagnostics.push({
        code: "IMPORT_COMPONENT_NOT_SELECTED",
        severity: "error",
        message: `Shared blueprint "${ref}" is not selected by imports/${parsed.alias}.yaml`,
        filePath: diagnosticFilePath,
      });
      return undefined;
    }

    const res = readBlueprintFromDir(
      bundle.sourceDir,
      parsed.name,
      undefined,
      diagnosticFilePath,
      diagnostics,
    );
    if (!res) {
      diagnostics.push({
        code: "COMPONENT_NOT_FOUND",
        severity: "error",
        message: `Shared blueprint "${ref}" not found`,
        filePath: diagnosticFilePath,
      });
      return undefined;
    }
    return {
      resource: res.resource,
      selectedVersion: res.selectedVersion,
      sourceDir: bundle.sourceDir,
      sourceResolver: (subRef) => (typeof subRef === "string" ? subRef : undefined),
    };
  };

  const resolveSettings: ComponentResolver["resolveSettings"] = (
    ref,
    diagnosticFilePath,
    diagnostics,
    currentSourceDir,
  ) => {
    let sourceDir: string | undefined;
    let name: string;

    if (typeof ref !== "string") {
      sourceDir = resolveCrossSourceDir(ref, diagnosticFilePath, diagnostics);
      name = ref.name;
    } else if (currentSourceDir && !ref.includes("/")) {
      sourceDir = currentSourceDir;
      name = ref;
    } else {
      const parsed = parseImportRefString(ref);
      if (!parsed) {
        diagnostics.push({
          code: "COMPONENT_INVALID_REF",
          severity: "error",
          message: `Invalid shared settings reference "${ref}"`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      const bundle = imports.get(parsed.alias);
      if (!bundle || !bundle.selectedSettings.has(parsed.name)) {
        diagnostics.push({
          code: "IMPORT_COMPONENT_NOT_SELECTED",
          severity: "error",
          message: `Shared settings "${ref}" is not selected by imports/${parsed.alias}.yaml`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      sourceDir = bundle.sourceDir;
      name = parsed.name;
    }

    if (!sourceDir) {
      return undefined;
    }
    const rel = `settings/${name}.yaml`;
    const readRes = readSafeRelativeFile(sourceDir, rel, diagnosticFilePath);
    if (!readRes.ok || readRes.content === undefined) {
      diagnostics.push(...readRes.diagnostics);
      return undefined;
    }
    const yamlRes = parseYamlMapping(readRes.content, rel);
    if (!yamlRes.ok || !yamlRes.value) {
      diagnostics.push(...yamlRes.diagnostics);
      return undefined;
    }
    const schemaDiags = params.schemaValidator.validate(
      "settings",
      yamlRes.value,
      {
        filePath: rel,
        resourceKind: "settings",
        resourceId: name,
      },
    );
    if (schemaDiags.length > 0) {
      diagnostics.push(...schemaDiags);
      return undefined;
    }
    return {
      resource: {
        name,
        filePath: rel,
        data: yamlRes.value as unknown as RawSettingsDoc,
      },
      sourceDir,
    };
  };

  const resolveRunner: ComponentResolver["resolveRunner"] = (
    ref,
    diagnosticFilePath,
    diagnostics,
    currentSourceDir,
  ) => {
    let sourceDir: string | undefined;
    let name: string;

    if (typeof ref !== "string") {
      sourceDir = resolveCrossSourceDir(ref, diagnosticFilePath, diagnostics);
      name = ref.name;
    } else if (currentSourceDir && !ref.includes("/")) {
      sourceDir = currentSourceDir;
      name = ref;
    } else {
      const parsed = parseImportRefString(ref);
      if (!parsed) {
        diagnostics.push({
          code: "COMPONENT_INVALID_REF",
          severity: "error",
          message: `Invalid shared runner reference "${ref}"`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      const bundle = imports.get(parsed.alias);
      if (!bundle || !bundle.selectedRunners.has(parsed.name)) {
        diagnostics.push({
          code: "IMPORT_COMPONENT_NOT_SELECTED",
          severity: "error",
          message: `Shared runner "${ref}" is not selected by imports/${parsed.alias}.yaml`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      sourceDir = bundle.sourceDir;
      name = parsed.name;
    }

    if (!sourceDir) {
      return undefined;
    }
    const rel = `runners/${name}.yaml`;
    const readRes = readSafeRelativeFile(sourceDir, rel, diagnosticFilePath);
    if (!readRes.ok || readRes.content === undefined) {
      diagnostics.push(...readRes.diagnostics);
      return undefined;
    }
    const yamlRes = parseYamlMapping(readRes.content, rel);
    if (!yamlRes.ok || !yamlRes.value) {
      diagnostics.push(...yamlRes.diagnostics);
      return undefined;
    }
    const schemaDiags = params.schemaValidator.validate("runner", yamlRes.value, {
      filePath: rel,
      resourceKind: "runner",
      resourceId: name,
    });
    if (schemaDiags.length > 0) {
      diagnostics.push(...schemaDiags);
      return undefined;
    }
    return {
      resource: {
        canonicalName: name,
        isOverride: false,
        filePath: rel,
        data: yamlRes.value as unknown as RawRunnerDoc,
      },
      sourceDir,
    };
  };

  const resolveAutomation: ComponentResolver["resolveAutomation"] = (
    ref,
    diagnosticFilePath,
    diagnostics,
    currentSourceDir,
  ) => {
    let sourceDir: string | undefined;
    let name: string;

    if (typeof ref !== "string") {
      sourceDir = resolveCrossSourceDir(ref, diagnosticFilePath, diagnostics);
      name = ref.name;
    } else if (currentSourceDir && !ref.includes("/")) {
      sourceDir = currentSourceDir;
      name = ref;
    } else {
      const parsed = parseImportRefString(ref);
      if (!parsed) {
        diagnostics.push({
          code: "COMPONENT_INVALID_REF",
          severity: "error",
          message: `Invalid shared automation reference "${ref}"`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      const bundle = imports.get(parsed.alias);
      if (!bundle || !bundle.selectedAutomations.has(parsed.name)) {
        diagnostics.push({
          code: "IMPORT_COMPONENT_NOT_SELECTED",
          severity: "error",
          message: `Shared automation "${ref}" is not selected by imports/${parsed.alias}.yaml`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      sourceDir = bundle.sourceDir;
      name = parsed.name;
    }

    if (!sourceDir) {
      return undefined;
    }
    const rel = `automations/${name}/automation.md`;
    const readRes = readSafeRelativeFile(sourceDir, rel, diagnosticFilePath);
    if (!readRes.ok || readRes.content === undefined) {
      diagnostics.push(...readRes.diagnostics);
      return undefined;
    }
    const fmRes = parseFrontmatterMarkdown(readRes.content, rel);
    if (!fmRes.ok || !fmRes.frontmatter) {
      diagnostics.push(...fmRes.diagnostics);
      return undefined;
    }
    const schemaDiags = params.schemaValidator.validate(
      "automation",
      fmRes.frontmatter,
      {
        filePath: rel,
        resourceKind: "automation",
        resourceId: name,
      },
    );
    if (schemaDiags.length > 0) {
      diagnostics.push(...schemaDiags);
      return undefined;
    }
    return {
      resource: {
        canonicalName: name,
        isOverride: false,
        filePath: rel,
        frontmatter: fmRes.frontmatter as unknown as RawAutomationFrontmatter,
        body: fmRes.body ?? "",
      },
      sourceDir,
    };
  };

  const resolveScorer: ComponentResolver["resolveScorer"] = (
    ref,
    diagnosticFilePath,
    diagnostics,
    currentSourceDir,
  ) => {
    let sourceDir: string | undefined;
    let name: string;

    if (typeof ref !== "string") {
      sourceDir = resolveCrossSourceDir(ref, diagnosticFilePath, diagnostics);
      name = ref.name;
    } else if (currentSourceDir && !ref.includes("/")) {
      sourceDir = currentSourceDir;
      name = ref;
    } else {
      const parsed = parseImportRefString(ref);
      if (!parsed) {
        diagnostics.push({
          code: "COMPONENT_INVALID_REF",
          severity: "error",
          message: `Invalid shared scorer reference "${ref}"`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      const bundle = imports.get(parsed.alias);
      if (!bundle || !bundle.selectedScorers.has(parsed.name)) {
        diagnostics.push({
          code: "IMPORT_COMPONENT_NOT_SELECTED",
          severity: "error",
          message: `Shared scorer "${ref}" is not selected by imports/${parsed.alias}.yaml`,
          filePath: diagnosticFilePath,
        });
        return undefined;
      }
      sourceDir = bundle.sourceDir;
      name = parsed.name;
    }

    if (!sourceDir) {
      return undefined;
    }
    const rel = `scorers/${name}/scorer.md`;
    const readRes = readSafeRelativeFile(sourceDir, rel, diagnosticFilePath);
    if (!readRes.ok || readRes.content === undefined) {
      diagnostics.push(...readRes.diagnostics);
      return undefined;
    }
    const fmRes = parseFrontmatterMarkdown(readRes.content, rel);
    if (!fmRes.ok || !fmRes.frontmatter) {
      diagnostics.push(...fmRes.diagnostics);
      return undefined;
    }
    const schemaDiags = params.schemaValidator.validate(
      "scorer",
      fmRes.frontmatter,
      {
        filePath: rel,
        resourceKind: "scorer",
        resourceId: name,
      },
    );
    if (schemaDiags.length > 0) {
      diagnostics.push(...schemaDiags);
      return undefined;
    }
    return {
      resource: {
        canonicalSlug: name,
        isOverride: false,
        filePath: rel,
        frontmatter: fmRes.frontmatter as unknown as RawScorerFrontmatter,
        body: fmRes.body ?? "",
      },
      sourceDir,
    };
  };

  return {
    warpCoreRoot,
    warpCoreSkills,
    imports,
    importedSkills,
    resolveBlueprint,
    resolveWorker,
    resolveSettings,
    resolveRunner,
    resolveAutomation,
    resolveScorer,
    hasRouter(aliasAndName) {
      const parsed = parseImportRefString(aliasAndName);
      if (!parsed) {
        return false;
      }
      const bundle = imports.get(parsed.alias);
      return Boolean(bundle?.selectedRouters.has(parsed.name));
    },
    isSelectedImported(kind, alias, name) {
      const bundle = imports.get(alias);
      if (!bundle) {
        return false;
      }
      switch (kind) {
        case "workers":
          return bundle.selectedWorkers.has(name);
        case "runners":
          return bundle.selectedRunners.has(name);
        case "automations":
          return bundle.selectedAutomations.has(name);
        case "scorers":
          return bundle.selectedScorers.has(name);
        case "routers":
          return bundle.selectedRouters.has(name);
      }
    },
    recordWarpWorkerRef,
    validateWarpVersionConsistency,
  };
}

function collectWarpWorkerVersions(
  warpCoreRoot: string,
  roster: string,
  name: string,
): readonly string[] {
  const baseSub = join(warpCoreRoot, "workers", roster);
  if (!existsSync(baseSub)) {
    return [];
  }
  const versions: string[] = [];
  for (const entry of readdirSync(baseSub)) {
    if (entry === name || entry.startsWith(`${name}@`)) {
      const fileRel = existsSync(join(baseSub, entry, "worker.md"))
        ? `workers/${roster}/${entry}/worker.md`
        : existsSync(join(baseSub, entry, "agent.md"))
          ? `workers/${roster}/${entry}/agent.md`
          : undefined;
      if (!fileRel) {
        continue;
      }
      const res = readSafeRelativeFile(warpCoreRoot, fileRel);
      if (!res.ok || res.content === undefined) {
        continue;
      }
      const fm = parseFrontmatterMarkdown(res.content, fileRel);
      const ver =
        typeof fm.frontmatter?.["version"] === "string"
          ? fm.frontmatter["version"]
          : "1.0.0";
      versions.push(ver);
    }
  }
  return versions;
}
