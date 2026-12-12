import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitResult {
  stdout: string;
  exitCode: number;
}

/** Run git in `cwd`. Non-zero exit resolves with the exit code; only a failure to spawn rejects. */
export async function git(cwd: string, ...args: string[]): Promise<GitResult> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return { stdout, exitCode: 0 };
  } catch (e) {
    const err = e as { code?: unknown; stdout?: string };
    if (typeof err.code === "number") return { stdout: err.stdout ?? "", exitCode: err.code };
    throw e;
  }
}
