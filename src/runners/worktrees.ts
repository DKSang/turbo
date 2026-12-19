import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type {
  CompiledFactory,
  RepoAttachment,
  ResolvedRepoCheckout,
} from "../contracts/index.js";
import { runProcess } from "./process.js";

const repoMutexChains = new Map<string, Promise<void>>();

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

function resolveBaseRepoPath(factory: CompiledFactory, attachment: RepoAttachment): string {
  if (attachment.localPath !== undefined && attachment.localPath.trim().length > 0) {
    return isAbsolute(attachment.localPath)
      ? attachment.localPath
      : resolve(factory.rootDir, attachment.localPath);
  }
  throw new Error(
    `Repository "${attachment.owner}/${attachment.name}" cannot be checked out without localPath.`,
  );
}

function resolveBaseRef(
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
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const result = await runProcess(gitBinary, args, { cwd, shell: false });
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

  const cleanupCreated = async (): Promise<void> => {
    for (const meta of [...repoMetadata].reverse()) {
      await removeSingleWorktree(gitBinary, meta);
    }
    await rm(workDir, { recursive: true, force: true });
    await rm(getMetadataPath(runnersRoot, leaseId), { force: true });
  };

  try {
    for (const attachment of activeRepos) {
      const baseRepoPath = resolveBaseRepoPath(params.factory, attachment);
      const dirName = checkoutNames.get(attachment) ?? sanitizePathSegment(attachment.name);
      const checkoutPath = join(workDir, dirName);
      const baseRef = resolveBaseRef(attachment, params.baseRefs);

      const checkout = await withRepoLock(baseRepoPath, async () => {
        const repoCheck = await runGit(gitBinary, baseRepoPath, [
          "rev-parse",
          "--is-inside-work-tree",
        ]);
        if (repoCheck.exitCode !== 0) {
          throw new Error(
            `Base repository "${baseRepoPath}" is not a valid git repository: ${repoCheck.stderr.trim()}`,
          );
        }

        const branchRefCheck = await runGit(gitBinary, baseRepoPath, [
          "show-ref",
          "--verify",
          "--quiet",
          `refs/heads/${targetBranch}`,
        ]);

        const worktreeArgs =
          branchRefCheck.exitCode === 0
            ? ["worktree", "add", checkoutPath, targetBranch]
            : ["worktree", "add", "-b", targetBranch, checkoutPath, baseRef];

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
        const marker = `${join(".git", "worktrees")}`;
        const idx = gitDirPath.lastIndexOf(marker);
        if (idx > 0) {
          discoveredRoots.add(gitDirPath.slice(0, idx));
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
