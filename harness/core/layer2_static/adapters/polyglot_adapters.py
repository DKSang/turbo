"""Layer 2 polyglot external-tool adapters (TypeScript/JS, SQL sqlglot/sqlfluff, ast-grep)."""

from __future__ import annotations

import importlib
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from harness.core.layer2_static.adapters.base import (
    SubprocessOutcome,
    ToolAdapter,
    cap_findings,
    enabled_layer2_section,
    ensure_flag,
    execution_error_finding,
    parse_json_output,
    safe_rel_path,
)
from harness.core.schema import (
    CheckContext,
    CheckPlugin,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    RiskTier,
    Scope,
    Severity,
)

_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*m")
_TSC_LINE_RE = re.compile(
    r"^(?P<path>.+?)\((?P<line>\d+),(?P<col>\d+)\):\s*(?P<level>error|warning)\s+(?P<code>TS\d+):\s*(?P<msg>.+)$"
)
_TSC_PRETTY_RE = re.compile(
    r"^(?P<path>.+?):(?P<line>\d+):(?P<col>\d+)\s*-\s*(?P<level>error|warning)\s+(?P<code>TS\d+):\s*(?P<msg>.+)$"
)
_TSC_GLOBAL_RE = re.compile(r"^(?P<level>error|warning)\s+(?P<code>TS\d+):\s*(?P<msg>.+)$")
_OXLINT_FLAGS_WITH_VALUE: frozenset[str] = frozenset(
    {"-f", "--format", "-c", "--config", "--tsconfig", "--ignore-path", "--ignore-pattern"}
)
_ESLINT_FLAGS_WITH_VALUE: frozenset[str] = frozenset(
    {
        "-f",
        "--format",
        "-c",
        "--config",
        "--ext",
        "--ignore-path",
        "--ignore-pattern",
        "--rule",
        "--parser",
        "--plugin",
        "--max-warnings",
    }
)
_BIOME_FLAGS_WITH_VALUE: frozenset[str] = frozenset(
    {"--reporter", "--config-path", "--diagnostic-level", "--max-diagnostics"}
)
_TS_CONFIG_FILES = ("tsconfig.json",)
_DEPCRUISE_CONFIG_FILES = (
    ".dependency-cruiser.js",
    ".dependency-cruiser.cjs",
    ".dependency-cruiser.mjs",
    ".dependency-cruiser.json",
)
_KNIP_CONFIG_FILES = ("knip.json", "knip.jsonc", "knip.ts", "knip.config.ts", "knip.config.js")


def _stack_section(ctx: CheckContext, key: str) -> dict[str, Any] | None:
    raw = ctx.config.layer2_static.get(key)
    if not isinstance(raw, dict) or not raw:
        return None
    if raw.get("enabled") is False:
        return None
    return raw


def _str_list(raw: Any) -> list[str]:
    if isinstance(raw, str):
        return [raw]
    if isinstance(raw, (list, tuple)):
        return [str(x) for x in raw if isinstance(x, str) and x.strip()]
    return []


def _any_file_exists(repo_root: Path, names: Sequence[str]) -> bool:
    return any((repo_root / name).is_file() for name in names)


def _line_from_offset(text: str, offset: int) -> int:
    if offset <= 0:
        return 1
    return text.count("\n", 0, min(offset, len(text))) + 1


def _has_positional_args(args: Sequence[str], flags_with_value: frozenset[str]) -> bool:
    skip_next = False
    for token in args:
        if skip_next:
            skip_next = False
            continue
        if token == "--":
            return True
        if token.startswith("-"):
            if token in flags_with_value and "=" not in token:
                skip_next = True
            continue
        return True
    return False


# ---------------------------------------------------------------------------
# TypeScript / JavaScript adapters
# ---------------------------------------------------------------------------


def _parse_tsc_output(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    findings: list[Finding] = []
    combined = "\n".join(part for part in (outcome.stdout, outcome.stderr) if part)
    tsconfig_path = "tsconfig.json" if (ctx.repo_root / "tsconfig.json").is_file() else "."
    for raw_line in combined.splitlines():
        line = _ANSI_ESCAPE_RE.sub("", raw_line).strip()
        if not line:
            continue
        match = _TSC_LINE_RE.match(line) or _TSC_PRETTY_RE.match(line)
        if match:
            code = match.group("code")
            rel_path = safe_rel_path(ctx, match.group("path"))
            line_no = max(1, int(match.group("line")))
            findings.append(
                Finding(
                    rule_id=f"L2.TS.TSC.{code}",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error" if match.group("level") == "error" else "warn",
                    path=rel_path,
                    line=line_no,
                    message=match.group("msg").strip(),
                    invariant=f"TypeScript modules must compile under strict tsc --noEmit without {code}.",
                    fix_hint=(
                        f"Fix TypeScript diagnostic {code} at {rel_path}:{line_no}.\n"
                        "Do NOT add @ts-ignore or @ts-expect-error."
                    ),
                )
            )
            continue

        global_match = _TSC_GLOBAL_RE.match(line)
        if global_match:
            code = global_match.group("code")
            target_label = tsconfig_path if tsconfig_path != "." else "tsconfig.json / project configuration"
            findings.append(
                Finding(
                    rule_id=f"L2.TS.TSC.{code}",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error" if global_match.group("level") == "error" else "warn",
                    path=tsconfig_path,
                    line=None,
                    message=global_match.group("msg").strip(),
                    invariant=f"TypeScript project configuration must compile under tsc --noEmit without {code}.",
                    fix_hint=(
                        f"Fix global TypeScript diagnostic {code} in {target_label}.\n"
                        "Do NOT add @ts-ignore or @ts-expect-error."
                    ),
                )
            )

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.TS.TSC.EXEC",
                tool_name="tsc",
                path=tsconfig_path,
                invariant="TypeScript sources must pass strict tsc --noEmit.",
                fix_hint="Run tsc --noEmit --pretty false locally to inspect configuration or compiler errors.",
            )
        )
    return findings


def _parse_oxlint_json(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    payload = parse_json_output(outcome.stdout)
    items: list[Any] = []
    if isinstance(payload, dict) and isinstance(payload.get("diagnostics"), list):
        items = payload["diagnostics"]
    elif isinstance(payload, list):
        items = payload

    findings: list[Finding] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        code = str(item.get("code") or item.get("rule_id") or "GENERAL")
        msg = str(item.get("message") or "oxlint diagnostic")
        rel_path = safe_rel_path(ctx, item.get("filename") or item.get("path"))
        line_no: int | None = None
        labels = item.get("labels")
        if isinstance(labels, list) and labels and isinstance(labels[0], dict):
            span = labels[0].get("span")
            if isinstance(span, dict) and isinstance(span.get("line"), int) and span["line"] >= 1:
                line_no = span["line"]
        if line_no is None and isinstance(item.get("line"), int) and item["line"] >= 1:
            line_no = item["line"]

        diag_sev = str(item.get("severity") or "error").lower()
        findings.append(
            Finding(
                rule_id=f"L2.TS.OXLINT.{code}",
                layer="L2_STATIC",
                scope="code",
                severity="error" if diag_sev in {"error", "deny"} else "warn",
                path=rel_path,
                line=line_no,
                message=msg,
                invariant=f"TS/JS code must pass oxlint rule {code}.",
                fix_hint=str(item.get("help") or f"Fix oxlint rule {code} at {rel_path}."),
            )
        )

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.TS.OXLINT.EXEC",
                tool_name="oxlint",
                invariant="TS/JS files must pass oxlint fast correctness checks.",
                fix_hint="Run oxlint locally to inspect configuration or CLI errors.",
            )
        )
    return findings


def _parse_biome_json(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    payload = parse_json_output(outcome.stdout)
    findings: list[Finding] = []
    if isinstance(payload, dict) and isinstance(payload.get("diagnostics"), list):
        for item in payload["diagnostics"]:
            if not isinstance(item, dict):
                continue
            category = str(item.get("category") or "general")
            msg = str(item.get("description") or item.get("message") or "Biome diagnostic")
            loc = item.get("location")
            raw_path: Any = None
            line_no: int | None = None
            if isinstance(loc, dict):
                path_obj = loc.get("path")
                if isinstance(path_obj, dict):
                    raw_path = path_obj.get("file")
                elif isinstance(path_obj, str):
                    raw_path = path_obj
                source_code = loc.get("sourceCode")
                span = loc.get("span")
                if isinstance(source_code, str) and isinstance(span, list) and span and isinstance(span[0], int):
                    line_no = _line_from_offset(source_code, span[0])

            diag_sev = str(item.get("severity") or "error").lower()
            findings.append(
                Finding(
                    rule_id=f"L2.TS.BIOME.{category}",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error" if diag_sev in {"error", "fatal"} else "warn",
                    path=safe_rel_path(ctx, raw_path),
                    line=line_no,
                    message=msg,
                    invariant=f"TS/JS code must pass Biome check ({category}).",
                    fix_hint=f"Fix Biome diagnostic {category} or run biome check --write.",
                )
            )

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.TS.BIOME.EXEC",
                tool_name="biome",
                invariant="TS/JS files must pass Biome fast lint checks.",
                fix_hint="Run biome check locally to inspect biome.json or CLI errors.",
            )
        )
    return findings


def _parse_eslint_json(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    payload = parse_json_output(outcome.stdout)
    findings: list[Finding] = []
    if isinstance(payload, list):
        for file_entry in payload:
            if not isinstance(file_entry, dict):
                continue
            rel_path = safe_rel_path(ctx, file_entry.get("filePath"))
            messages = file_entry.get("messages")
            if not isinstance(messages, list):
                continue
            for msg_entry in messages:
                if not isinstance(msg_entry, dict):
                    continue
                rule_id = str(msg_entry.get("ruleId") or "PARSE_ERROR")
                raw_line = msg_entry.get("line")
                line_no = raw_line if isinstance(raw_line, int) and raw_line >= 1 else None
                sev_num = msg_entry.get("severity")
                sev: Severity = "error" if (sev_num == 2 or bool(msg_entry.get("fatal"))) else "warn"
                findings.append(
                    Finding(
                        rule_id=f"L2.TS.ESLINT.{rule_id}",
                        layer="L2_STATIC",
                        scope="code",
                        severity=sev,
                        path=rel_path,
                        line=line_no,
                        message=str(msg_entry.get("message") or "ESLint violation"),
                        invariant=f"TS/JS code must satisfy ESLint rule {rule_id} without eslint-disable.",
                        fix_hint=f"Resolve ESLint rule '{rule_id}' at {rel_path}.",
                    )
                )

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.TS.ESLINT.EXEC",
                tool_name="eslint",
                invariant="TS/JS code must pass ESLint custom AST and suppression-hygiene rules.",
                fix_hint="Run eslint locally to inspect ESLint configuration or CLI errors.",
            )
        )
    return findings


def _parse_depcruise_json(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    payload = parse_json_output(outcome.stdout)
    findings: list[Finding] = []
    if isinstance(payload, dict):
        summary = payload.get("summary")
        violations = summary.get("violations") if isinstance(summary, dict) else None
        if isinstance(violations, list):
            for item in violations:
                if not isinstance(item, dict):
                    continue
                raw_rule = item.get("rule")
                rule_obj: dict[str, Any] = raw_rule if isinstance(raw_rule, dict) else {}
                rule_name = str(rule_obj.get("name") or "BOUNDARY")
                comment = str(rule_obj.get("comment") or "").strip()
                src_path = safe_rel_path(ctx, item.get("from"))
                dst_path = str(item.get("to") or "<unknown>")
                sev_str = str(rule_obj.get("severity") or "error").lower()
                findings.append(
                    Finding(
                        rule_id=f"L2.TS.DEPCRUISE.{rule_name}",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error" if sev_str == "error" else "warn",
                        path=src_path,
                        line=None,
                        message=f"Forbidden dependency edge {src_path} -> {dst_path} (rule {rule_name}).",
                        invariant=comment or f"Module dependency rule '{rule_name}' must not be violated.",
                        fix_hint=(
                            (f"{comment}\n" if comment else "")
                            + f"Remove or invert import from {src_path} to {dst_path}."
                        ),
                    )
                )

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.TS.DEPCRUISE.EXEC",
                tool_name="dependency-cruiser",
                invariant="TS/JS module boundaries must satisfy dependency-cruiser rules.",
                fix_hint="Run depcruise locally to inspect .dependency-cruiser configuration or CLI errors.",
            )
        )
    return findings


def _parse_knip_json(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    payload = parse_json_output(outcome.stdout)
    findings: list[Finding] = []
    seen_unused_files: set[str] = set()
    if isinstance(payload, dict):
        unused_files = payload.get("files")
        if isinstance(unused_files, list):
            for raw_file in unused_files:
                if not isinstance(raw_file, str):
                    continue
                rel = safe_rel_path(ctx, raw_file)
                if rel in seen_unused_files:
                    continue
                seen_unused_files.add(rel)
                findings.append(
                    Finding(
                        rule_id="L2.TS.KNIP.UNUSED_FILE",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path=rel,
                        line=None,
                        message=f"Unused file '{rel}' is unreachable from configured entry points.",
                        invariant="No dead/unreferenced TS/JS files should remain after refactors.",
                        fix_hint=f"Delete '{rel}' or export/wire it from an active entry point.",
                    )
                )

        issues = payload.get("issues")
        if isinstance(issues, list):
            for issue in issues:
                if not isinstance(issue, dict):
                    continue
                rel = safe_rel_path(ctx, issue.get("file"))
                issue_files = issue.get("files")
                if isinstance(issue_files, list) and issue_files and rel not in seen_unused_files:
                    seen_unused_files.add(rel)
                    findings.append(
                        Finding(
                            rule_id="L2.TS.KNIP.UNUSED_FILE",
                            layer="L2_STATIC",
                            scope="code",
                            severity="error",
                            path=rel,
                            line=None,
                            message=f"Unused file '{rel}' is unreachable from configured entry points.",
                            invariant="No dead/unreferenced TS/JS files should remain after refactors.",
                            fix_hint=f"Delete '{rel}' or export/wire it from an active entry point.",
                        )
                    )
                for category in (
                    "exports",
                    "types",
                    "dependencies",
                    "devDependencies",
                    "optionalPeerDependencies",
                    "unlisted",
                    "binaries",
                    "unresolved",
                    "enumMembers",
                    "namespaceMembers",
                    "duplicates",
                ):
                    entries = issue.get(category)
                    if not isinstance(entries, list):
                        continue
                    for entry in entries:
                        if isinstance(entry, dict):
                            name = str(entry.get("name") or "<unknown>")
                            line_val = entry.get("line")
                            line_no = line_val if isinstance(line_val, int) and line_val >= 1 else None
                        else:
                            name = str(entry)
                            line_no = None
                        findings.append(
                            Finding(
                                rule_id=f"L2.TS.KNIP.{category.upper()}",
                                layer="L2_STATIC",
                                scope="code",
                                severity="error",
                                path=rel,
                                line=line_no,
                                message=f"Unused {category} symbol '{name}'.",
                                invariant="Dead exports, unused types, and orphaned dependencies must be removed.",
                                fix_hint=f"Remove unused {category} '{name}' in {rel}.",
                            )
                        )

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.TS.KNIP.EXEC",
                tool_name="knip",
                invariant="TS/JS repositories must not leave unused files, exports, or dependencies.",
                fix_hint="Run knip locally to inspect knip configuration or CLI errors.",
            )
        )
    return findings


@dataclass
class TypeScriptTscCheck:
    """Run tsc --noEmit when layer2_static.typescript is active."""

    id: str = "l2.ts.tsc"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "typescript")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _stack_section(ctx, "typescript")
        if sec is None or sec.get("tsc_enabled") is False:
            return []
        if not sec.get("tsc_cmd") and not _any_file_exists(ctx.repo_root, _TS_CONFIG_FILES):
            return []

        adapter = ToolAdapter(
            rule_id="L2.TS.TSC",
            tool_name="tsc",
            binary="tsc",
            check_node_modules=True,
            install_hint="Install TypeScript locally: npm install --save-dev typescript.",
            invariant="TypeScript sources must pass strict tsc --noEmit.",
        )
        def _transform(args: tuple[str, ...]) -> Sequence[str]:
            updated = ensure_flag(args, "--noEmit")
            return ensure_flag(updated, "--pretty", "false")

        return adapter.run_and_parse(
            ctx,
            configured_cmd=sec.get("tsc_cmd"),
            default_args=("--noEmit",),
            transform_args=_transform,
            parser=_parse_tsc_output,
        )


@dataclass
class TypeScriptFastLintCheck:
    """Run oxlint or biome in fast mode when layer2_static.typescript is active."""

    id: str = "l2.ts.fast_lint"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "typescript")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _stack_section(ctx, "typescript")
        if sec is None:
            return []

        linter = str(sec.get("linter") or "oxlint").strip().lower()
        paths = _str_list(sec.get("paths")) or ["src"]
        if linter == "biome" or sec.get("biome_cmd"):
            adapter = ToolAdapter(
                rule_id="L2.TS.BIOME",
                tool_name="biome",
                binary="biome",
                check_node_modules=True,
                install_hint="Install Biome locally: npm install --save-dev @biomejs/biome.",
                invariant="TS/JS files must pass Biome fast lint checks.",
            )

            def _transform_biome(args: tuple[str, ...]) -> Sequence[str]:
                updated = ensure_flag(args, "--reporter", "json")
                rest = updated[1:] if updated and updated[0] in {"check", "lint"} else updated
                if not _has_positional_args(rest, _BIOME_FLAGS_WITH_VALUE):
                    updated.extend(paths)
                return updated

            return adapter.run_and_parse(
                ctx,
                configured_cmd=sec.get("biome_cmd"),
                default_args=("check", *paths),
                transform_args=_transform_biome,
                parser=_parse_biome_json,
            )

        if sec.get("oxlint_enabled") is False:
            return []

        adapter = ToolAdapter(
            rule_id="L2.TS.OXLINT",
            tool_name="oxlint",
            binary="oxlint",
            check_node_modules=True,
            install_hint="Install oxlint locally: npm install --save-dev oxlint.",
            invariant="TS/JS files must pass oxlint fast correctness checks.",
        )

        def _transform_oxlint(args: tuple[str, ...]) -> Sequence[str]:
            updated = ensure_flag(args, "--format", "json")
            if not _has_positional_args(updated, _OXLINT_FLAGS_WITH_VALUE):
                updated.extend(paths)
            return updated

        return adapter.run_and_parse(
            ctx,
            configured_cmd=sec.get("oxlint_cmd"),
            default_args=tuple(paths),
            transform_args=_transform_oxlint,
            parser=_parse_oxlint_json,
        )


@dataclass
class TypeScriptEslintCheck:
    """Run ESLint (--format json) in --full mode when layer2_static.typescript is active."""

    id: str = "l2.ts.eslint"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = False
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "typescript")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _stack_section(ctx, "typescript")
        if sec is None or sec.get("eslint_enabled") is False:
            return []

        paths = _str_list(sec.get("paths")) or ["src"]
        adapter = ToolAdapter(
            rule_id="L2.TS.ESLINT",
            tool_name="eslint",
            binary="eslint",
            check_node_modules=True,
            install_hint="Install ESLint locally: npm install --save-dev eslint.",
            invariant="TS/JS code must pass ESLint custom AST and suppression-hygiene rules.",
        )

        def _transform_eslint(args: tuple[str, ...]) -> Sequence[str]:
            updated = ensure_flag(args, "--format", "json")
            if not _has_positional_args(updated, _ESLINT_FLAGS_WITH_VALUE):
                updated.extend(paths)
            return updated

        return adapter.run_and_parse(
            ctx,
            configured_cmd=sec.get("eslint_cmd"),
            default_args=tuple(paths),
            transform_args=_transform_eslint,
            parser=_parse_eslint_json,
        )


@dataclass
class TypeScriptDepCruiserCheck:
    """Run dependency-cruiser boundary checks in --full mode when enabled."""

    id: str = "l2.ts.depcruise"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = False
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "typescript")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _stack_section(ctx, "typescript")
        if sec is None:
            return []

        cmd = sec.get("depcruise_cmd")
        enabled = sec.get("depcruise_enabled")
        has_cfg = _any_file_exists(ctx.repo_root, _DEPCRUISE_CONFIG_FILES)
        if enabled is False or (not cmd and enabled is not True and not has_cfg):
            return []

        paths = _str_list(sec.get("paths")) or ["src"]
        adapter = ToolAdapter(
            rule_id="L2.TS.DEPCRUISE",
            tool_name="dependency-cruiser",
            binary="depcruise",
            check_node_modules=True,
            install_hint="Install dependency-cruiser: npm install --save-dev dependency-cruiser.",
            invariant="TS/JS module boundaries must satisfy dependency-cruiser rules.",
        )
        return adapter.run_and_parse(
            ctx,
            configured_cmd=cmd,
            default_args=tuple(paths),
            transform_args=lambda args: ensure_flag(args, "--output-type", "json"),
            parser=_parse_depcruise_json,
        )


@dataclass
class TypeScriptKnipCheck:
    """Run Knip dead-code/unused-export checks in --full mode when enabled."""

    id: str = "l2.ts.knip"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = False
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "typescript")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _stack_section(ctx, "typescript")
        if sec is None:
            return []

        cmd = sec.get("knip_cmd")
        enabled = sec.get("knip_enabled")
        has_cfg = _any_file_exists(ctx.repo_root, _KNIP_CONFIG_FILES)
        if enabled is False or (not cmd and enabled is not True and not has_cfg):
            return []

        adapter = ToolAdapter(
            rule_id="L2.TS.KNIP",
            tool_name="knip",
            binary="knip",
            check_node_modules=True,
            install_hint="Install knip: npm install --save-dev knip.",
            invariant="TS/JS repositories must not leave unused files, exports, or dependencies.",
        )
        return adapter.run_and_parse(
            ctx,
            configured_cmd=cmd,
            default_args=(),
            transform_args=lambda args: ensure_flag(args, "--reporter", "json"),
            parser=_parse_knip_json,
        )


# ---------------------------------------------------------------------------
# SQL adapters (sqlglot AST + sqlfluff)
# ---------------------------------------------------------------------------


def _load_sqlglot() -> Any | None:
    try:
        return importlib.import_module("sqlglot")
    except ImportError:
        return None


def _is_window_node(node: Any, window_type: type[Any] | None) -> bool:
    if window_type is not None and isinstance(node, window_type):
        return True
    return type(node).__name__ == "Window"


def _collect_nested_until_subquery(
    node: Any,
    target_types: tuple[type[Any], ...],
    sub_types: tuple[type[Any], ...],
    *,
    skip_windows: bool = False,
    window_type: type[Any] | None = None,
) -> list[Any]:
    found: list[Any] = []
    stack: list[Any] = list(node.iter_expressions()) if hasattr(node, "iter_expressions") else []
    while stack:
        cur = stack.pop(0)
        if isinstance(cur, sub_types):
            continue
        if skip_windows and _is_window_node(cur, window_type):
            continue
        if isinstance(cur, target_types):
            found.append(cur)
            continue
        if hasattr(cur, "iter_expressions"):
            stack.extend(cur.iter_expressions())
    return found


def _norm_sql(expr: Any, dialect: str) -> str:
    return re.sub(r"\s+", " ", str(expr.sql(dialect=dialect)).strip()).lower()


def _collect_ungrouped_columns(
    node: Any,
    col_type: type[Any],
    stop_types: tuple[type[Any], ...],
    grouped_full: set[str],
    dialect: str,
) -> list[Any]:
    found: list[Any] = []
    stack: list[Any] = [node]
    while stack:
        cur = stack.pop(0)
        if isinstance(cur, stop_types):
            continue
        if hasattr(cur, "sql") and _norm_sql(cur, dialect) in grouped_full:
            continue
        if isinstance(cur, col_type):
            found.append(cur)
            continue
        if hasattr(cur, "iter_expressions"):
            stack.extend(cur.iter_expressions())
    return found


def _column_key(col: Any) -> str:
    table = getattr(col, "table", "") or ""
    name = getattr(col, "name", "") or ""
    if table and name:
        return f"{table}.{name}".lower()
    return name.lower()


def _check_sql_ast(
    sql_text: str,
    rel_path: str,
    dialect: str,
    sqlglot_mod: Any,
    *,
    forbid_select_star: bool,
    forbid_ddl: set[str],
    check_group_by: bool,
    severity: Severity,
) -> list[Finding]:
    exp = sqlglot_mod.exp
    findings: list[Finding] = []
    try:
        statements = sqlglot_mod.parse(sql_text, read=dialect)
    except Exception as exc:
        line_no: int | None = None
        errors_attr = getattr(exc, "errors", None)
        if isinstance(errors_attr, list) and errors_attr and isinstance(errors_attr[0], dict):
            raw_line = errors_attr[0].get("line")
            if isinstance(raw_line, int) and raw_line >= 1:
                line_no = raw_line
        findings.append(
            Finding(
                rule_id="L2.SQL.SYNTAX",
                layer="L2_STATIC",
                scope="code",
                severity=severity,
                path=rel_path,
                line=line_no,
                message=f"SQL syntax error ({dialect}): {exc}",
                invariant=f"SQL files must parse cleanly under the '{dialect}' dialect.",
                fix_hint=f"Fix the SQL syntax error in {rel_path} for dialect '{dialect}'.",
            )
        )
        return findings

    truncate_type = getattr(exp, "TruncateTable", None) or getattr(exp, "Truncate", None)
    agg_type = getattr(exp, "AggFunc", None)
    window_type = getattr(exp, "Window", None)
    subquery_types: tuple[type[Any], ...] = tuple(
        t for t in (getattr(exp, "Select", None), getattr(exp, "Subquery", None)) if t is not None
    )
    agg_stop_types: tuple[type[Any], ...] = (
        (*subquery_types, window_type) if window_type is not None else subquery_types
    )

    for stmt in statements:
        if stmt is None:
            continue

        if "DROP" in forbid_ddl:
            for _drop in stmt.find_all(exp.Drop):
                findings.append(
                    Finding(
                        rule_id="L2.SQL.FORBIDDEN_DDL",
                        layer="L2_STATIC",
                        scope="code",
                        severity=severity,
                        path=rel_path,
                        line=1,
                        message="Forbidden DDL statement: DROP detected.",
                        invariant="Static SQL checks forbid destructive DROP/TRUNCATE DDL in query scripts.",
                        fix_hint=f"Remove DROP statement from {rel_path} or move to an explicit human-approved migration.",
                    )
                )

        if "TRUNCATE" in forbid_ddl and truncate_type is not None:
            for _trunc in stmt.find_all(truncate_type):
                findings.append(
                    Finding(
                        rule_id="L2.SQL.FORBIDDEN_DDL",
                        layer="L2_STATIC",
                        scope="code",
                        severity=severity,
                        path=rel_path,
                        line=1,
                        message="Forbidden DDL statement: TRUNCATE detected.",
                        invariant="Static SQL checks forbid destructive DROP/TRUNCATE DDL in query scripts.",
                        fix_hint=f"Remove TRUNCATE statement from {rel_path} or move to an explicit human-approved migration.",
                    )
                )

        for select_node in stmt.find_all(exp.Select):
            if forbid_select_star:
                for proj in getattr(select_node, "expressions", ()):
                    has_bare_star = isinstance(proj, exp.Star) or (
                        isinstance(proj, exp.Column) and isinstance(proj.this, exp.Star)
                    )
                    if has_bare_star:
                        findings.append(
                            Finding(
                                rule_id="L2.SQL.SELECT_STAR",
                                layer="L2_STATIC",
                                scope="code",
                                severity=severity,
                                path=rel_path,
                                line=1,
                                message="Avoid SELECT * in SQL projections.",
                                invariant="SQL queries must list explicit columns so schema drift cannot silently break downstream consumers.",
                                fix_hint=f"Replace '*' in {rel_path} with explicit column names.",
                            )
                        )

            if check_group_by and agg_type is not None:
                group_clause = select_node.args.get("group")
                proj_aggs: list[Any] = []
                for proj in getattr(select_node, "expressions", ()):
                    if _is_window_node(proj, window_type):
                        continue
                    if isinstance(proj, agg_type):
                        proj_aggs.append(proj)
                    else:
                        proj_aggs.extend(
                            _collect_nested_until_subquery(
                                proj,
                                (agg_type,),
                                agg_stop_types,
                                skip_windows=True,
                                window_type=window_type,
                            )
                        )

                if group_clause is None and not proj_aggs:
                    continue

                grouped_full: set[str] = set()
                grouped_unqualified_names: set[str] = set()
                grouped_any_col_names: set[str] = set()
                if group_clause is not None:
                    for gexpr in getattr(group_clause, "expressions", ()):
                        if hasattr(gexpr, "sql"):
                            grouped_full.add(_norm_sql(gexpr, dialect))
                        if isinstance(gexpr, exp.Column):
                            grouped_full.add(_column_key(gexpr))
                            g_name = (getattr(gexpr, "name", "") or "").lower()
                            g_table = (getattr(gexpr, "table", "") or "").lower()
                            if g_name:
                                grouped_any_col_names.add(g_name)
                                if not g_table:
                                    grouped_unqualified_names.add(g_name)

                for proj in getattr(select_node, "expressions", ()):
                    unwrapped = proj.this if isinstance(proj, exp.Alias) else proj
                    if isinstance(unwrapped, agg_type):
                        continue
                    if hasattr(unwrapped, "sql") and _norm_sql(unwrapped, dialect) in grouped_full:
                        continue
                    cols = _collect_ungrouped_columns(
                        unwrapped,
                        exp.Column,
                        (*subquery_types, agg_type),
                        grouped_full,
                        dialect,
                    )
                    for col in cols:
                        if isinstance(col.this, exp.Star):
                            continue
                        full_key = _column_key(col)
                        col_table = (getattr(col, "table", "") or "").lower()
                        short_name = (getattr(col, "name", "") or "").lower()
                        if full_key in grouped_full:
                            continue
                        if col_table:
                            if short_name and short_name in grouped_unqualified_names:
                                continue
                        elif short_name and short_name in grouped_any_col_names:
                            continue
                        findings.append(
                            Finding(
                                rule_id="L2.SQL.GROUP_BY",
                                layer="L2_STATIC",
                                scope="code",
                                severity=severity,
                                path=rel_path,
                                line=1,
                                message=f"Non-aggregated column '{col.sql(dialect=dialect)}' is missing from GROUP BY.",
                                invariant="Every non-aggregated SELECT column must appear in GROUP BY.",
                                fix_hint=(
                                    f"Add '{col.sql(dialect=dialect)}' to GROUP BY in {rel_path}, "
                                    f"or wrap it in an aggregate such as MAX({col.sql(dialect=dialect)})."
                                ),
                            )
                        )

    return findings


def _parse_sqlfluff_json(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    payload = parse_json_output(outcome.stdout)
    findings: list[Finding] = []
    if isinstance(payload, list):
        for file_entry in payload:
            if not isinstance(file_entry, dict):
                continue
            rel_path = safe_rel_path(ctx, file_entry.get("filepath"))
            violations = file_entry.get("violations")
            if not isinstance(violations, list):
                continue
            for viol in violations:
                if not isinstance(viol, dict):
                    continue
                code = str(viol.get("code") or "STYLE")
                raw_line = viol.get("start_line_no") or viol.get("line_no")
                line_no = raw_line if isinstance(raw_line, int) and raw_line >= 1 else None
                findings.append(
                    Finding(
                        rule_id=f"L2.SQL.SQLFLUFF.{code}",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path=rel_path,
                        line=line_no,
                        message=str(viol.get("description") or "SQLFluff violation"),
                        invariant=f"SQL files must satisfy SQLFluff rule {code}.",
                        fix_hint=f"Fix SQLFluff {code} in {rel_path} or run sqlfluff fix {rel_path}.",
                    )
                )

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.SQL.SQLFLUFF.EXEC",
                tool_name="sqlfluff",
                invariant="SQL files must pass sqlfluff formatting and dialect rules.",
                fix_hint="Run sqlfluff lint locally to inspect dialect or CLI errors.",
            )
        )
    return findings


@dataclass
class SqlglotAstCheck:
    """Validate SQL syntax, SELECT *, forbidden DDL, and GROUP BY completeness via sqlglot."""

    id: str = "l2.sql.sqlglot"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "sql")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _stack_section(ctx, "sql")
        if sec is None or sec.get("sqlglot_enabled") is False:
            return []

        include_globs = _str_list(sec.get("paths")) or ["**/*.sql"]
        exclude_globs = _str_list(sec.get("exclude_globs"))
        sql_files = ctx.iter_files(include_globs=include_globs, exclude_globs=exclude_globs or None)
        if not sql_files:
            return []

        sqlglot_mod = _load_sqlglot()
        if sqlglot_mod is None:
            adapter = ToolAdapter(
                rule_id="L2.SQL.SQLGLOT",
                tool_name="sqlglot",
                binary="sqlglot",
                python_module="sqlglot",
                install_hint="Install sqlglot: python -m pip install sqlglot.",
                invariant="SQL files must be parsed and checked via sqlglot AST validation.",
            )
            return [adapter.missing_tool_finding(ctx)]

        dialect = str(sec.get("dialect") or "tsql")
        forbid_star = sec.get("forbid_select_star", True) is not False
        check_group_by = sec.get("check_group_by", True) is not False
        if "forbid_ddl" in sec and sec.get("forbid_ddl") is not None:
            raw_ddl = _str_list(sec.get("forbid_ddl"))
        else:
            raw_ddl = ["DROP", "TRUNCATE"]
        forbid_ddl = {token.strip().upper() for token in raw_ddl}
        severity: Severity = "error"

        findings: list[Finding] = []
        for path in sql_files:
            rel_path = ctx.rel_path(path)
            text = path.read_text(encoding="utf-8", errors="replace")
            findings.extend(
                _check_sql_ast(
                    text,
                    rel_path,
                    dialect,
                    sqlglot_mod,
                    forbid_select_star=forbid_star,
                    forbid_ddl=forbid_ddl,
                    check_group_by=check_group_by,
                    severity=severity,
                )
            )
        return cap_findings(findings)


@dataclass
class SqlfluffCheck:
    """Run sqlfluff lint --format json in --full mode when layer2_static.sql is active."""

    id: str = "l2.sql.sqlfluff"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = False
    file_scope: FileScope = "file_scoped"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "sql")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _stack_section(ctx, "sql")
        if sec is None or sec.get("sqlfluff_enabled") is False:
            return []

        include_globs = _str_list(sec.get("paths")) or ["**/*.sql"]
        exclude_globs = _str_list(sec.get("exclude_globs"))
        sql_files = ctx.iter_files(include_globs=include_globs, exclude_globs=exclude_globs or None)
        if not sql_files:
            return []

        dialect = str(sec.get("dialect") or "").strip()
        rel_targets = [ctx.rel_path(p) for p in sql_files]

        adapter = ToolAdapter(
            rule_id="L2.SQL.SQLFLUFF",
            tool_name="sqlfluff",
            binary="sqlfluff",
            python_module="sqlfluff",
            install_hint="Install sqlfluff: python -m pip install sqlfluff.",
            invariant="SQL files must pass sqlfluff formatting and dialect rules.",
        )

        def _transform(args: tuple[str, ...]) -> Sequence[str]:
            updated = ensure_flag(args, "--format", "json")
            if dialect:
                updated = ensure_flag(updated, "--dialect", dialect)
            if ctx.changed_only or ctx.scope_files is not None or not any(tok.endswith(".sql") for tok in updated):
                updated.extend(rel_targets)
            return updated

        return adapter.run_and_parse(
            ctx,
            configured_cmd=sec.get("sqlfluff_cmd"),
            default_args=("lint",),
            transform_args=_transform,
            parser=_parse_sqlfluff_json,
        )


# ---------------------------------------------------------------------------
# Cross-language ast-grep adapter
# ---------------------------------------------------------------------------


def _parse_ast_grep_json(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    payload = parse_json_output(outcome.stdout)
    findings: list[Finding] = []
    if isinstance(payload, list):
        for item in payload:
            if not isinstance(item, dict):
                continue
            rule_id = str(item.get("ruleId") or "RULE")
            rel_path = safe_rel_path(ctx, item.get("file"))
            line_no: int | None = None
            rng = item.get("range")
            if isinstance(rng, dict):
                start = rng.get("start")
                if isinstance(start, dict) and isinstance(start.get("line"), int):
                    line_no = max(1, start["line"] + 1)

            raw_sev = str(item.get("severity") or "error").lower()
            sev: Severity
            if raw_sev in {"error", "err"}:
                sev = "error"
            elif raw_sev in {"warning", "warn"}:
                sev = "warn"
            else:
                sev = "info"

            note = str(item.get("note") or "").strip()
            replacement = str(item.get("replacement") or "").strip()
            fix_parts: list[str] = []
            if note:
                fix_parts.append(note)
            if replacement:
                fix_parts.append(f"Suggested replacement: {replacement}")
            if not fix_parts:
                fix_parts.append(f"Resolve ast-grep rule '{rule_id}' at {rel_path}.")

            findings.append(
                Finding(
                    rule_id=f"L2.AST_GREP.{rule_id}",
                    layer="L2_STATIC",
                    scope="code",
                    severity=sev,
                    path=rel_path,
                    line=line_no,
                    message=str(item.get("message") or f"ast-grep rule {rule_id} matched"),
                    invariant=f"Structural ast-grep rule '{rule_id}' must pass without ast-grep-ignore.",
                    fix_hint="\n".join(fix_parts),
                )
            )

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.AST_GREP.EXEC",
                tool_name="ast-grep",
                invariant="Declarative ast-grep structural rules in harness/project/rules/*.yml must pass.",
                fix_hint="Run ast-grep scan locally to inspect rule YAML syntax or CLI errors.",
            )
        )
    return findings


@dataclass
class AstGrepCheck:
    """Run ast-grep scan --json when configured or project YAML rules exist."""

    id: str = "l2.ast_grep"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        sec = config.layer2_static.get("ast_grep")
        return sec if isinstance(sec, Mapping) else {}

    def run(self, ctx: CheckContext) -> list[Finding]:
        raw_sec = ctx.config.layer2_static.get("ast_grep")
        sec = raw_sec if isinstance(raw_sec, dict) else {}
        if sec.get("enabled") is False:
            return []

        rules_dir_rel = str(sec.get("rules_dir") or "harness/project/rules")
        rules_dir = ctx.repo_root / rules_dir_rel
        rule_files = sorted(
            [*rules_dir.glob("*.yml"), *rules_dir.glob("*.yaml")]
        ) if rules_dir.is_dir() else []
        sgconfig = ctx.repo_root / str(sec.get("config") or "sgconfig.yml")
        has_sgconfig = sgconfig.is_file()

        if sec.get("enabled") is not True and not sec.get("cmd") and not has_sgconfig and not rule_files:
            return []

        scoped = ctx.changed_only or ctx.scope_files is not None
        changed_targets: list[str] = []
        if scoped:
            raw_targets = ctx.target_files if ctx.changed_only else (ctx.scope_files or ())
            changed_targets = [
                rel for rel in raw_targets if (ctx.repo_root / rel).is_file()
            ]
            if not changed_targets:
                return []

        adapter = ToolAdapter(
            rule_id="L2.AST_GREP",
            tool_name="ast-grep",
            binary="ast-grep",
            install_hint="Install ast-grep: npm install --save-dev @ast-grep/cli (or cargo install ast-grep).",
            invariant="Declarative ast-grep structural rules in harness/project/rules/*.yml must pass.",
        )

        def _transform(args: tuple[str, ...]) -> Sequence[str]:
            updated = list(args)
            if not updated:
                updated = ["scan"]
            if has_sgconfig:
                updated = ensure_flag(updated, "--config", str(sgconfig))
            elif rule_files and "--rule" not in updated:
                for rf in rule_files:
                    updated.extend(["--rule", str(rf)])
            updated = ensure_flag(updated, "--json")
            if scoped:
                updated.extend(changed_targets)
            return updated

        return adapter.run_and_parse(
            ctx,
            configured_cmd=sec.get("cmd"),
            default_args=("scan",),
            transform_args=_transform,
            parser=_parse_ast_grep_json,
        )


CHECKS: tuple[CheckPlugin, ...] = (
    TypeScriptTscCheck(),
    TypeScriptFastLintCheck(),
    TypeScriptEslintCheck(),
    TypeScriptDepCruiserCheck(),
    TypeScriptKnipCheck(),
    SqlglotAstCheck(),
    SqlfluffCheck(),
    AstGrepCheck(),
)
