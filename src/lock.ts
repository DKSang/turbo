/** Runs the functions given to one key one after another, in call order. Different keys do not wait for each other. */
const tails = new Map<string, Promise<unknown>>();

/**
 * Tasks share the target repo's `.git`. Creating and removing worktrees take git's own locks (`config.lock`,
 * `worktrees/`, `packed-refs.lock`), and two of them at once can fail with "could not lock". They go through here.
 */
export function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const run = (tails.get(repoRoot) ?? Promise.resolve()).then(fn, fn);
  tails.set(repoRoot, run.catch(() => {}));
  return run;
}
