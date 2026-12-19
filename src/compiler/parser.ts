import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseDocument } from "yaml";
import type {
  CompiledOutputField,
  Diagnostic,
  MergeGatePolicy,
} from "../contracts/index.js";

export interface ParseYamlResult {
  readonly ok: boolean;
  readonly value?: Record<string, unknown>;
  readonly diagnostics: readonly Diagnostic[];
}

export interface ParseFrontmatterResult {
  readonly ok: boolean;
  readonly frontmatter?: Record<string, unknown>;
  readonly body?: string;
  readonly diagnostics: readonly Diagnostic[];
}

export function normalizeLineEndings(text: string): string {
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function toPosixPath(p: string): string {
  return p.split(sep).join("/");
}

export function parseYamlMapping(
  content: string,
  filePath: string,
  options?: { readonly allowNullAsEmpty?: boolean },
): ParseYamlResult {
  const normalized = normalizeLineEndings(content);
  const doc = parseDocument(normalized, {
    uniqueKeys: true,
    prettyErrors: true,
  });

  if (doc.errors.length > 0) {
    const diagnostics: Diagnostic[] = doc.errors.map((err) => {
      const start = err.linePos?.[0];
      const isDuplicate =
        err.message.toLowerCase().includes("unique") ||
        err.code === "DUPLICATE_KEY";
      return {
        code: isDuplicate ? "YAML_DUPLICATE_KEY" : "YAML_PARSE_ERROR",
        severity: "error",
        message: err.message,
        filePath,
        ...(start ? { line: start.line, column: start.col } : {}),
      };
    });
    return { ok: false, diagnostics };
  }

  let jsValue: unknown;
  try {
    jsValue = doc.toJS();
  } catch (err) {
    return {
      ok: false,
      diagnostics: [
        {
          code: "YAML_PARSE_ERROR",
          severity: "error",
          message: err instanceof Error ? err.message : String(err),
          filePath,
        },
      ],
    };
  }

  if (jsValue === null || jsValue === undefined) {
    if (options?.allowNullAsEmpty) {
      return { ok: true, value: {}, diagnostics: [] };
    }
    return {
      ok: false,
      diagnostics: [
        {
          code: "YAML_EMPTY_DOCUMENT",
          severity: "error",
          message: "YAML document must be a non-empty mapping object",
          filePath,
        },
      ],
    };
  }

  if (typeof jsValue !== "object" || Array.isArray(jsValue)) {
    return {
      ok: false,
      diagnostics: [
        {
          code: "YAML_NOT_MAPPING",
          severity: "error",
          message: "YAML document must represent a mapping object",
          filePath,
        },
      ],
    };
  }

  return {
    ok: true,
    value: jsValue as Record<string, unknown>,
    diagnostics: [],
  };
}

export function parseFrontmatterMarkdown(
  content: string,
  filePath: string,
): ParseFrontmatterResult {
  const normalized = normalizeLineEndings(content);
  const lines = normalized.split("\n");
  if (lines[0] !== "---") {
    return {
      ok: false,
      diagnostics: [
        {
          code: "FRONTMATTER_MISSING_OPEN_FENCE",
          severity: "error",
          message: "Markdown file must begin with a '---' YAML frontmatter fence",
          filePath,
          line: 1,
          column: 1,
        },
      ],
    };
  }

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---") {
      closingIndex = i;
      break;
    }
  }

  if (closingIndex === -1) {
    return {
      ok: false,
      diagnostics: [
        {
          code: "FRONTMATTER_MISSING_CLOSE_FENCE",
          severity: "error",
          message: "Markdown file is missing closing '---' YAML frontmatter fence",
          filePath,
          line: 1,
          column: 1,
        },
      ],
    };
  }

  const frontmatterRaw = lines.slice(1, closingIndex).join("\n");
  const body = lines.slice(closingIndex + 1).join("\n");

  if (frontmatterRaw.trim().length === 0) {
    return {
      ok: true,
      frontmatter: {},
      body,
      diagnostics: [],
    };
  }

  const yamlResult = parseYamlMapping(frontmatterRaw, filePath, {
    allowNullAsEmpty: true,
  });
  if (!yamlResult.ok || !yamlResult.value) {
    return {
      ok: false,
      diagnostics: yamlResult.diagnostics.map((d) => ({
        ...d,
        ...(d.line !== undefined ? { line: d.line + 1 } : {}),
      })),
    };
  }

  return {
    ok: true,
    frontmatter: yamlResult.value,
    body,
    diagnostics: [],
  };
}

export function parseStagePromptContent(
  content: string,
  filePath: string,
): { readonly ok: boolean; readonly body?: string; readonly diagnostics: readonly Diagnostic[] } {
  const normalized = normalizeLineEndings(content);
  const lines = normalized.split("\n");
  if (lines[0] === "---") {
    const fm = parseFrontmatterMarkdown(normalized, filePath);
    if (!fm.ok) {
      return { ok: false, diagnostics: fm.diagnostics };
    }
    return { ok: true, body: fm.body ?? "", diagnostics: [] };
  }
  return { ok: true, body: normalized, diagnostics: [] };
}

export function scanTreeRejectingSymlinks(
  rootDir: string,
  options?: { readonly skipDirs?: ReadonlySet<string> },
): {
  readonly files: readonly string[];
  readonly directories: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
} {
  const diagnostics: Diagnostic[] = [];
  const files: string[] = [];
  const directories: string[] = [];
  const skipDirs = options?.skipDirs ?? new Set([".git", ".factory-state", "node_modules"]);

  let rootStat;
  try {
    rootStat = lstatSync(rootDir);
  } catch (err) {
    return {
      files: [],
      directories: [],
      diagnostics: [
        {
          code: "FACTORY_ROOT_NOT_FOUND",
          severity: "error",
          message: `Cannot access root directory "${rootDir}": ${err instanceof Error ? err.message : String(err)}`,
          filePath: ".",
        },
      ],
    };
  }

  if (rootStat.isSymbolicLink()) {
    return {
      files: [],
      directories: [],
      diagnostics: [
        {
          code: "FACTORY_SYMLINK_FORBIDDEN",
          severity: "error",
          message: `Symlink is forbidden at root "${rootDir}"`,
          filePath: ".",
        },
      ],
    };
  }

  if (!rootStat.isDirectory()) {
    return {
      files: [],
      directories: [],
      diagnostics: [
        {
          code: "FACTORY_ROOT_NOT_DIRECTORY",
          severity: "error",
          message: `Root path "${rootDir}" is not a directory`,
          filePath: ".",
        },
      ],
    };
  }

  const walk = (currentAbs: string, currentRel: string): void => {
    const entries = readdirSync(currentAbs).sort();
    for (const entryName of entries) {
      const entryRel = currentRel ? `${currentRel}/${entryName}` : entryName;
      const entryAbs = join(currentAbs, entryName);
      if (skipDirs.has(entryName) && currentRel === "") {
        if (entryName === "node_modules") {
          continue;
        }
        let skippedStat;
        try {
          skippedStat = lstatSync(entryAbs);
        } catch {
          continue;
        }
        if (skippedStat.isSymbolicLink()) {
          diagnostics.push({
            code: "FACTORY_SYMLINK_FORBIDDEN",
            severity: "error",
            message: `Symlink is forbidden in Factory tree: "${entryRel}"`,
            filePath: entryRel,
          });
        }
        continue;
      }

      let st;
      try {
        st = lstatSync(entryAbs);
      } catch (err) {
        diagnostics.push({
          code: "FACTORY_READ_ERROR",
          severity: "error",
          message: `Failed to stat "${entryRel}": ${err instanceof Error ? err.message : String(err)}`,
          filePath: entryRel,
        });
        continue;
      }

      if (st.isSymbolicLink()) {
        diagnostics.push({
          code: "FACTORY_SYMLINK_FORBIDDEN",
          severity: "error",
          message: `Symlink is forbidden in Factory tree: "${entryRel}"`,
          filePath: entryRel,
        });
        continue;
      }

      if (st.isDirectory()) {
        directories.push(entryRel);
        walk(entryAbs, entryRel);
      } else if (st.isFile()) {
        files.push(entryRel);
      }
    }
  };

  walk(rootDir, "");
  return { files, directories, diagnostics };
}

export function readSafeRelativeFile(
  rootDir: string,
  relPath: string,
  diagnosticPath?: string,
): {
  readonly ok: boolean;
  readonly content?: string;
  readonly resolvedPath?: string;
  readonly diagnostics: readonly Diagnostic[];
} {
  const reportPath = diagnosticPath ?? relPath;
  if (
    relPath.trim().length === 0 ||
    isAbsolute(relPath) ||
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    relPath.includes("\\") ||
    /^[A-Za-z]:/.test(relPath)
  ) {
    return {
      ok: false,
      diagnostics: [
        {
          code: "INVALID_RELATIVE_PATH",
          severity: "error",
          message: `Path "${relPath}" must be a relative POSIX path inside the root directory`,
          filePath: reportPath,
        },
      ],
    };
  }

  const segments = relPath.split("/").filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    return {
      ok: false,
      diagnostics: [
        {
          code: "PATH_TRAVERSAL_FORBIDDEN",
          severity: "error",
          message: `Path "${relPath}" cannot contain '.' or '..' traversal segments`,
          filePath: reportPath,
        },
      ],
    };
  }

  let current = rootDir;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg === undefined) {
      continue;
    }
    current = join(current, seg);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      return {
        ok: false,
        diagnostics: [
          {
            code: "FILE_NOT_FOUND",
            severity: "error",
            message: `Referenced file "${relPath}" does not exist`,
            filePath: reportPath,
          },
        ],
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        diagnostics: [
          {
            code: "FACTORY_SYMLINK_FORBIDDEN",
            severity: "error",
            message: `Symlink is forbidden when reading "${relPath}"`,
            filePath: reportPath,
          },
        ],
      };
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      return {
        ok: false,
        diagnostics: [
          {
            code: "FILE_NOT_FOUND",
            severity: "error",
            message: `Referenced path "${relPath}" is not inside a directory`,
            filePath: reportPath,
          },
        ],
      };
    }
    if (i === segments.length - 1 && !st.isFile()) {
      return {
        ok: false,
        diagnostics: [
          {
            code: "FILE_NOT_FOUND",
            severity: "error",
            message: `Referenced path "${relPath}" is not a file`,
            filePath: reportPath,
          },
        ],
      };
    }
  }

  try {
    const realRoot = realpathSync(rootDir);
    const realTarget = realpathSync(current);
    const rel = relative(realRoot, realTarget);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return {
        ok: false,
        diagnostics: [
          {
            code: "PATH_TRAVERSAL_FORBIDDEN",
            severity: "error",
            message: `Resolved path "${relPath}" escapes root directory`,
            filePath: reportPath,
          },
        ],
      };
    }
    const content = readFileSync(realTarget, "utf8");
    return {
      ok: true,
      content,
      resolvedPath: resolve(realTarget),
      diagnostics: [],
    };
  } catch (err) {
    return {
      ok: false,
      diagnostics: [
        {
          code: "FILE_READ_ERROR",
          severity: "error",
          message: `Failed to read "${relPath}": ${err instanceof Error ? err.message : String(err)}`,
          filePath: reportPath,
        },
      ],
    };
  }
}

function extractEnumAllowedValues(description: string): readonly string[] | undefined {
  const match = /\bone of\s+([^.;(\n]+)/i.exec(description);
  if (!match || !match[1]) {
    return undefined;
  }
  const rawList = match[1].trim();
  if (rawList.length === 0) {
    return undefined;
  }
  const tokens = rawList
    .split(/\s*,\s*(?:or\s+)?|\s+or\s+/i)
    .map((part) => part.trim().replace(/^[`'"]+|[`'"]+$/g, ""))
    .filter((part) => part.length > 0);
  if (tokens.length < 2) {
    return undefined;
  }
  if (!tokens.every((token) => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(token))) {
    return undefined;
  }
  return Array.from(new Set(tokens));
}

function isOptionalOutputField(hasOptionalMarker: boolean, description: string): boolean {
  if (hasOptionalMarker) {
    return true;
  }
  return /\(optional\)|^optional\b|\bif applicable\b|^for\s+[^,]+,\s*/i.test(
    description.trim(),
  );
}

/**
 * Parses structured `<key>: <description>` lines from a stage `outputs` block,
 * extracting `one of a, b, or c` / `one of a or b` enum patterns into `allowedValues`.
 */
export function parseOutputFields(outputs: string): readonly CompiledOutputField[] {
  const normalized = normalizeLineEndings(outputs);
  const lines = normalized.split("\n");
  const fields: {
    readonly name: string;
    description: string;
    readonly optionalMarker: boolean;
  }[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const keyMatch = /^(?:[-*]\s+)?([A-Za-z_][A-Za-z0-9_-]*)(\?)?\s*:(?:\s+(.*)|$)/.exec(
      trimmed,
    );
    if (keyMatch && keyMatch[1]) {
      fields.push({
        name: keyMatch[1],
        description: (keyMatch[3] ?? "").trim(),
        optionalMarker: keyMatch[2] === "?",
      });
    } else if (fields.length > 0) {
      const current = fields[fields.length - 1];
      if (current) {
        current.description =
          current.description.length > 0
            ? `${current.description} ${trimmed}`
            : trimmed;
      }
    }
  }

  return fields.map((field) => {
    const allowedValues = extractEnumAllowedValues(field.description);
    const required = !isOptionalOutputField(field.optionalMarker, field.description);
    return {
      name: field.name,
      description: field.description,
      ...(allowedValues !== undefined ? { allowedValues } : {}),
      required,
    };
  });
}

/**
 * Parses and validates an `x-turbo-mergeGate` object into a `MergeGatePolicy`.
 */
export function parseMergeGatePolicy(
  raw: unknown,
  filePath: string,
  diagnostics: Diagnostic[],
): MergeGatePolicy | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    diagnostics.push({
      code: "EXTENSION_INVALID_MERGE_GATE",
      severity: "error",
      message: "x-turbo-mergeGate must be a mapping object",
      filePath,
    });
    return undefined;
  }
  const obj = raw as Record<string, unknown>;

  let enabled = true;
  if (obj["enabled"] !== undefined) {
    if (typeof obj["enabled"] !== "boolean") {
      diagnostics.push({
        code: "EXTENSION_INVALID_MERGE_GATE",
        severity: "error",
        message: "x-turbo-mergeGate.enabled must be a boolean",
        filePath,
      });
      return undefined;
    }
    enabled = obj["enabled"];
  }

  let sensitiveGlobs: readonly string[] = [];
  if (obj["sensitiveGlobs"] !== undefined) {
    if (
      !Array.isArray(obj["sensitiveGlobs"]) ||
      !obj["sensitiveGlobs"].every((item): item is string => typeof item === "string")
    ) {
      diagnostics.push({
        code: "EXTENSION_INVALID_MERGE_GATE",
        severity: "error",
        message: "x-turbo-mergeGate.sensitiveGlobs must be an array of strings",
        filePath,
      });
      return undefined;
    }
    sensitiveGlobs = [...obj["sensitiveGlobs"]];
  }

  let maxChangedLines: number | undefined;
  if (obj["maxChangedLines"] !== undefined) {
    if (
      typeof obj["maxChangedLines"] !== "number" ||
      !Number.isFinite(obj["maxChangedLines"]) ||
      obj["maxChangedLines"] < 0
    ) {
      diagnostics.push({
        code: "EXTENSION_INVALID_MERGE_GATE",
        severity: "error",
        message: "x-turbo-mergeGate.maxChangedLines must be a non-negative number",
        filePath,
      });
      return undefined;
    }
    maxChangedLines = obj["maxChangedLines"];
  }

  let requirePassingChecks = true;
  if (obj["requirePassingChecks"] !== undefined) {
    if (typeof obj["requirePassingChecks"] !== "boolean") {
      diagnostics.push({
        code: "EXTENSION_INVALID_MERGE_GATE",
        severity: "error",
        message: "x-turbo-mergeGate.requirePassingChecks must be a boolean",
        filePath,
      });
      return undefined;
    }
    requirePassingChecks = obj["requirePassingChecks"];
  }

  let requireBaseBranchHealthy = true;
  if (obj["requireBaseBranchHealthy"] !== undefined) {
    if (typeof obj["requireBaseBranchHealthy"] !== "boolean") {
      diagnostics.push({
        code: "EXTENSION_INVALID_MERGE_GATE",
        severity: "error",
        message: "x-turbo-mergeGate.requireBaseBranchHealthy must be a boolean",
        filePath,
      });
      return undefined;
    }
    requireBaseBranchHealthy = obj["requireBaseBranchHealthy"];
  }

  let autoRebase = false;
  if (obj["autoRebase"] !== undefined) {
    if (typeof obj["autoRebase"] !== "boolean") {
      diagnostics.push({
        code: "EXTENSION_INVALID_MERGE_GATE",
        severity: "error",
        message: "x-turbo-mergeGate.autoRebase must be a boolean",
        filePath,
      });
      return undefined;
    }
    autoRebase = obj["autoRebase"];
  }

  let verifyCommand: string | undefined;
  if (obj["verifyCommand"] !== undefined) {
    if (typeof obj["verifyCommand"] !== "string" || obj["verifyCommand"].trim().length === 0) {
      diagnostics.push({
        code: "EXTENSION_INVALID_MERGE_GATE",
        severity: "error",
        message: "x-turbo-mergeGate.verifyCommand must be a non-empty string",
        filePath,
      });
      return undefined;
    }
    verifyCommand = obj["verifyCommand"];
  }

  let mergeMethod: "merge" | "squash" | "rebase" | undefined;
  if (obj["mergeMethod"] !== undefined) {
    if (
      obj["mergeMethod"] !== "merge" &&
      obj["mergeMethod"] !== "squash" &&
      obj["mergeMethod"] !== "rebase"
    ) {
      diagnostics.push({
        code: "EXTENSION_INVALID_MERGE_GATE",
        severity: "error",
        message: 'x-turbo-mergeGate.mergeMethod must be "merge", "squash", or "rebase"',
        filePath,
      });
      return undefined;
    }
    mergeMethod = obj["mergeMethod"];
  }

  return {
    enabled,
    sensitiveGlobs,
    ...(maxChangedLines !== undefined ? { maxChangedLines } : {}),
    requirePassingChecks,
    requireBaseBranchHealthy,
    autoRebase,
    ...(verifyCommand !== undefined ? { verifyCommand } : {}),
    ...(mergeMethod !== undefined ? { mergeMethod } : {}),
  };
}
