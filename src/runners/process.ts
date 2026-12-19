import { spawn } from "node:child_process";
import type { ExecResult } from "../contracts/index.js";

export function killProcessTree(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        return;
      }
    }
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      return;
    }
  }
}

export interface RunProcessOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly shell?: boolean;
}

export function runProcess(
  command: string,
  args: readonly string[],
  options: RunProcessOptions = {},
): Promise<ExecResult> {
  const startedAt = Date.now();
  const isWindows = process.platform === "win32";
  const useShell = options.shell === true;

  return new Promise<ExecResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let killFollowupHandle: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: useShell,
      detached: !isWindows,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finalize = (exitCode: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (killFollowupHandle !== undefined) {
        clearTimeout(killFollowupHandle);
      }
      resolve({
        exitCode,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid);
        killFollowupHandle = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finalize(124);
        }, 1500);
      }, options.timeoutMs);
    }

    child.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (killFollowupHandle !== undefined) {
        clearTimeout(killFollowupHandle);
      }
      reject(err);
    });

    child.on("close", (code) => {
      const normalizedCode = code ?? (timedOut ? 124 : 1);
      finalize(normalizedCode);
    });
  });
}

export function execShellCommand(
  command: string,
  options: Omit<RunProcessOptions, "shell"> = {},
): Promise<ExecResult> {
  return runProcess(command, [], {
    ...options,
    shell: true,
  });
}
