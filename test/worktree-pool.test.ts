import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { git } from "../src/git.js";
import { inspectTarget, PreflightError } from "../src/target-repo.js";
import { createWorktreeLeaseManager, removeWorktree, toLongPath } from "../src/worktree.js";
import { buildTargetRepo } from "./kit/target-repo.js";
import { A, B, plan, taskOf, turbo } from "./kit/turbo-run.js";

const scratch = () => realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-wtpool-")));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const registeredWorktrees = (repo: ReturnType<typeof buildTargetRepo>): string[] =>
  repo
    .git("worktree", "list", "--porcelain")
    .split("\n")
    .filter((l) => l.startsWith("worktree "));

const worktreeDirEntries = (repoRoot: string): string[] => {
  const dir = path.join(repoRoot, ".sandcastle", "worktrees");
  return existsSync(dir) ? readdirSync(dir) : [];
};

const gitConfigDirEntries = (repoRoot: string): string[] => {
  const dir = path.join(repoRoot, ".sandcastle", "gitconfigs");
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe("worktree lease manager", () => {
  it("reuses a parked clean worktree with zero leftover branch commits, ignored files, nested ignored repos, or checked-out branches", async () => {
    const repo = buildTargetRepo([A]);
    writeFileSync(path.join(repo.root, ".gitignore"), "*.log\nignored-dir/\nignored-repo/\n");
    writeFileSync(path.join(repo.root, "README.md"), "original\n");
    repo.git("add", ".gitignore", "README.md");
    repo.git("commit", "-q", "-m", "add gitignore and readme");
    const mainSha = repo.git("rev-parse", "main").trim();

    const worktrees = createWorktreeLeaseManager(repo.root);
    try {
      const lease1 = await worktrees.acquire({ branch: "turbo/pool/01-first", baseBranch: "main" });
      expect(worktrees.stats()).toMatchObject({ hits: 0, misses: 1, idle: 0 });

      writeFileSync(path.join(lease1.worktreePath, "task1.txt"), "committed by task 1\n");
      expect((await git(lease1.worktreePath, "add", "task1.txt")).exitCode).toBe(0);
      expect(
        (await git(lease1.worktreePath, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "-q", "-m", "task 1")).exitCode,
      ).toBe(0);

      writeFileSync(path.join(lease1.worktreePath, "debug.log"), "ignored file\n");
      mkdirSync(path.join(lease1.worktreePath, "ignored-dir", "deep"), { recursive: true });
      writeFileSync(path.join(lease1.worktreePath, "ignored-dir", "deep", "file.txt"), "ignored nested\n");
      const nestedRepo = path.join(lease1.worktreePath, "ignored-repo");
      mkdirSync(nestedRepo, { recursive: true });
      expect((await git(nestedRepo, "init", "-q")).exitCode).toBe(0);
      writeFileSync(path.join(nestedRepo, "inner.txt"), "inner repo file\n");

      await lease1.release();
      expect(worktrees.stats()).toMatchObject({ returned: 1, idle: 1 });
      expect(repo.git("worktree", "list", "--porcelain")).not.toContain("branch refs/heads/turbo/pool/01-first");
      expect(repo.git("show", "turbo/pool/01-first:task1.txt")).toBe("committed by task 1\n");

      const lease2 = await worktrees.acquire({ branch: "turbo/pool/02-second", baseBranch: "main" });
      expect(worktrees.stats()).toMatchObject({ hits: 1, misses: 1, idle: 0 });

      expect(existsSync(path.join(lease2.worktreePath, "task1.txt"))).toBe(false);
      expect(existsSync(path.join(lease2.worktreePath, "debug.log"))).toBe(false);
      expect(existsSync(path.join(lease2.worktreePath, "ignored-dir"))).toBe(false);
      expect(existsSync(path.join(lease2.worktreePath, "ignored-repo"))).toBe(false);
      expect(readFileSync(path.join(lease2.worktreePath, "README.md"), "utf8")).toBe("original\n");
      expect((await git(lease2.worktreePath, "status", "--porcelain", "--ignored")).stdout.trim()).toBe("");
      expect((await git(lease2.worktreePath, "symbolic-ref", "--short", "HEAD")).stdout.trim()).toBe("turbo/pool/02-second");
      expect((await git(lease2.worktreePath, "rev-parse", "HEAD")).stdout.trim()).toBe(mainSha);

      await lease2.release();
    } finally {
      await worktrees.close();
    }

    expect(worktrees.stats().idle).toBe(0);
    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
    expect(gitConfigDirEntries(repo.root)).toEqual([]);
  });

  it("resets a reused worktree cleanly across different base branches", async () => {
    const repo = buildTargetRepo([A]);
    const worktrees = createWorktreeLeaseManager(repo.root);

    try {
      const lease1 = await worktrees.acquire({ branch: "turbo/pool/01-alpha", baseBranch: "main" });
      writeFileSync(path.join(lease1.worktreePath, "alpha.txt"), "alpha\n");
      await git(lease1.worktreePath, "add", "alpha.txt");
      await git(lease1.worktreePath, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "-q", "-m", "alpha");
      await lease1.release();

      const lease2 = await worktrees.acquire({ branch: "turbo/pool/02-beta", baseBranch: "turbo/pool/01-alpha" });
      expect(worktrees.stats().hits).toBe(1);
      expect(readFileSync(path.join(lease2.worktreePath, "alpha.txt"), "utf8")).toBe("alpha\n");
      writeFileSync(path.join(lease2.worktreePath, "beta.txt"), "beta\n");
      await git(lease2.worktreePath, "add", "beta.txt");
      await git(lease2.worktreePath, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "-q", "-m", "beta");
      await lease2.release();

      const lease3 = await worktrees.acquire({ branch: "turbo/pool/03-gamma", baseBranch: "main" });
      expect(worktrees.stats().hits).toBe(2);
      expect(existsSync(path.join(lease3.worktreePath, "alpha.txt"))).toBe(false);
      expect(existsSync(path.join(lease3.worktreePath, "beta.txt"))).toBe(false);
      expect((await git(lease3.worktreePath, "status", "--porcelain", "--ignored")).stdout.trim()).toBe("");
      await lease3.release();
    } finally {
      await worktrees.close();
    }

    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
  });

  it("preserves a dirty worktree on release while still allocating fresh worktrees for subsequent leases", async () => {
    const repo = buildTargetRepo([A]);
    writeFileSync(path.join(repo.root, "README.md"), "original\n");
    repo.git("add", "README.md");
    repo.git("commit", "-q", "-m", "add readme");

    const worktrees = createWorktreeLeaseManager(repo.root);
    let dirtyPath = "";
    try {
      const lease1 = await worktrees.acquire({ branch: "turbo/pool/01-dirty", baseBranch: "main" });
      dirtyPath = lease1.worktreePath;
      writeFileSync(path.join(dirtyPath, "README.md"), "uncommitted tracked edit\n");
      writeFileSync(path.join(dirtyPath, "wip.txt"), "uncommitted untracked file\n");

      await lease1.release();
      expect(worktrees.stats()).toMatchObject({ hits: 0, misses: 1, returned: 0, idle: 0 });
      expect(existsSync(dirtyPath)).toBe(true);
      expect(readFileSync(path.join(dirtyPath, "README.md"), "utf8")).toBe("uncommitted tracked edit\n");
      expect(readFileSync(path.join(dirtyPath, "wip.txt"), "utf8")).toBe("uncommitted untracked file\n");
      expect(gitConfigDirEntries(repo.root)).toEqual([]);

      const lease2 = await worktrees.acquire({ branch: "turbo/pool/02-clean", baseBranch: "main" });
      expect(worktrees.stats()).toMatchObject({ hits: 0, misses: 2, returned: 0, idle: 0 });
      expect(readFileSync(path.join(lease2.worktreePath, "README.md"), "utf8")).toBe("original\n");
      expect(existsSync(path.join(lease2.worktreePath, "wip.txt"))).toBe(false);
      await lease2.release();
      expect(worktrees.stats()).toMatchObject({ returned: 1, idle: 1 });
    } finally {
      await worktrees.close();
    }

    expect(worktrees.stats().idle).toBe(0);
    expect(existsSync(dirtyPath)).toBe(true);
    expect(readFileSync(path.join(dirtyPath, "wip.txt"), "utf8")).toBe("uncommitted untracked file\n");
    expect(worktreeDirEntries(repo.root)).toEqual([path.basename(dirtyPath)]);
    expect(gitConfigDirEntries(repo.root)).toEqual([]);
  });

  it("deletes throwaway branches on clean release while reusing the parked slot, and preserves dirty throwaway worktrees consistently", async () => {
    const repo = buildTargetRepo([A]);
    const worktrees = createWorktreeLeaseManager(repo.root);
    let dirtyThrowaway = "";

    try {
      const cleanLease = await worktrees.acquire({
        branch: "turbo-orchestrator/clean-run",
        baseBranch: "main",
        deleteBranchOnRelease: true,
      });
      await cleanLease.release();

      expect(repo.git("branch", "--list", "turbo-orchestrator/clean-run").trim()).toBe("");
      expect(worktrees.stats()).toMatchObject({ misses: 1, returned: 1, idle: 1 });

      const reusedLease = await worktrees.acquire({
        branch: "turbo-orchestrator/dirty-run",
        baseBranch: "main",
        deleteBranchOnRelease: true,
      });
      dirtyThrowaway = reusedLease.worktreePath;
      expect(worktrees.stats()).toMatchObject({ hits: 1, misses: 1, idle: 0 });
      writeFileSync(path.join(dirtyThrowaway, "unexpected.txt"), "dirty\n");
      await reusedLease.release();

      expect(existsSync(dirtyThrowaway)).toBe(true);
      expect(readFileSync(path.join(dirtyThrowaway, "unexpected.txt"), "utf8")).toBe("dirty\n");
      expect(worktrees.stats().idle).toBe(0);
    } finally {
      await worktrees.close();
    }

    expect(existsSync(dirtyThrowaway)).toBe(true);
    expect(gitConfigDirEntries(repo.root)).toEqual([]);
  });

  it("discards a broken parked slot and falls back to creating a fresh worktree without touching the main repo", async () => {
    const repo = buildTargetRepo([A]);
    const mainUntracked = path.join(repo.root, "keep-me-in-main.txt");
    writeFileSync(mainUntracked, "precious\n");

    const worktrees = createWorktreeLeaseManager(repo.root);
    try {
      const lease1 = await worktrees.acquire({ branch: "turbo/pool/01-ok", baseBranch: "main" });
      await lease1.release();

      const [slotName] = worktreeDirEntries(repo.root);
      expect(slotName).toMatch(/^__pool-/);
      rmSync(path.join(repo.root, ".sandcastle", "worktrees", slotName!, ".git"), { force: true });

      const lease2 = await worktrees.acquire({ branch: "turbo/pool/02-fallback", baseBranch: "main" });
      expect(worktrees.stats()).toMatchObject({ hits: 0, misses: 2, discarded: 1 });
      expect((await git(lease2.worktreePath, "symbolic-ref", "--short", "HEAD")).stdout.trim()).toBe("turbo/pool/02-fallback");
      expect(repo.git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
      expect(readFileSync(mainUntracked, "utf8")).toBe("precious\n");
      await lease2.release();
    } finally {
      await worktrees.close();
    }

    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
  });

  it("cleans and deletes worktrees containing Windows long paths beyond 260 characters", async () => {
    const repo = buildTargetRepo([A]);
    writeFileSync(path.join(repo.root, ".gitignore"), "untracked-long-file.txt\n");
    const deepSegments = Array.from({ length: 12 }, (_, i) => `long-segment-${String(i).padStart(2, "0")}-abcdefghijklmnop`);
    const trackedRel = path.posix.join(...deepSegments, "tracked-long-file.txt");
    const ignoredRel = path.join(...deepSegments, "untracked-long-file.txt");

    const trackedAbs = path.join(repo.root, ...deepSegments, "tracked-long-file.txt");
    expect(trackedAbs.length).toBeGreaterThan(260);
    mkdirSync(toLongPath(path.dirname(trackedAbs)), { recursive: true });
    writeFileSync(toLongPath(trackedAbs), "deep tracked content\n");
    repo.git("-c", "core.longpaths=true", "add", ".gitignore", trackedRel);
    repo.git("-c", "core.longpaths=true", "commit", "-q", "-m", "add deep tracked file");

    let wt1Path = "";
    let wt2Path = "";
    const worktrees = createWorktreeLeaseManager(repo.root);
    try {
      const lease1 = await worktrees.acquire({ branch: "turbo/pool/01-long", baseBranch: "main" });
      wt1Path = lease1.worktreePath;
      const deepIgnored = path.join(wt1Path, ignoredRel);
      expect(deepIgnored.length).toBeGreaterThan(280);
      mkdirSync(toLongPath(path.dirname(deepIgnored)), { recursive: true });
      writeFileSync(toLongPath(deepIgnored), "deep ignored content\n");

      await lease1.release();

      const lease2 = await worktrees.acquire({ branch: "turbo/pool/02-long", baseBranch: "main" });
      wt2Path = lease2.worktreePath;
      expect(worktrees.stats().hits).toBe(1);
      expect(existsSync(toLongPath(path.join(wt2Path, ignoredRel)))).toBe(false);
      expect(readFileSync(toLongPath(path.join(wt2Path, ...deepSegments, "tracked-long-file.txt")), "utf8")).toBe("deep tracked content\n");

      await lease2.release();
    } finally {
      await worktrees.close();
    }

    expect(existsSync(toLongPath(wt1Path))).toBe(false);
    expect(existsSync(toLongPath(wt2Path))).toBe(false);
    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);

    const standalone = path.join(repo.root, ".sandcastle", "worktrees", "turbo-pool-03-standalone");
    repo.git("-c", "core.longpaths=true", "worktree", "add", "-b", "turbo/pool/03-standalone", standalone, "main");
    await removeWorktree(repo.root, standalone);
    expect(existsSync(toLongPath(standalone))).toBe(false);
    expect(registeredWorktrees(repo)).toHaveLength(1);
  });

  it("sets fallback git identity in the sandbox gitconfig and removes the config file on release", async () => {
    const repo = buildTargetRepo([A]);
    const emptyConfig = path.join(scratch(), "empty.gitconfig");
    writeFileSync(emptyConfig, "");
    const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = emptyConfig;

    const worktrees = createWorktreeLeaseManager(repo.root);
    try {
      const lease = await worktrees.acquire({ branch: "turbo/pool/01-identity", baseBranch: "main" });
      try {
        expect((await lease.sandbox.exec("git config user.name")).stdout.trim()).toBe("Turbo");
        expect((await lease.sandbox.exec("git config user.email")).stdout.trim()).toBe("turbo@localhost");
        expect(gitConfigDirEntries(repo.root)).toHaveLength(1);
      } finally {
        await lease.release();
      }
      expect(gitConfigDirEntries(repo.root)).toEqual([]);
    } finally {
      await worktrees.close();
      if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    }
  });

  it("rejects a corrupt HEAD ref in inspectTarget instead of trusting raw .git/HEAD existence", async () => {
    const repo = buildTargetRepo([A]);
    const refFile = path.join(repo.root, ".git", "refs", "heads", "main");
    writeFileSync(refFile, "0000000000000000000000000000000000000000\n", "utf8");
    await expect(inspectTarget(repo.root)).rejects.toThrow(PreflightError);
  });

  it("serializes concurrent lease acquisitions and releases safely", async () => {
    const repo = buildTargetRepo([A]);
    const worktrees = createWorktreeLeaseManager(repo.root);

    try {
      const leases = await Promise.all([
        worktrees.acquire({ branch: "turbo/pool/01-par", baseBranch: "main" }),
        worktrees.acquire({ branch: "turbo/pool/02-par", baseBranch: "main" }),
        worktrees.acquire({ branch: "turbo/pool/03-par", baseBranch: "main" }),
      ]);
      expect(new Set(leases.map((l) => l.worktreePath)).size).toBe(3);
      expect(worktrees.stats()).toMatchObject({ hits: 0, misses: 3, idle: 0 });

      await Promise.all(leases.map((l) => l.release()));
      expect(worktrees.stats()).toMatchObject({ returned: 3, idle: 3 });
    } finally {
      await worktrees.close();
    }

    expect(worktrees.stats().idle).toBe(0);
    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
    expect(gitConfigDirEntries(repo.root)).toEqual([]);
  });
});

describe("worktree lease end-to-end in runTurbo", () => {
  it("reuses the pooled worktree across sequential batches in runTurbo and leaves no processes or worktrees behind", async () => {
    const repo = buildTargetRepo([A, B]);
    const pidsTo = path.join(scratch(), "pids.json");

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha"], ["demo/02-beta"]) },
      implementer: (call) =>
        taskOf(call) === "Alpha"
          ? { hang: { pidsTo } }
          : { writes: { "beta.txt": "clean\n" } },
      idleTimeoutSeconds: 3,
      realWorktree: true,
    });

    expect(r.results.map((x) => [x.task.id, x.outcome])).toEqual([
      ["demo/01-alpha", "ready-for-human"],
      ["demo/02-beta", "handed-off"],
    ]);
    expect(repo.git("show", "turbo/demo/02-beta:beta.txt")).toBe("clean\n");
    const pids: number[] = JSON.parse(readFileSync(pidsTo, "utf8"));
    expect(pids).toHaveLength(2);
    const deadline = Date.now() + 10_000;
    while (pids.some(alive) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 200));
    expect(pids.map(alive)).toEqual([false, false]);

    expect(r.worktreePool).toBeDefined();
    expect(r.worktreePool!.hits).toBeGreaterThanOrEqual(1);
    expect(r.worktreePool!.idle).toBe(0);
    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
    expect(gitConfigDirEntries(repo.root)).toEqual([]);
  });

  it("reuses one worktree across orchestrator and two sequential clean batches in runTurbo", async () => {
    const repo = buildTargetRepo([A, { ...B, blockedBy: "01" }]);

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha"], ["demo/02-beta"]) },
      implementer: (call) => ({ writes: { [`${taskOf(call).toLowerCase()}.txt`]: "ok\n" } }),
      realWorktree: "pool-only",
    });

    expect(r.exitCode).toBe(0);
    expect(r.worktreePool).toBeDefined();
    expect(r.worktreePool!.misses).toBe(1);
    expect(r.worktreePool!.hits).toBe(2);
    expect(r.worktreePool!.idle).toBe(0);
    expect(repo.git("branch", "--list")).not.toContain("orchestrator");
    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
    expect(gitConfigDirEntries(repo.root)).toEqual([]);
  });

  it("preserves a failed task's dirty worktree in runTurbo while a later clean batch still runs and cleans up", async () => {
    const repo = buildTargetRepo([A, B]);

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha"], ["demo/02-beta"]) },
      implementer: (call) =>
        taskOf(call) === "Alpha"
          ? { writes: { "alpha-wip.txt": "unsaved\n" } as Record<string, string>, commit: false }
          : { writes: { "beta.txt": "done\n" } as Record<string, string> },
      realWorktree: "pool-only",
    });

    expect(r.exitCode).toBe(2);
    expect(r.results.map((x) => [x.task.id, x.outcome])).toEqual([
      ["demo/01-alpha", "ready-for-human"],
      ["demo/02-beta", "handed-off"],
    ]);
    const preserved = path.join(repo.root, ".sandcastle", "worktrees", "turbo-demo-01-alpha");
    expect(existsSync(preserved)).toBe(true);
    expect(readFileSync(path.join(preserved, "alpha-wip.txt"), "utf8")).toBe("unsaved\n");
    expect(repo.git("show", "turbo/demo/02-beta:beta.txt")).toBe("done\n");
    expect(r.worktreePool).toMatchObject({ misses: 2, hits: 1, idle: 0 });
    expect(worktreeDirEntries(repo.root)).toEqual(["turbo-demo-01-alpha"]);
    expect(gitConfigDirEntries(repo.root)).toEqual([]);
  });

  it("isolates worktree pool stats across separate Turbo runs without global state", async () => {
    const repo1 = buildTargetRepo([A]);
    const repo2 = buildTargetRepo([A, B]);

    const r1 = await turbo(repo1, { implementer: { writes: { "alpha.txt": "1\n" } }, realWorktree: "pool-only" });
    const r2 = await turbo(repo2, {
      orchestrator: { say: plan(["demo/01-alpha", "demo/02-beta"]) },
      implementer: (call) => ({ writes: { [`${taskOf(call).toLowerCase()}.txt`]: "2\n" } }),
      realWorktree: "pool-only",
    });

    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);
    expect(r1.worktreePool).toMatchObject({ misses: 1, hits: 0, idle: 0 });
    expect(r2.worktreePool).toMatchObject({ misses: 2, hits: 1, idle: 0 });
    expect(worktreeDirEntries(repo1.root)).toEqual([]);
    expect(worktreeDirEntries(repo2.root)).toEqual([]);
  });
});
