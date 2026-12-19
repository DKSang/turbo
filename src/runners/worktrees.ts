import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  CompiledFactory,
  RepoAttachment,
  ResolvedRepoCheckout,
} from "../contracts/index.js";
import { runProcess } from "./process.js";

export type RemoteUrlResolver = (attachment: RepoAttachment) => string | undefined;

export interface RemoteRepoOptions {
  readonly remoteUrlResolver?: RemoteUrlResolver;
  readonly remoteUrlMap?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly baseEnv?: NodeJS.ProcessEnv;
}

const repoMutexChains = new Map<string, Promise<void>>();
const ORIGIN_FETCH_REFSPEC = "+refs/heads/*:refs/remotes/origin/*";
const SHA_PATTERN = /^[0-9a-f]{40}$/i;

function normalizeRepoLockKey(repoPath: string): string {
  const resolved = resolve(repoPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export async function withRepoLock<T>(
  repoPath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = normalizeRepoLockKey(repoPath);
  const previous = repoMutexChains.get(key) ?? Promise.resolve();
  let releaseLock: () => void = () => undefined;
  const current = new Promise<void>((resolvePromise) => {
    releaseLock = resolvePromise;
  });
  const tail = previous.then(
    () => current,
    () => current,
  );
  repoMutexChains.set(key, tail);

  await previous;
  try {
    return await operation();
  } finally {
    releaseLock();
    if (repoMutexChains.get(key) === tail) {
      repoMutexChains.delete(key);
    }
  }
}

export function sanitizePathSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : "item";
}

export function createLeaseId(workItemId: string): string {
  return `${sanitizePathSegment(workItemId)}-${randomUUID().slice(0, 8)}`;
}

export function getRunnersStateRoot(factoryRoot: string): string {
  return join(factoryRoot, ".factory-state", "runners");
}

export function getReposCacheRoot(factoryRoot: string): string {
  return join(factoryRoot, ".factory-state", "repos");
}

function getMetadataPath(runnersRoot: string, leaseId: string): string {
  return join(runnersRoot, `.meta-${leaseId}.json`);
}

export interface LeaseRepoMetadata {
  readonly baseRepoPath: string;
  readonly checkoutPath: string;
  readonly branch: string;
}

interface LeaseMetadataFile {
  readonly leaseId: string;
  readonly createdAtMs: number;
  readonly workDir: string;
  readonly repos: readonly LeaseRepoMetadata[];
}

function redactSecretStrings(
  text: string,
  secrets: readonly string[],
): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret.length > 0) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }
  return sanitized;
}

function encodePathSegments(raw: string): string {
  return raw
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function resolveAzureDevOpsOrgAndProject(attachment: RepoAttachment): {
  readonly org: string;
  readonly project: string;
} {
  const explicitProject = attachment.project?.trim();
  if (explicitProject !== undefined && explicitProject.length > 0) {
    const org = attachment.owner.trim();
    if (org.length === 0) {
      throw new Error(
        `Azure DevOps repository "${attachment.owner}/${attachment.name}" is missing an organization owner.`,
      );
    }
    return { org, project: explicitProject };
  }

  const segments = attachment.owner
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  const org = segments[0];
  const project = segments[1];
  if (segments.length !== 2 || org === undefined || project === undefined) {
    throw new Error(
      `Azure DevOps repository "${attachment.owner}/${attachment.name}" requires project or owner as "org/project".`,
    );
  }
  return { org, project };
}

function normalizeGitBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, "");
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  return pathToFileURL(resolve(trimmed)).href.replace(/\/+$/, "");
}

function lookupRemoteUrlOverride(
  attachment: RepoAttachment,
  options: RemoteRepoOptions,
): string | undefined {
  const resolverResult = options.remoteUrlResolver?.(attachment)?.trim();
  if (resolverResult !== undefined && resolverResult.length > 0) {
    return resolverResult;
  }
  const map = options.remoteUrlMap;
  if (map !== undefined) {
    const forgeKey = `${attachment.codeForge}:${attachment.owner}/${attachment.name}`;
    const fullKey = `${attachment.owner}/${attachment.name}`;
    const mapped = map[forgeKey] ?? map[fullKey] ?? map[attachment.name];
    if (mapped !== undefined && mapped.trim().length > 0) {
      return mapped.trim();
    }
  }
  return undefined;
}

/**
 * Resolves the clone URL for a remote repository attachment without embedding raw tokens.
 */
export function resolveRemoteGitUrl(
  attachment: RepoAttachment,
  options: RemoteRepoOptions = {},
): string {
  const override = lookupRemoteUrlOverride(attachment, options);
  if (override !== undefined) {
    return override;
  }

  const rawBaseUrl = options.baseEnv?.["TURBO_GIT_BASE_URL"]?.trim();
  const hasCustomBase = rawBaseUrl !== undefined && rawBaseUrl.length > 0;
  const customBase = hasCustomBase ? normalizeGitBaseUrl(rawBaseUrl) : undefined;

  if (attachment.codeForge === "github") {
    const base = customBase ?? "https://github.com";
    return `${base}/${encodePathSegments(attachment.owner)}/${encodeURIComponent(attachment.name)}.git`;
  }

  if (attachment.codeForge === "azure-devops") {
    const { org, project } = resolveAzureDevOpsOrgAndProject(attachment);
    const base = customBase ?? "https://dev.azure.com";
    return `${base}/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(attachment.name)}`;
  }

  throw new Error(
    `Repository "${attachment.owner}/${attachment.name}" (codeForge "${attachment.codeForge}") cannot be checked out without localPath.`,
  );
}

function buildGitAuthConfigArgs(
  attachment: RepoAttachment,
  remoteUrl: string,
  options: RemoteRepoOptions,
): { readonly args: readonly string[]; readonly redact: readonly string[] } {
  if (!/^https?:\/\//i.test(remoteUrl)) {
    return { args: [], redact: [] };
  }

  const secrets = options.secrets;
  const baseEnv = options.baseEnv;

  if (attachment.codeForge === "github") {
    const token = (
      secrets?.["GITHUB_TOKEN"] ??
      secrets?.["GH_TOKEN"] ??
      baseEnv?.["GITHUB_TOKEN"] ??
      baseEnv?.["GH_TOKEN"]
    )?.trim();
    if (token !== undefined && token.length > 0) {
      const encoded = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
      return {
        args: ["-c", `http.extraHeader=Authorization: Basic ${encoded}`],
        redact: [token, encoded],
      };
    }
  }

  if (attachment.codeForge === "azure-devops") {
    const token = (
      secrets?.["AZURE_DEVOPS_EXT_PAT"] ??
      secrets?.["SYSTEM_ACCESSTOKEN"] ??
      baseEnv?.["AZURE_DEVOPS_EXT_PAT"] ??
      baseEnv?.["SYSTEM_ACCESSTOKEN"]
    )?.trim();
    if (token !== undefined && token.length > 0) {
      const encoded = Buffer.from(`:${token}`, "utf8").toString("base64");
      return {
        args: ["-c", `http.extraHeader=Authorization: Basic ${encoded}`],
        redact: [token, encoded],
      };
    }
  }

  return { args: [], redact: [] };
}

function buildNonInteractiveGitEnv(baseEnv?: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  const source = baseEnv ?? process.env;
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env["GIT_TERMINAL_PROMPT"] = "0";
  return env;
}

export function getBareMirrorPath(
  factoryRoot: string,
  attachment: RepoAttachment,
): string {
  const ownerSegment =
    attachment.project !== undefined && attachment.project.trim().length > 0
      ? `${attachment.owner}/${attachment.project}`
      : attachment.owner;
  const dirName = `${sanitizePathSegment(attachment.codeForge)}__${sanitizePathSegment(ownerSegment)}__${sanitizePathSegment(attachment.name)}.git`;
  return join(getReposCacheRoot(factoryRoot), dirName);
}

async function ensureBareMirrorRepo(params: {
  readonly factory: CompiledFactory;
  readonly attachment: RepoAttachment;
  readonly gitBinary: string;
  readonly remoteOptions: RemoteRepoOptions;
}): Promise<string> {
  const reposRoot = getReposCacheRoot(params.factory.rootDir);
  const bareMirrorPath = getBareMirrorPath(params.factory.rootDir, params.attachment);
  const remoteUrl = resolveRemoteGitUrl(params.attachment, params.remoteOptions);
  const auth = buildGitAuthConfigArgs(
    params.attachment,
    remoteUrl,
    params.remoteOptions,
  );
  const gitEnv = buildNonInteractiveGitEnv(params.remoteOptions.baseEnv);

  return withRepoLock(bareMirrorPath, async () => {
    let isExistingBare = false;
    try {
      const st = await stat(bareMirrorPath);
      if (st.isDirectory()) {
        const bareCheck = await runGit(
          params.gitBinary,
          bareMirrorPath,
          ["rev-parse", "--is-bare-repository"],
          gitEnv,
        );
        if (bareCheck.exitCode === 0 && bareCheck.stdout.trim() === "true") {
          isExistingBare = true;
        }
      }
    } catch {
      isExistingBare = false;
    }

    if (!isExistingBare) {
      await rm(bareMirrorPath, { recursive: true, force: true });
      await mkdir(reposRoot, { recursive: true });
      const cloneRes = await runGit(
        params.gitBinary,
        reposRoot,
        [...auth.args, "clone", "--bare", remoteUrl, bareMirrorPath],
        gitEnv,
      );
      if (cloneRes.exitCode !== 0) {
        await rm(bareMirrorPath, { recursive: true, force: true }).catch(() => undefined);
        const detail = redactSecretStrings(
          cloneRes.stderr.trim() || cloneRes.stdout.trim(),
          auth.redact,
        );
        throw new Error(
          `Failed to bare-clone repository "${params.attachment.owner}/${params.attachment.name}": ${detail}`,
        );
      }

      const configRes = await runGit(
        params.gitBinary,
        bareMirrorPath,
        ["config", "remote.origin.fetch", ORIGIN_FETCH_REFSPEC],
        gitEnv,
      );
      if (configRes.exitCode !== 0) {
        const detail = redactSecretStrings(
          configRes.stderr.trim() || configRes.stdout.trim(),
          auth.redact,
        );
        throw new Error(
          `Failed to configure fetch refspec on bare mirror "${bareMirrorPath}": ${detail}`,
        );
      }

      const initialFetchRes = await runGit(
        params.gitBinary,
        bareMirrorPath,
        [...auth.args, "fetch", "--prune", "origin"],
        gitEnv,
      );
      if (initialFetchRes.exitCode !== 0) {
        const detail = redactSecretStrings(
          initialFetchRes.stderr.trim() || initialFetchRes.stdout.trim(),
          auth.redact,
        );
        throw new Error(
          `Failed to populate remote refs for "${params.attachment.owner}/${params.attachment.name}": ${detail}`,
        );
      }
      return bareMirrorPath;
    }

    await runGit(
      params.gitBinary,
      bareMirrorPath,
      ["config", "remote.origin.url", remoteUrl],
      gitEnv,
    );
    await runGit(
      params.gitBinary,
      bareMirrorPath,
      ["config", "remote.origin.fetch", ORIGIN_FETCH_REFSPEC],
      gitEnv,
    );
    const fetchRes = await runGit(
      params.gitBinary,
      bareMirrorPath,
      [...auth.args, "fetch", "--prune", "origin"],
      gitEnv,
    );
    if (fetchRes.exitCode !== 0) {
      const detail = redactSecretStrings(
        fetchRes.stderr.trim() || fetchRes.stdout.trim(),
        auth.redact,
      );
      throw new Error(
        `Failed to fetch updates for "${params.attachment.owner}/${params.attachment.name}": ${detail}`,
      );
    }

    return bareMirrorPath;
  });
}

async function resolveBaseRepoPath(params: {
  readonly factory: CompiledFactory;
  readonly attachment: RepoAttachment;
  readonly gitBinary: string;
  readonly remoteOptions: RemoteRepoOptions;
}): Promise<{ readonly baseRepoPath: string; readonly isBareMirror: boolean }> {
  if (
    params.attachment.localPath !== undefined &&
    params.attachment.localPath.trim().length > 0
  ) {
    const baseRepoPath = isAbsolute(params.attachment.localPath)
      ? params.attachment.localPath
      : resolve(params.factory.rootDir, params.attachment.localPath);
    return { baseRepoPath, isBareMirror: false };
  }

  const baseRepoPath = await ensureBareMirrorRepo(params);
  return { baseRepoPath, isBareMirror: true };
}

export function resolveBaseRef(
  attachment: RepoAttachment,
  baseRefs?: Readonly<Record<string, string>>,
): string {
  const forgeKey = `${attachment.codeForge}:${attachment.owner}/${attachment.name}`;
  const fullKey = `${attachment.owner}/${attachment.name}`;
  return (
    baseRefs?.[forgeKey] ??
    baseRefs?.[fullKey] ??
    baseRefs?.[attachment.name] ??
    attachment.defaultBranch ??
    "HEAD"
  );
}

async function resolveEffectiveStartPoint(
  gitBinary: string,
  baseRepoPath: string,
  baseRef: string,
  isBareMirror: boolean,
): Promise<string> {
  if (!isBareMirror) {
    return baseRef;
  }

  if (baseRef === "HEAD") {
    const sym = await runGit(gitBinary, baseRepoPath, [
      "symbolic-ref",
      "--short",
      "HEAD",
    ]);
    if (sym.exitCode === 0) {
      const headBranch = sym.stdout.trim();
      if (headBranch.length > 0) {
        const remoteHead = `refs/remotes/origin/${headBranch}`;
        const check = await runGit(gitBinary, baseRepoPath, [
          "show-ref",
          "--verify",
          "--quiet",
          remoteHead,
        ]);
        if (check.exitCode === 0) {
          return remoteHead;
        }
      }
    }
    return baseRef;
  }

  if (!SHA_PATTERN.test(baseRef)) {
    const remoteRef = `refs/remotes/origin/${baseRef}`;
    const check = await runGit(gitBinary, baseRepoPath, [
      "show-ref",
      "--verify",
      "--quiet",
      remoteRef,
    ]);
    if (check.exitCode === 0) {
      return remoteRef;
    }
  }

  return baseRef;
}

function computeRepoCheckoutNames(
  repos: readonly RepoAttachment[],
): ReadonlyMap<RepoAttachment, string> {
  const nameCounts = new Map<string, number>();
  for (const repo of repos) {
    const seg = sanitizePathSegment(repo.name);
    nameCounts.set(seg, (nameCounts.get(seg) ?? 0) + 1);
  }

  const mapping = new Map<RepoAttachment, string>();
  const used = new Set<string>();
  for (const repo of repos) {
    const baseName = sanitizePathSegment(repo.name);
    let candidate =
      (nameCounts.get(baseName) ?? 0) > 1
        ? `${sanitizePathSegment(repo.owner)}__${baseName}`
        : baseName;
    if (used.has(candidate)) {
      let idx = 2;
      while (used.has(`${candidate}-${idx}`)) {
        idx += 1;
      }
      candidate = `${candidate}-${idx}`;
    }
    used.add(candidate);
    mapping.set(repo, candidate);
  }
  return mapping;
}

async function runGit(
  gitBinary: string,
  cwd: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const result = await runProcess(gitBinary, args, { cwd, env, shell: false });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export interface PreparedWorkspace {
  readonly leaseId: string;
  readonly workDir: string;
  readonly repos: readonly ResolvedRepoCheckout[];
  readonly repoMetadata: readonly LeaseRepoMetadata[];
  disposeWorktrees(): Promise<void>;
}

export async function prepareRunnerWorkspace(params: {
  readonly factory: CompiledFactory;
  readonly workItemId: string;
  readonly requiredRepos: readonly RepoAttachment[];
  readonly branchName?: string;
  readonly baseRefs?: Readonly<Record<string, string>>;
  readonly gitBinary?: string;
  readonly remoteOptions?: RemoteRepoOptions;
}): Promise<PreparedWorkspace> {
  const gitBinary = params.gitBinary ?? "git";
  const runnersRoot = getRunnersStateRoot(params.factory.rootDir);
  const leaseId = createLeaseId(params.workItemId);
  const workDir = join(runnersRoot, leaseId);

  await mkdir(workDir, { recursive: true });

  const activeRepos = params.requiredRepos.filter((repo) => repo.deferred !== true);
  const checkoutNames = computeRepoCheckoutNames(activeRepos);
  const resolvedCheckouts: ResolvedRepoCheckout[] = [];
  const repoMetadata: LeaseRepoMetadata[] = [];
  const targetBranch = params.branchName ?? `factory/${params.workItemId}`;
  const remoteOptions = params.remoteOptions ?? {};

  const cleanupCreated = async (): Promise<void> => {
    for (const meta of [...repoMetadata].reverse()) {
      await removeSingleWorktree(gitBinary, meta);
    }
    await rm(workDir, { recursive: true, force: true });
    await rm(getMetadataPath(runnersRoot, leaseId), { force: true });
  };

  try {
    for (const attachment of activeRepos) {
      const { baseRepoPath, isBareMirror } = await resolveBaseRepoPath({
        factory: params.factory,
        attachment,
        gitBinary,
        remoteOptions,
      });
      const dirName = checkoutNames.get(attachment) ?? sanitizePathSegment(attachment.name);
      const checkoutPath = join(workDir, dirName);
      const baseRef = resolveBaseRef(attachment, params.baseRefs);

      const checkout = await withRepoLock(baseRepoPath, async () => {
        const repoCheck = await runGit(gitBinary, baseRepoPath, [
          "rev-parse",
          "--is-inside-work-tree",
          "--is-bare-repository",
        ]);
        const flags = repoCheck.stdout
          .trim()
          .split(/\r?\n/)
          .map((line) => line.trim());
        const isValidRepo =
          repoCheck.exitCode === 0 && (flags[0] === "true" || flags[1] === "true");
        if (!isValidRepo) {
          throw new Error(
            `Base repository "${baseRepoPath}" is not a valid git repository: ${repoCheck.stderr.trim()}`,
          );
        }

        const effectiveStartPoint = await resolveEffectiveStartPoint(
          gitBinary,
          baseRepoPath,
          baseRef,
          isBareMirror || flags[1] === "true",
        );

        const branchRefCheck = await runGit(gitBinary, baseRepoPath, [
          "show-ref",
          "--verify",
          "--quiet",
          `refs/heads/${targetBranch}`,
        ]);

        const worktreeArgs =
          branchRefCheck.exitCode === 0
            ? ["worktree", "add", checkoutPath, targetBranch]
            : ["worktree", "add", "-b", targetBranch, checkoutPath, effectiveStartPoint];

        const addRes = await runGit(gitBinary, baseRepoPath, worktreeArgs);
        if (addRes.exitCode !== 0) {
          throw new Error(
            `Failed to create git worktree for "${attachment.owner}/${attachment.name}" on branch "${targetBranch}": ${addRes.stderr.trim() || addRes.stdout.trim()}`,
          );
        }

        const shaRes = await runGit(gitBinary, checkoutPath, ["rev-parse", "HEAD"]);
        if (shaRes.exitCode !== 0) {
          throw new Error(
            `Failed to resolve commit SHA in worktree "${checkoutPath}": ${shaRes.stderr.trim()}`,
          );
        }

        return {
          attachment,
          checkoutPath,
          branch: targetBranch,
          commitSha: shaRes.stdout.trim(),
        };
      });

      resolvedCheckouts.push(checkout);
      repoMetadata.push({
        baseRepoPath,
        checkoutPath,
        branch: checkout.branch,
      });
    }

    const metadataPayload: LeaseMetadataFile = {
      leaseId,
      createdAtMs: Date.now(),
      workDir,
      repos: repoMetadata,
    };
    await writeFile(
      getMetadataPath(runnersRoot, leaseId),
      JSON.stringify(metadataPayload, null, 2),
      "utf8",
    );
  } catch (err) {
    await cleanupCreated();
    throw err;
  }

  let disposed = false;
  return {
    leaseId,
    workDir,
    repos: resolvedCheckouts,
    repoMetadata,
    async disposeWorktrees(): Promise<void> {
      if (disposed) {
        return;
      }
      disposed = true;
      await cleanupCreated();
    },
  };
}

/**
 * Switches an existing warm lease's worktrees onto the requested target branch and base ref.
 */
export async function rebindWorkspaceBranches(params: {
  readonly factory: CompiledFactory;
  readonly repos: readonly ResolvedRepoCheckout[];
  readonly branchName: string;
  readonly baseRefs?: Readonly<Record<string, string>>;
  readonly gitBinary?: string;
}): Promise<readonly ResolvedRepoCheckout[]> {
  const gitBinary = params.gitBinary ?? "git";
  const updated: ResolvedRepoCheckout[] = [];

  for (const existing of params.repos) {
    const isBareMirror =
      existing.attachment.localPath === undefined ||
      existing.attachment.localPath.trim().length === 0;
    const baseRepoPath = isBareMirror
      ? getBareMirrorPath(params.factory.rootDir, existing.attachment)
      : isAbsolute(existing.attachment.localPath!)
        ? existing.attachment.localPath!
        : resolve(params.factory.rootDir, existing.attachment.localPath!);
    const baseRef = resolveBaseRef(existing.attachment, params.baseRefs);

    const nextCheckout = await withRepoLock(baseRepoPath, async () => {
      const effectiveStartPoint = await resolveEffectiveStartPoint(
        gitBinary,
        baseRepoPath,
        baseRef,
        isBareMirror,
      );

      const checkoutRes = await runGit(gitBinary, existing.checkoutPath, [
        "checkout",
        "-B",
        params.branchName,
        effectiveStartPoint,
      ]);
      if (checkoutRes.exitCode !== 0) {
        throw new Error(
          `Failed to checkout branch "${params.branchName}" in pre-warmed worktree "${existing.checkoutPath}": ${checkoutRes.stderr.trim() || checkoutRes.stdout.trim()}`,
        );
      }

      const shaRes = await runGit(gitBinary, existing.checkoutPath, [
        "rev-parse",
        "HEAD",
      ]);
      if (shaRes.exitCode !== 0) {
        throw new Error(
          `Failed to resolve commit SHA in pre-warmed worktree "${existing.checkoutPath}": ${shaRes.stderr.trim()}`,
        );
      }

      return {
        attachment: existing.attachment,
        checkoutPath: existing.checkoutPath,
        branch: params.branchName,
        commitSha: shaRes.stdout.trim(),
      };
    });

    updated.push(nextCheckout);
  }

  return updated;
}

async function removeSingleWorktree(
  gitBinary: string,
  meta: LeaseRepoMetadata,
): Promise<void> {
  await withRepoLock(meta.baseRepoPath, async () => {
    try {
      await runGit(gitBinary, meta.baseRepoPath, [
        "worktree",
        "remove",
        "--force",
        meta.checkoutPath,
      ]);
      await runGit(gitBinary, meta.baseRepoPath, ["worktree", "prune"]);
    } catch {
      return;
    }
  });
}

async function inferRepoRootsFromWorktreeDir(leaseDir: string): Promise<string[]> {
  const discoveredRoots = new Set<string>();
  let entries: string[] = [];
  try {
    entries = await readdir(leaseDir);
  } catch {
    return [];
  }

  for (const entry of entries) {
    const candidateGit = join(leaseDir, entry, ".git");
    try {
      const content = await readFile(candidateGit, "utf8");
      const match = /^gitdir:\s*(.+)$/im.exec(content);
      if (match?.[1] !== undefined) {
        const gitDirPath = resolve(join(leaseDir, entry), match[1].trim());
        const standardMarker = join(".git", "worktrees");
        const standardIdx = gitDirPath.lastIndexOf(standardMarker);
        if (standardIdx > 0) {
          discoveredRoots.add(gitDirPath.slice(0, standardIdx));
          continue;
        }
        const bareMarker = `${sep}worktrees${sep}`;
        const bareIdx = gitDirPath.lastIndexOf(bareMarker);
        if (bareIdx > 0) {
          discoveredRoots.add(gitDirPath.slice(0, bareIdx));
        }
      }
    } catch {
      continue;
    }
  }
  return [...discoveredRoots];
}

export async function cleanupStaleRunnerStates(params: {
  readonly stateRoots: ReadonlySet<string>;
  readonly maxAgeMs: number;
  readonly gitBinary?: string;
}): Promise<number> {
  const gitBinary = params.gitBinary ?? "git";
  const now = Date.now();
  let cleanedCount = 0;

  for (const rootDir of params.stateRoots) {
    const runnersRoot = getRunnersStateRoot(rootDir);
    let entries: string[];
    try {
      entries = await readdir(runnersRoot);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.startsWith(".meta-") && entry.endsWith(".json")) {
        continue;
      }

      const leaseDir = join(runnersRoot, entry);
      let st;
      try {
        st = await stat(leaseDir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) {
        continue;
      }

      const metaPath = getMetadataPath(runnersRoot, entry);
      let meta: LeaseMetadataFile | undefined;
      try {
        const raw = await readFile(metaPath, "utf8");
        meta = JSON.parse(raw) as LeaseMetadataFile;
      } catch {
        meta = undefined;
      }

      const createdAtMs = meta?.createdAtMs ?? st.mtimeMs;
      const ageMs = now - createdAtMs;
      if (ageMs < params.maxAgeMs) {
        continue;
      }

      if (meta !== undefined) {
        for (const repoMeta of [...meta.repos].reverse()) {
          await removeSingleWorktree(gitBinary, repoMeta);
        }
      } else {
        const inferredRoots = await inferRepoRootsFromWorktreeDir(leaseDir);
        await rm(leaseDir, { recursive: true, force: true });
        for (const baseRepoPath of inferredRoots) {
          await withRepoLock(baseRepoPath, async () => {
            await runGit(gitBinary, baseRepoPath, ["worktree", "prune"]).catch(
              () => undefined,
            );
          });
        }
      }

      await rm(leaseDir, { recursive: true, force: true });
      await rm(metaPath, { force: true });
      cleanedCount += 1;
    }
  }

  return cleanedCount;
}
