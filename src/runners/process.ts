import { spawn } from "node:child_process";
import type {
  ExecResult,
  SpawnStreamHandle,
  SpawnStreamRequest,
} from "../contracts/index.js";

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
  readonly stdinPayload?: string;
}

export function runProcess(
  command: string,
  args: readonly string[],
  options: RunProcessOptions = {},
): Promise<ExecResult> {
  const startedAt = Date.now();
  const isWindows = process.platform === "win32";
  const useShell = options.shell === true;
  const hasStdin = options.stdinPayload !== undefined;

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
      stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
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

    if (hasStdin && child.stdin !== null) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.stdinPayload, "utf8");
    }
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

export function resolveSpawnInvocation(
  command: string,
  args: readonly string[],
): {
  readonly command: string;
  readonly spawnArgs: readonly string[];
  readonly shell: boolean;
} {
  if (/\.(mjs|js|cjs)$/i.test(command)) {
    return {
      command: process.execPath,
      spawnArgs: [command, ...args],
      shell: false,
    };
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    return {
      command,
      spawnArgs: args,
      shell: true,
    };
  }
  return {
    command,
    spawnArgs: args,
    shell: false,
  };
}

export interface SpawnStreamProcessOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly onExitCleanup?: () => Promise<void> | void;
}

export async function spawnStreamProcess(
  req: SpawnStreamRequest,
  options: SpawnStreamProcessOptions = {},
): Promise<SpawnStreamHandle> {
  const isWindows = process.platform === "win32";
  const invocation = resolveSpawnInvocation(req.command, req.args);
  let child;
  try {
    child = spawn(invocation.command, [...invocation.spawnArgs], {
      cwd: options.cwd ?? req.cwd,
      env: options.env ?? req.env,
      shell: invocation.shell,
      detached: !isWindows,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    await options.onExitCleanup?.();
    throw err;
  }

  if (child.stdout === null || child.stderr === null) {
    killProcessTree(child.pid);
    await options.onExitCleanup?.();
    throw new Error(`Failed to open stdout/stderr streams for "${req.command}".`);
  }

  type WaitOutcome = {
    readonly exitCode: number;
    readonly signal?: string | null;
  };
  let settled = false;
  let outcome: WaitOutcome | undefined;
  let spawnError: Error | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const waiters: Array<{
    readonly resolve: (value: WaitOutcome) => void;
    readonly reject: (reason: Error) => void;
  }> = [];

  const runCleanupOnce = (): Promise<void> => {
    if (cleanupPromise === undefined) {
      cleanupPromise = Promise.resolve(options.onExitCleanup?.()).catch(() => undefined);
    }
    return cleanupPromise;
  };

  const settleOutcome = (nextOutcome: WaitOutcome | undefined, err: Error | undefined): void => {
    if (settled) {
      return;
    }
    settled = true;
    void runCleanupOnce().then(() => {
      if (err !== undefined) {
        spawnError = err;
        while (waiters.length > 0) {
          waiters.shift()?.reject(err);
        }
      } else if (nextOutcome !== undefined) {
        outcome = nextOutcome;
        while (waiters.length > 0) {
          waiters.shift()?.resolve(nextOutcome);
        }
      }
    });
  };

  child.on("error", (err) => {
    settleOutcome(undefined, err);
  });

  child.on("close", (code, signal) => {
    settleOutcome(
      {
        exitCode: code ?? (signal !== null ? 1 : 0),
        signal,
      },
      undefined,
    );
  });

  if (child.stdin !== null) {
    child.stdin.on("error", () => undefined);
    if (req.stdinPayload !== undefined) {
      child.stdin.end(req.stdinPayload, "utf8");
    }
  }

  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill(): void {
      killProcessTree(child.pid);
    },
    wait(): Promise<WaitOutcome> {
      if (spawnError !== undefined) {
        return Promise.reject(spawnError);
      }
      if (outcome !== undefined) {
        return Promise.resolve(outcome);
      }
      return new Promise<WaitOutcome>((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
  };
}
