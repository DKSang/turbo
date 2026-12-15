import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtempSync, realpathSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { git } from "../src/git.js";
import { withRepoLock } from "../src/lock.js";
import {
  destroyWorktree,
  prepareWorktree,
  removeWorktree,
  toLongPath,
  withWorktreePool,
  worktreePoolStats,
} from "../src/worktree.js";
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

describe("reusable worktree pool", () => {
  it("reuses a parked worktree with zero leftover tracked edits, untracked files, ignored files, nested repos, or checked-out branches", async () => {
    const repo = buildTargetRepo([A]);
    writeFileSync(path.join(repo.root, ".gitignore"), "*.log\n");
    writeFileSync(path.join(repo.root, "README.md"), "original\n");
    repo.git("add", ".gitignore", "README.md");
    repo.git("commit", "-q", "-m", "add gitignore and readme");
    const mainSha = repo.git("rev-parse", "main").trim();

    await withWorktreePool(repo.root, async () => {
      const wt1 = await withRepoLock(repo.root, () => prepareWorktree(repo.root, "turbo/pool/01-first", "main"));
      expect(worktreePoolStats(repo.root)).toMatchObject({ hits: 0, misses: 1, idle: 0 });

      writeFileSync(path.join(wt1, "task1.txt"), "committed by task 1\n");
      expect((await git(wt1, "add", "task1.txt")).exitCode).toBe(0);
      expect((await git(wt1, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "-q", "-m", "task 1")).exitCode).toBe(0);

      writeFileSync(path.join(wt1, "README.md"), "dirty tracked edit\n");
      writeFileSync(path.join(wt1, "untracked.txt"), "leftover untracked\n");
      mkdirSync(path.join(wt1, "nested", "dir"), { recursive: true });
      writeFileSync(path.join(wt1, "nested", "dir", "file.txt"), "nested untracked\n");
      writeFileSync(path.join(wt1, "debug.log"), "ignored file\n");

      const nestedRepo = path.join(wt1, "nested-repo");
      mkdirSync(nestedRepo, { recursive: true });
      expect((await git(nestedRepo, "init", "-q")).exitCode).toBe(0);
      writeFileSync(path.join(nestedRepo, "inner.txt"), "inner repo file\n");

      await withRepoLock(repo.root, () => removeWorktree(repo.root, wt1));
      expect(worktreePoolStats(repo.root)).toMatchObject({ returned: 1, idle: 1 });
      expect(repo.git("worktree", "list", "--porcelain")).not.toContain("branch refs/heads/turbo/pool/01-first");
      expect(repo.git("show", "turbo/pool/01-first:task1.txt")).toBe("committed by task 1\n");

      const wt2 = await withRepoLock(repo.root, () => prepareWorktree(repo.root, "turbo/pool/02-second", "main"));
      expect(worktreePoolStats(repo.root)).toMatchObject({ hits: 1, misses: 1, idle: 0 });

      expect(existsSync(path.join(wt2, "task1.txt"))).toBe(false);
      expect(existsSync(path.join(wt2, "untracked.txt"))).toBe(false);
      expect(existsSync(path.join(wt2, "nested"))).toBe(false);
      expect(existsSync(path.join(wt2, "debug.log"))).toBe(false);
      expect(existsSync(path.join(wt2, "nested-repo"))).toBe(false);
      expect(readFileSync(path.join(wt2, "README.md"), "utf8")).toBe("original\n");
      expect((await git(wt2, "status", "--porcelain", "--ignored")).stdout.trim()).toBe("");
      expect((await git(wt2, "symbolic-ref", "--short", "HEAD")).stdout.trim()).toBe("turbo/pool/02-second");
      expect((await git(wt2, "rev-parse", "HEAD")).stdout.trim()).toBe(mainSha);

      await withRepoLock(repo.root, () => removeWorktree(repo.root, wt2));
    });

    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
    expect(gitConfigDirEntries(repo.root)).toEqual([]);
  });

  it("resets a reused worktree cleanly across different base branches", async () => {
    const repo = buildTargetRepo([A]);

    await withWorktreePool(repo.root, async () => {
      const wt1 = await withRepoLock(repo.root, () => prepareWorktree(repo.root, "turbo/pool/01-alpha", "main"));
      writeFileSync(path.join(wt1, "alpha.txt"), "alpha\n");
      await git(wt1, "add", "alpha.txt");
      await git(wt1, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "-q", "-m", "alpha");
      await withRepoLock(repo.root, () => removeWorktree(repo.root, wt1));

      const wt2 = await withRepoLock(repo.root, () => prepareWorktree(repo.root, "turbo/pool/02-beta", "turbo/pool/01-alpha"));
      expect(worktreePoolStats(repo.root)?.hits).toBe(1);
      expect(readFileSync(path.join(wt2, "alpha.txt"), "utf8")).toBe("alpha\n");
      writeFileSync(path.join(wt2, "beta.txt"), "beta\n");
      await git(wt2, "add", "beta.txt");
      await git(wt2, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "-q", "-m", "beta");
      await withRepoLock(repo.root, () => removeWorktree(repo.root, wt2));

      const wt3 = await withRepoLock(repo.root, () => prepareWorktree(repo.root, "turbo/pool/03-gamma", "main"));
      expect(worktreePoolStats(repo.root)?.hits).toBe(2);
      expect(existsSync(path.join(wt3, "alpha.txt"))).toBe(false);
      expect(existsSync(path.join(wt3, "beta.txt"))).toBe(false);
      expect((await git(wt3, "status", "--porcelain", "--ignored")).stdout.trim()).toBe("");
      await withRepoLock(repo.root, () => removeWorktree(repo.root, wt3));
    });

    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
  });

  it("discards a broken parked slot and falls back to creating a fresh worktree without touching the main repo", async () => {
    const repo = buildTargetRepo([A]);
    const mainUntracked = path.join(repo.root, "keep-me-in-main.txt");
    writeFileSync(mainUntracked, "precious\n");

    await withWorktreePool(repo.root, async () => {
      const wt1 = await withRepoLock(repo.root, () => prepareWorktree(repo.root, "turbo/pool/01-ok", "main"));
      await withRepoLock(repo.root, () => removeWorktree(repo.root, wt1));

      const [slotName] = worktreeDirEntries(repo.root);
      expect(slotName).toMatch(/^__pool-/);
      rmSync(path.join(repo.root, ".sandcastle", "worktrees", slotName!, ".git"), { force: true });

      const wt2 = await withRepoLock(repo.root, () => prepareWorktree(repo.root, "turbo/pool/02-fallback", "main"));
      expect(worktreePoolStats(repo.root)).toMatchObject({ hits: 0, misses: 2, discarded: 1 });
      expect((await git(wt2, "symbolic-ref", "--short", "HEAD")).stdout.trim()).toBe("turbo/pool/02-fallback");
      expect(repo.git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
      expect(readFileSync(mainUntracked, "utf8")).toBe("precious\n");
      await withRepoLock(repo.root, () => removeWorktree(repo.root, wt2));
    });

    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
  });

  it("cleans and deletes worktrees containing Windows long paths beyond 260 characters", async () => {
    const repo = buildTargetRepo([A]);
    const deepSegments = Array.from({ length: 12 }, (_, i) => `long-segment-${String(i).padStart(2, "0")}-abcdefghijklmnop`);
    const trackedRel = path.posix.join(...deepSegments, "tracked-long-file.txt");
    const untrackedRel = path.join(...deepSegments, "untracked-long-file.txt");

    const trackedAbs = path.join(repo.root, ...deepSegments, "tracked-long-file.txt");
    expect(trackedAbs.length).toBeGreaterThan(260);
    mkdirSync(toLongPath(path.dirname(trackedAbs)), { recursive: true });
    writeFileSync(toLongPath(trackedAbs), "deep tracked content\n");
    repo.git("-c", "core.longpaths=true", "add", trackedRel);
    repo.git("-c", "core.longpaths=true", "commit", "-q", "-m", "add deep tracked file");

    let wt1Path = "";
    let wt2Path = "";
    await withWorktreePool(repo.root, async () => {
      wt1Path = await withRepoLock(repo.root, () => prepareWorktree(repo.root, "turbo/pool/01-long", "main"));
      const deepUntracked = path.join(wt1Path, untrackedRel);
      expect(deepUntracked.length).toBeGreaterThan(280);
      mkdirSync(toLongPath(path.dirname(deepUntracked)), { recursive: true });
      writeFileSync(toLongPath(deepUntracked), "deep untracked content\n");

      await withRepoLock(repo.root, () => removeWorktree(repo.root, wt1Path));

      wt2Path = await withRepoLock(repo.root, () => prepareWorktree(repo.root, "turbo/pool/02-long", "main"));
      expect(worktreePoolStats(repo.root)?.hits).toBe(1);
      expect(existsSync(toLongPath(path.join(wt2Path, untrackedRel)))).toBe(false);
      expect(readFileSync(toLongPath(path.join(wt2Path, ...deepSegments, "tracked-long-file.txt")), "utf8")).toBe("deep tracked content\n");

      await withRepoLock(repo.root, () => removeWorktree(repo.root, wt2Path));
    });

    expect(existsSync(toLongPath(wt1Path))).toBe(false);
    expect(existsSync(toLongPath(wt2Path))).toBe(false);
    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);

    const standalone = await withRepoLock(repo.root, () => prepareWorktree(repo.root, "turbo/pool/03-standalone", "main"));
    await withRepoLock(repo.root, () => destroyWorktree(repo.root, standalone));
    expect(existsSync(toLongPath(standalone))).toBe(false);
    expect(registeredWorktrees(repo)).toHaveLength(1);
  });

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

    const stats = worktreePoolStats(repo.root);
    expect(stats).toBeDefined();
    expect(stats!.hits).toBeGreaterThanOrEqual(1);
    expect(stats!.idle).toBe(0);
    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
    expect(gitConfigDirEntries(repo.root)).toEqual([]);
  });

  it("reuses one worktree across orchestrator and two sequential clean batches in runTurbo", async () => {
    const repo = buildTargetRepo([A, { ...B, blockedBy: "01" }]);

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha"], ["demo/02-beta"]) },
      implementer: (call) => ({ writes: { [`${taskOf(call).toLowerCase()}.txt`]: "ok\n" } }),
    });

    expect(r.exitCode).toBe(0);
    const stats = worktreePoolStats(repo.root);
    expect(stats).toBeDefined();
    expect(stats!.misses).toBe(1);
    expect(stats!.hits).toBe(2);
    expect(stats!.idle).toBe(0);
    expect(registeredWorktrees(repo)).toHaveLength(1);
    expect(worktreeDirEntries(repo.root)).toEqual([]);
    expect(gitConfigDirEntries(repo.root)).toEqual([]);
  });
});
