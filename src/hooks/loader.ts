import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  CompiledFactory,
  CompiledHookSource,
  CompiledWorker,
  HookEventType,
  HookOnAskPolicy,
  RepoAttachment,
  RepoRef,
  ResolvedRepoCheckout,
} from "../contracts/index.js";
import type {
  LoadedHookCommand,
  LoadedHookSourceRecord,
  PendingDeferredHookSource,
} from "./types.js";

const CURSOR_EVENT_ALIASES: Readonly<Record<string, HookEventType>> = {
  pretooluse: "PreToolUse",
  posttooluse: "PostToolUse",
  beforeshellexecution: "BeforeShellExecution",
  aftershellexecution: "AfterShellExecution",
  stop: "Stop",
  sessionstart: "SessionStart",
  sessionend: "SessionEnd",
};

const KNOWN_UNFIRED_CURSOR_EVENTS = new Set<string>([
  "beforesubmitprompt",
  "beforemcpexecution",
  "aftermcpexecution",
  "subagentstart",
  "subagentstop",
  "posttoolusefailure",
  "afteragentresponse",
  "afteragentthought",
  "beforereadfile",
  "afterfileedit",
  "precompact",
  "beforetabfileread",
  "aftertabfileedit",
  "workspaceopen",
]);

const MAX_CONFIGURABLE_TIMEOUT_MS = 600_000;

export type SourceLoadOutcome =
  | {
      readonly kind: "loaded";
      readonly record: LoadedHookSourceRecord;
    }
  | {
      readonly kind: "deferred";
      readonly pending: PendingDeferredHookSource;
    }
  | {
      readonly kind: "missing";
      readonly source: CompiledHookSource;
      readonly targetPath: string;
      readonly reason: string;
    };

export function canonicalizeFsPath(filePath: string): string {
  const resolved = existsSync(filePath) ? realpathSync(filePath) : resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function repoMatchesRef(attachment: RepoAttachment, ref: RepoRef): boolean {
  if (attachment.owner !== ref.owner || attachment.name !== ref.name) {
    return false;
  }
  if (ref.codeForge !== undefined && attachment.codeForge !== ref.codeForge) {
    return false;
  }
  return true;
}

function findMatchingAttachment(
  repositories: readonly RepoAttachment[],
  ref: RepoRef,
): RepoAttachment {
  const matches = repositories.filter((repo) => repoMatchesRef(repo, ref));
  if (matches.length === 0) {
    throw new Error(
      `Hook source references unknown repository "${ref.owner}/${ref.name}"`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Hook source repository "${ref.owner}/${ref.name}" is ambiguous; specify codeForge`,
    );
  }
  return matches[0]!;
}

function findPreparedCheckout(
  preparedRepos: readonly ResolvedRepoCheckout[] | undefined,
  attachment: RepoAttachment,
): ResolvedRepoCheckout | undefined {
  if (!preparedRepos) {
    return undefined;
  }
  return preparedRepos.find(
    (checkout) =>
      checkout.attachment.owner === attachment.owner &&
      checkout.attachment.name === attachment.name &&
      checkout.attachment.codeForge === attachment.codeForge,
  );
}

function assertValidSourceDeclaration(source: CompiledHookSource): void {
  if (source.format !== "cursor") {
    throw new Error(`Unsupported hook format "${source.format}"`);
  }
  if (!source.path || source.path.trim().length === 0) {
    throw new Error("Hook source path must be a non-empty string");
  }
  if (source.allowDeferred && !source.repository) {
    throw new Error("Hook source with allowDeferred: true must specify repository");
  }
  if (source.repository) {
    if (
      source.path.startsWith("/") ||
      source.path.startsWith("\\") ||
      /^[a-zA-Z]:/.test(source.path)
    ) {
      throw new Error(
        `Repository hook path "${source.path}" must be relative to the repository root`,
      );
    }
    const segments = source.path.split(/[\\/]/);
    if (segments.includes("..")) {
      throw new Error(
        `Repository hook path "${source.path}" must not contain '..' segments`,
      );
    }
  } else if (!isAbsolute(source.path)) {
    throw new Error(
      `Non-repository hook path "${source.path}" must be an absolute path`,
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseHookEntryTimeoutMs(entry: Record<string, unknown>): number | undefined {
  if (entry.timeoutMs !== undefined) {
    if (
      typeof entry.timeoutMs !== "number" ||
      !Number.isFinite(entry.timeoutMs) ||
      entry.timeoutMs <= 0
    ) {
      throw new Error("Hook entry 'timeoutMs' must be a positive finite number");
    }
    return Math.min(Math.floor(entry.timeoutMs), MAX_CONFIGURABLE_TIMEOUT_MS);
  }
  if (entry.timeout !== undefined) {
    if (
      typeof entry.timeout !== "number" ||
      !Number.isFinite(entry.timeout) ||
      entry.timeout <= 0
    ) {
      throw new Error("Hook entry 'timeout' must be a positive finite number");
    }
    return Math.min(Math.floor(entry.timeout * 1000), MAX_CONFIGURABLE_TIMEOUT_MS);
  }
  return undefined;
}

function parseCursorHooksJson(
  hooksJsonPath: string,
  canonicalPath: string,
  cwd: string,
  source: CompiledHookSource,
): readonly LoadedHookCommand[] {
  let rawText: string;
  try {
    rawText = readFileSync(hooksJsonPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read hook config "${hooksJsonPath}": ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Malformed JSON in hook config "${hooksJsonPath}": ${message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Hook config "${hooksJsonPath}" must be a JSON object`);
  }

  if (parsed.version !== undefined && parsed.version !== 1) {
    throw new Error(
      `Unsupported hooks.json version "${String(parsed.version)}" in "${hooksJsonPath}"`,
    );
  }

  if (!isPlainObject(parsed.hooks)) {
    throw new Error(`Hook config "${hooksJsonPath}" is missing a valid 'hooks' object`);
  }

  const commands: LoadedHookCommand[] = [];
  for (const [rawEventKey, rawEntries] of Object.entries(parsed.hooks)) {
    const normalizedKey = rawEventKey.toLowerCase();
    const eventType = CURSOR_EVENT_ALIASES[normalizedKey];
    if (!eventType) {
      if (KNOWN_UNFIRED_CURSOR_EVENTS.has(normalizedKey)) {
        continue;
      }
      continue;
    }

    if (!Array.isArray(rawEntries)) {
      throw new Error(
        `Hook event "${rawEventKey}" in "${hooksJsonPath}" must map to an array`,
      );
    }

    for (const entry of rawEntries) {
      if (!isPlainObject(entry)) {
        throw new Error(
          `Hook entry under "${rawEventKey}" in "${hooksJsonPath}" must be an object`,
        );
      }

      if (entry.type !== undefined && entry.type !== "command") {
        if (entry.type === "prompt") {
          continue;
        }
        throw new Error(
          `Unsupported hook entry type "${String(entry.type)}" under "${rawEventKey}" in "${hooksJsonPath}"`,
        );
      }

      if (typeof entry.command !== "string" || entry.command.trim().length === 0) {
        throw new Error(
          `Hook command entry under "${rawEventKey}" in "${hooksJsonPath}" must define a non-empty string 'command'`,
        );
      }

      let matcher: string | undefined;
      if (entry.matcher !== undefined) {
        if (typeof entry.matcher !== "string") {
          throw new Error(
            `Hook entry 'matcher' under "${rawEventKey}" in "${hooksJsonPath}" must be a string`,
          );
        }
        try {
          new RegExp(entry.matcher);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(
            `Invalid hook matcher regex "${entry.matcher}" in "${hooksJsonPath}": ${message}`,
          );
        }
        matcher = entry.matcher;
      }

      const timeoutMs = parseHookEntryTimeoutMs(entry);
      const entryStrict = entry.failClosed === true ? true : source.strict;

      commands.push({
        event: eventType,
        command: entry.command,
        cwd,
        envDir: cwd,
        sourcePath: hooksJsonPath,
        canonicalSourcePath: canonicalPath,
        strict: entryStrict,
        onAsk: source.onAsk,
        ...(matcher !== undefined ? { matcher } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    }
  }

  return commands;
}

export function loadCursorSourceFromBase(
  source: CompiledHookSource,
  baseDir: string | undefined,
): SourceLoadOutcome {
  assertValidSourceDeclaration(source);

  let targetPath: string;
  if (source.repository) {
    if (!baseDir) {
      throw new Error(
        `Repository base directory is required for hook source "${source.path}"`,
      );
    }
    const resolvedBase = resolve(baseDir);
    targetPath = source.path === "." ? resolvedBase : resolve(resolvedBase, source.path);
    const rel = relative(resolvedBase, targetPath);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(
        `Repository hook path "${source.path}" escapes repository root "${resolvedBase}"`,
      );
    }
  } else {
    targetPath = resolve(source.path);
  }

  if (!existsSync(targetPath)) {
    const reason = `Hook source path does not exist: ${targetPath}`;
    if (source.strict) {
      throw new Error(reason);
    }
    return { kind: "missing", source, targetPath, reason };
  }

  const targetStat = statSync(targetPath);
  const hookDir = targetStat.isFile() ? dirname(targetPath) : targetPath;
  const hooksJsonPath = targetStat.isFile() ? targetPath : join(targetPath, "hooks.json");

  if (!existsSync(hooksJsonPath) || !statSync(hooksJsonPath).isFile()) {
    const reason = `Cursor hook config file not found: ${hooksJsonPath}`;
    if (source.strict) {
      throw new Error(reason);
    }
    return { kind: "missing", source, targetPath: hooksJsonPath, reason };
  }

  const canonicalPath = canonicalizeFsPath(hooksJsonPath);
  const effectiveBaseDir = source.repository && baseDir ? resolve(baseDir) : hookDir;
  const commands = parseCursorHooksJson(
    hooksJsonPath,
    canonicalPath,
    effectiveBaseDir,
    source,
  );

  return {
    kind: "loaded",
    record: {
      source,
      canonicalPath,
      hookDir,
      baseDir: effectiveBaseDir,
      commands,
    },
  };
}

export function resolveHookSourceAtPrepare(
  source: CompiledHookSource,
  factory: CompiledFactory,
  preparedRepos: readonly ResolvedRepoCheckout[] | undefined,
): SourceLoadOutcome {
  assertValidSourceDeclaration(source);

  if (!source.repository) {
    return loadCursorSourceFromBase(source, undefined);
  }

  const attachment = findMatchingAttachment(factory.repositories, source.repository);
  const checkout = findPreparedCheckout(preparedRepos, attachment);

  if (checkout) {
    return loadCursorSourceFromBase(source, checkout.checkoutPath);
  }

  if (source.allowDeferred) {
    if (!preparedRepos && !attachment.deferred && attachment.localPath) {
      return loadCursorSourceFromBase(source, attachment.localPath);
    }
    return {
      kind: "deferred",
      pending: {
        source,
        repo: attachment,
      },
    };
  }

  if (!preparedRepos && !attachment.deferred && attachment.localPath) {
    return loadCursorSourceFromBase(source, attachment.localPath);
  }

  throw new Error(
    `Non-deferred repository hook source "${attachment.owner}/${attachment.name}" (${source.path}) is missing at prepare()`,
  );
}

export function collectOrderedHookSources(
  factory: CompiledFactory,
  worker: CompiledWorker,
): readonly CompiledHookSource[] {
  return [...worker.hooks, ...factory.hooks];
}

export function stricterOnAsk(a: HookOnAskPolicy, b: HookOnAskPolicy): HookOnAskPolicy {
  return a === "fail_run" || b === "fail_run" ? "fail_run" : "deny";
}

export function mergeLoadedSourceRecord(
  records: LoadedHookSourceRecord[],
  incoming: LoadedHookSourceRecord,
): void {
  const existingIndex = records.findIndex(
    (item) => item.canonicalPath === incoming.canonicalPath,
  );
  if (existingIndex === -1) {
    records.push(incoming);
    return;
  }

  const existing = records[existingIndex]!;
  const mergedStrict = existing.source.strict || incoming.source.strict;
  const mergedOnAsk = stricterOnAsk(existing.source.onAsk, incoming.source.onAsk);

  const mergedSource: CompiledHookSource = {
    ...existing.source,
    strict: mergedStrict,
    onAsk: mergedOnAsk,
  };

  const updatedCommands: LoadedHookCommand[] = existing.commands.map((cmd) => ({
    ...cmd,
    strict: cmd.strict || mergedStrict,
    onAsk: stricterOnAsk(cmd.onAsk, mergedOnAsk),
  }));

  records[existingIndex] = {
    ...existing,
    source: mergedSource,
    commands: updatedCommands,
  };
}
