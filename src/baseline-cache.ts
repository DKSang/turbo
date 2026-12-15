import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Finding, GuardrailBaseline, GuardrailLayer, GuardrailResult } from "./guardrail.js";

const CACHE_SCHEMA_VERSION = 1;
const DEFAULT_EXCEPTIONS_REL = "harness/project/exceptions.yaml";
const BUILTIN_PREFIX = "builtin:";
const LEGACY_PROFILE_PREFIX = "harness/profiles/";
const RETRYABLE_RENAME_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

/** Identifying key for one cached guardrail baseline layer entry. */
export interface BaselineCacheKey {
  layer: GuardrailLayer;
  baseCommit: string;
  engineVersion: string;
  policyHash: string;
}

/** Inputs used to hash the effective guardrail policy and exceptions. */
export interface PolicyHashInputs {
  turboRoot: string;
  repoRoot?: string;
  repoConfig?: string;
  today?: string;
}

/** Outcome of resolving one layer's baseline through the disk cache. */
export interface CachedLayerOutcome {
  baseline: GuardrailBaseline;
  hit: boolean;
}

interface CachedBaselineEntry {
  schema_version: 1;
  layer: GuardrailLayer;
  base_commit: string;
  engine_version: string;
  policy_hash: string;
  ran_at: string;
  result: GuardrailResult;
}

interface ParsedConfigRefs {
  extendsList: string[];
  exceptionsFile?: string;
}

const inFlight = new Map<string, Promise<GuardrailBaseline>>();

const sha256Text = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const isFile = (filePath: string): boolean => {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Default directory under the target repo holding cached baseline entries. */
export const defaultBaselineCacheDir = (repoRoot: string): string => path.join(repoRoot, ".turbo", "cache", "baseline");

/** Read and hash `harness/VERSION` from `engineRoot`; returns undefined when unreadable. */
export function readEngineVersion(engineRoot: string): string | undefined {
  const versionFile = path.join(engineRoot, "harness", "VERSION");
  try {
    const raw = readFileSync(versionFile, "utf8").replace(/\r\n/g, "\n");
    return sha256Text(raw);
  } catch {
    return undefined;
  }
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = false;
      }
    } else if (inDouble) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
    } else {
      const canQuote = i === 0 || " \t:,[{-".includes(line[i - 1]!);
      if (ch === "'" && canQuote) inSingle = true;
      else if (ch === '"' && canQuote) inDouble = true;
      else if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function unquoteScalar(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (typeof parsed === "string") return parsed;
    } catch {}
    return s.slice(1, -1);
  }
  return s;
}

function parseFlowStringList(raw: string): string[] {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i <= inner.length; i++) {
    const ch = i < inner.length ? inner[i]! : ",";
    if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") i++;
        else inSingle = false;
      }
    } else if (inDouble) {
      if (ch === "\\") i++;
      else if (ch === '"') inDouble = false;
    } else {
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === ",") {
        const item = unquoteScalar(inner.slice(start, i));
        if (item) items.push(item);
        start = i + 1;
      }
    }
  }
  return items;
}

function parseConfigRefs(filePath: string, rawText: string): ParsedConfigRefs {
  if (filePath.toLowerCase().endsWith(".json")) {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (!isRecord(parsed)) return { extendsList: [] };
      const extendsList = Array.isArray(parsed.extends) ? parsed.extends.filter((x): x is string => typeof x === "string") : [];
      const layer4 = isRecord(parsed.layer4_prose) ? parsed.layer4_prose : undefined;
      const exceptionsFile = typeof layer4?.exceptions_file === "string" && layer4.exceptions_file.trim() ? layer4.exceptions_file.trim() : undefined;
      return { extendsList, exceptionsFile };
    } catch {
      return { extendsList: [] };
    }
  }

  const extendsList: string[] = [];
  let exceptionsFile: string | undefined;
  let section: "extends" | "layer4_prose" | undefined;
  let sectionIndent = 0;
  const lines = rawText.replace(/^\ufeff/, "").split(/\r?\n/);

  for (const rawLine of lines) {
    const cleaned = stripYamlComment(rawLine);
    const trimmed = cleaned.trimStart();
    if (!trimmed || trimmed === "---" || trimmed === "...") continue;
    const indent = cleaned.length - trimmed.length;

    if (indent === 0 && !trimmed.startsWith("-")) {
      section = undefined;
      const extendsMatch = /^extends\s*:(.*)$/.exec(trimmed);
      if (extendsMatch) {
        const rest = extendsMatch[1]!.trim();
        if (rest.startsWith("[") && rest.endsWith("]")) extendsList.push(...parseFlowStringList(rest));
        else if (!rest) {
          section = "extends";
          sectionIndent = indent;
        }
        continue;
      }
      if (/^layer4_prose\s*:\s*$/.test(trimmed)) {
        section = "layer4_prose";
        sectionIndent = indent;
      }
      continue;
    }

    if (section === "extends") {
      if (trimmed.startsWith("- ") || trimmed.startsWith("-\t")) {
        const item = unquoteScalar(trimmed.slice(1));
        if (item) extendsList.push(item);
      } else if (indent <= sectionIndent) {
        section = undefined;
      }
      continue;
    }

    if (section === "layer4_prose") {
      if (indent <= sectionIndent) {
        section = undefined;
      } else {
        const excMatch = /^exceptions_file\s*:\s*(.+)$/.exec(trimmed);
        if (excMatch) {
          const candidate = unquoteScalar(excMatch[1]!);
          if (candidate) exceptionsFile = candidate;
        }
      }
    }
  }

  return { extendsList, exceptionsFile };
}

function resolveExtendedProfile(relProfile: string, configRoot: string, engineRoot: string): string | undefined {
  const bundledDir = path.resolve(engineRoot, "harness", "profiles");
  if (relProfile.startsWith(BUILTIN_PREFIX)) {
    const name = relProfile.slice(BUILTIN_PREFIX.length);
    const validName = Boolean(name) && !name.includes("/") && !name.includes("\\") && !name.includes("..");
    if (!validName) return undefined;
    const candidate = path.resolve(bundledDir, `${name}.yaml`);
    return isFile(candidate) ? candidate : undefined;
  }
  const local = path.resolve(configRoot, relProfile);
  if (isFile(local)) return local;
  const normalized = relProfile.replaceAll("\\", "/");
  if (normalized.startsWith(LEGACY_PROFILE_PREFIX)) {
    const tail = normalized.slice(LEGACY_PROFILE_PREFIX.length);
    if (!tail.includes("/") && !tail.includes("..")) {
      const bundled = path.resolve(bundledDir, tail);
      if (isFile(bundled)) return bundled;
    }
  }
  return undefined;
}

function hashConfigTree(
  hasher: ReturnType<typeof createHash>,
  scopeLabel: string,
  entryConfig: string,
  configRoot: string,
  engineRoot: string,
): { hasExceptionsFile: boolean } {
  const visited = new Set<string>();
  const files: { key: string; content: Buffer }[] = [];
  let effectiveExceptionsRel = DEFAULT_EXCEPTIONS_REL;

  const walk = (filePath: string): void => {
    const resolved = path.resolve(filePath);
    if (visited.has(resolved)) return;
    visited.add(resolved);
    if (!isFile(resolved)) {
      files.push({ key: `${scopeLabel}:missing:${resolved.replaceAll("\\", "/")}`, content: Buffer.alloc(0) });
      return;
    }
    const content = readFileSync(resolved);
    const refs = parseConfigRefs(resolved, content.toString("utf8"));
    for (const rel of refs.extendsList) {
      const parent = resolveExtendedProfile(rel, configRoot, engineRoot);
      if (parent) walk(parent);
      else files.push({ key: `${scopeLabel}:unresolved:${rel}`, content: Buffer.alloc(0) });
    }
    if (refs.exceptionsFile) effectiveExceptionsRel = refs.exceptionsFile;
    const relKey = path.relative(configRoot, resolved).replaceAll("\\", "/");
    files.push({ key: `${scopeLabel}:file:${relKey}`, content });
  };

  walk(entryConfig);

  const exceptionsPath = path.resolve(configRoot, effectiveExceptionsRel);
  let hasExceptionsFile = false;
  if (isFile(exceptionsPath)) {
    hasExceptionsFile = true;
    files.push({ key: `${scopeLabel}:exceptions:${effectiveExceptionsRel.replaceAll("\\", "/")}`, content: readFileSync(exceptionsPath) });
  } else {
    files.push({ key: `${scopeLabel}:exceptions-absent:${effectiveExceptionsRel.replaceAll("\\", "/")}`, content: Buffer.alloc(0) });
  }

  files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const item of files) {
    hasher.update(item.key, "utf8");
    hasher.update("\0");
    hasher.update(item.content);
    hasher.update("\0");
  }
  return { hasExceptionsFile };
}

/**
 * Deterministic SHA-256 of Turbo's layer config, the target repo's guardrail config, every extended profile they
 * reference, and their exceptions files. Includes the UTC calendar date when an exceptions file is active so expired
 * waivers cannot be served from a previous day's cache.
 */
export function computePolicyHash(inputs: PolicyHashInputs): string {
  const hasher = createHash("sha256");
  const turboConfig = path.join(inputs.turboRoot, "guardrail", "turbo-layer.yaml");
  const turboState = hashConfigTree(hasher, "turbo", turboConfig, inputs.turboRoot, inputs.turboRoot);
  let hasExceptions = turboState.hasExceptionsFile;

  if (inputs.repoRoot && inputs.repoConfig) {
    const repoState = hashConfigTree(hasher, "repo", inputs.repoConfig, inputs.repoRoot, inputs.turboRoot);
    hasExceptions = hasExceptions || repoState.hasExceptionsFile;
  } else {
    hasher.update("repo:none\0", "utf8");
  }

  if (hasExceptions) {
    const today = inputs.today ?? new Date().toISOString().slice(0, 10);
    hasher.update(`utc_today:${today}\0`, "utf8");
  }
  return hasher.digest("hex");
}

/** Disk path of the cache entry for `key` inside `cacheDir`. */
export function baselineCacheFile(cacheDir: string, key: BaselineCacheKey): string {
  const digest = sha256Text(
    JSON.stringify({
      schema_version: CACHE_SCHEMA_VERSION,
      layer: key.layer,
      base_commit: key.baseCommit,
      engine_version: key.engineVersion,
      policy_hash: key.policyHash,
    }),
  );
  const shortCommit = key.baseCommit.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "commit";
  return path.join(cacheDir, `${key.layer}-${shortCommit}-${digest.slice(0, 16)}.json`);
}

function isValidSummary(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const field of ["errors", "warnings", "info", "waived", "checks_run", "checks_skipped"]) {
    const n = value[field];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return false;
  }
  return true;
}

function isValidFinding(value: unknown): value is Finding {
  if (!isRecord(value)) return false;
  if (typeof value.rule_id !== "string" || value.rule_id.length === 0) return false;
  if (typeof value.severity !== "string" || value.severity.length === 0) return false;
  if (typeof value.message !== "string") return false;
  if (typeof value.fix_hint !== "string") return false;
  if (value.path !== undefined && typeof value.path !== "string") return false;
  if (value.line !== undefined && value.line !== null && (typeof value.line !== "number" || !Number.isInteger(value.line))) return false;
  if (value.waived_by !== undefined && value.waived_by !== null && typeof value.waived_by !== "string") return false;
  return true;
}

function isValidResult(value: unknown, expectedLayer: GuardrailLayer): value is GuardrailResult {
  if (!isRecord(value)) return false;
  if (value.layer !== expectedLayer) return false;
  if (value.status !== "pass" && value.status !== "fail") return false;
  if (typeof value.exit_code !== "number" || !Number.isInteger(value.exit_code)) return false;
  if (value.summary !== undefined && !isValidSummary(value.summary)) return false;
  if (!Array.isArray(value.findings) || !value.findings.every(isValidFinding)) return false;
  if (value.error !== undefined && typeof value.error !== "string") return false;
  return true;
}

/** Read and validate a cached baseline entry; any missing, unreadable, corrupt or mismatched entry is a miss. */
export function readCachedBaseline(cacheDir: string, key: BaselineCacheKey): GuardrailBaseline | undefined {
  const filePath = baselineCacheFile(cacheDir, key);
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed.schema_version !== CACHE_SCHEMA_VERSION) return undefined;
  if (parsed.layer !== key.layer) return undefined;
  if (parsed.base_commit !== key.baseCommit) return undefined;
  if (parsed.engine_version !== key.engineVersion) return undefined;
  if (parsed.policy_hash !== key.policyHash) return undefined;
  if (typeof parsed.ran_at !== "string" || Number.isNaN(Date.parse(parsed.ran_at))) return undefined;
  if (!isValidResult(parsed.result, key.layer)) return undefined;
  return { result: parsed.result, ran_at: parsed.ran_at };
}

function atomicWriteFile(target: string, contents: string): void {
  const dir = path.dirname(target);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, contents, "utf8");
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        renameSync(tmp, target);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === 2) throw e;
      }
    }
  } catch {
    if (existsSync(tmp)) {
      try {
        rmSync(tmp, { force: true });
      } catch {}
    }
  }
}

/** Atomically write a valid non-error baseline entry to disk. Never throws on filesystem errors. */
export function writeCachedBaseline(cacheDir: string, key: BaselineCacheKey, baseline: GuardrailBaseline): void {
  if (baseline.result.status === "error") return;
  const entry: CachedBaselineEntry = {
    schema_version: CACHE_SCHEMA_VERSION,
    layer: key.layer,
    base_commit: key.baseCommit,
    engine_version: key.engineVersion,
    policy_hash: key.policyHash,
    ran_at: baseline.ran_at,
    result: baseline.result,
  };
  try {
    atomicWriteFile(baselineCacheFile(cacheDir, key), JSON.stringify(entry) + "\n");
  } catch {}
}

/**
 * Return a layer's baseline from disk cache when present and valid; otherwise run `compute`, store the result
 * atomically (unless the engine errored), and return it. Coalesces concurrent cold runs for the same cache file.
 */
export async function cachedBaselineLayer(
  cacheDir: string | undefined,
  key: BaselineCacheKey | undefined,
  compute: () => Promise<GuardrailResult>,
): Promise<CachedLayerOutcome> {
  if (!cacheDir || !key) {
    const ran_at = new Date().toISOString();
    return { baseline: { result: await compute(), ran_at }, hit: false };
  }

  const cached = readCachedBaseline(cacheDir, key);
  if (cached) return { baseline: cached, hit: true };

  const targetFile = baselineCacheFile(cacheDir, key);
  const existing = inFlight.get(targetFile);
  if (existing) {
    const baseline = await existing;
    return { baseline, hit: baseline.result.status !== "error" };
  }

  const work = (async (): Promise<GuardrailBaseline> => {
    const ran_at = new Date().toISOString();
    const result = await compute();
    const baseline: GuardrailBaseline = { result, ran_at };
    if (result.status !== "error") writeCachedBaseline(cacheDir, key, baseline);
    return baseline;
  })();

  inFlight.set(targetFile, work);
  try {
    return { baseline: await work, hit: false };
  } finally {
    if (inFlight.get(targetFile) === work) inFlight.delete(targetFile);
  }
}
