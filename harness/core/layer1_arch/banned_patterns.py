"""Layer 1 structural banned-pattern and protected-baseline checks."""

from __future__ import annotations

import ast
import os
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    CheckContext,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    RiskTier,
    Scope,
    Severity,
    match_glob,
    normalize_posix_path,
)

_SQL_CLAUSE_RE = re.compile(
    r"\b(?:SELECT\s+.+?\s+FROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM)\b",
    re.IGNORECASE | re.DOTALL,
)

_DEFAULT_DRIVE_RULE: dict[str, object] = {
    "id": "L1.BAN.HARDCODED_DRIVE",
    "paths": [".mcp.json", "config/**", "*.json", "*.yaml", "*.yml", "*.toml"],
    "exclude_paths": ["harness.yaml", "harness/profiles/**", "harness/.generated/**"],
    "regex": r"(?i)(?:[A-Z]:\\|/Users/[A-Za-z0-9_.-]+/|/home/[A-Za-z0-9_.-]+/)",
    "invariant": "Committed config files must not contain machine-specific local drive or home paths.",
    "fix_hint": "Use an environment variable or repo-relative path instead of a machine-specific path.",
}

_DEFAULT_SQL_RULE: dict[str, object] = {
    "id": "L1.BAN.RAW_SQL_CONCAT",
    "paths": ["src/**/*.py", "scripts/**/*.py", "backend/**/*.py"],
    "ast_kind": "sql_fstring,sql_concat",
    "invariant": "SQL statements must use bound parameters rather than string concatenation or f-strings.",
    "fix_hint": "Parameterize SQL queries with placeholders (e.g. '?' or ':param') instead of string formatting.",
}


@dataclass(frozen=True)
class _BannedRule:
    rule_id: str
    paths: tuple[str, ...]
    exclude_paths: tuple[str, ...]
    regex: re.Pattern[str] | None
    ast_kinds: tuple[str, ...]
    severity: Severity
    invariant: str
    fix_hint: str


def _expand_braces(pattern: str) -> tuple[str, ...]:
    match = re.search(r"\{([^{}]+)\}", pattern)
    if match is None:
        return (pattern,)
    prefix = pattern[: match.start()]
    suffix = pattern[match.end() :]
    out: list[str] = []
    for alt in match.group(1).split(","):
        out.extend(_expand_braces(f"{prefix}{alt.strip()}{suffix}"))
    return tuple(out)


def _as_str_tuple(raw: object) -> tuple[str, ...]:
    if isinstance(raw, str):
        return _expand_braces(raw) if raw.strip() else ()
    if isinstance(raw, (list, tuple)):
        out: list[str] = []
        for item in raw:
            if isinstance(item, str) and item.strip():
                out.extend(_expand_braces(item))
        return tuple(out)
    return ()


_SEVERITY_MAP: dict[str, Severity] = {
    "error": "error",
    "warn": "warn",
    "info": "info",
}


def _parse_severity(raw: object) -> Severity:
    val = str(raw or "error").strip().lower()
    return _SEVERITY_MAP.get(val, "error")


def _parse_ast_kinds(raw_ast: object) -> tuple[str, ...]:
    if isinstance(raw_ast, str):
        parts = [p.strip().lower() for p in raw_ast.split(",") if p.strip()]
        return tuple(dict.fromkeys(parts))
    if isinstance(raw_ast, (list, tuple)):
        parts = [str(p).strip().lower() for p in raw_ast if isinstance(p, str) and p.strip()]
        return tuple(dict.fromkeys(parts))
    return ()


def _compile_rule(
    raw: dict[str, object],
    config_path: str,
) -> tuple[_BannedRule | None, Finding | None]:
    rule_id = str(raw.get("id", "")).strip()
    if not rule_id:
        return None, None
    paths = _as_str_tuple(raw.get("paths")) or ("**/*",)
    exclude_paths = _as_str_tuple(raw.get("exclude_paths")) + _as_str_tuple(raw.get("exclude_glob"))
    raw_regex = raw.get("regex")
    compiled: re.Pattern[str] | None = None
    if isinstance(raw_regex, str) and raw_regex:
        try:
            compiled = re.compile(raw_regex)
        except re.error as exc:
            return None, Finding(
                rule_id="L1.BAN.INVALID_CONFIG",
                layer="L1_ARCH",
                scope="code",
                severity="error",
                path=config_path,
                line=None,
                message=f"Invalid regex in banned_patterns rule '{rule_id}': {raw_regex!r} ({exc}).",
                invariant="All configured banned_patterns regular expressions must compile cleanly.",
                fix_hint=f"Fix the regular expression syntax for rule '{rule_id}' in {config_path} (error: {exc}).",
            )
    ast_kinds = _parse_ast_kinds(raw.get("ast_kind") or raw.get("ast_rule"))
    if compiled is None and not ast_kinds:
        return None, None
    fix_hint = str(
        raw.get("fix_hint") or f"Remove or refactor code matching banned pattern {rule_id}."
    ).strip()
    invariant = str(
        raw.get("invariant")
        or f"Repository files matching {', '.join(paths)} must satisfy {rule_id}."
    ).strip()
    return (
        _BannedRule(
            rule_id=rule_id,
            paths=paths,
            exclude_paths=exclude_paths,
            regex=compiled,
            ast_kinds=ast_kinds,
            severity=_parse_severity(raw.get("severity")),
            invariant=invariant,
            fix_hint=fix_hint,
        ),
        None,
    )


def _collect_rules(ctx: CheckContext) -> tuple[list[_BannedRule], list[Finding]]:
    raw_list = ctx.config.layer1_arch.get("banned_patterns")
    config_path = ctx.config.source_path or "harness.yaml"
    rules: list[_BannedRule] = []
    config_findings: list[Finding] = []
    seen_ids: set[str] = set()

    if isinstance(raw_list, list):
        for entry in raw_list:
            if not isinstance(entry, dict):
                continue
            parsed, err_finding = _compile_rule(entry, config_path)
            if err_finding is not None:
                config_findings.append(err_finding)
                raw_id = str(entry.get("id", "")).strip()
                if raw_id:
                    seen_ids.add(raw_id)
            elif parsed is not None:
                rules.append(parsed)
                seen_ids.add(parsed.rule_id)

    for builtin in (_DEFAULT_DRIVE_RULE, _DEFAULT_SQL_RULE):
        b_id = str(builtin["id"])
        if b_id not in seen_ids:
            parsed, _ = _compile_rule(builtin, config_path)
            if parsed is not None:
                rules.append(parsed)
                seen_ids.add(parsed.rule_id)

    return rules, config_findings


def _glob_prefix(pattern: str) -> str:
    norm = normalize_posix_path(pattern)
    parts = norm.split("/")
    prefix_parts: list[str] = []
    for part in parts:
        if any(ch in part for ch in ("*", "?", "[")):
            break
        prefix_parts.append(part)
    return "/".join(prefix_parts)


def _walk_files(
    ctx: CheckContext,
    include_globs: Sequence[str],
    exclude_globs: Sequence[str],
) -> list[tuple[str, Path]]:
    if ctx.changed_only or ctx.scope_files is not None:
        paths = ctx.iter_files(include_globs=include_globs, exclude_globs=exclude_globs)
        return [(ctx.rel_path(p), p) for p in paths]

    prefixes = sorted({_glob_prefix(pat) for pat in include_globs})
    pruned: list[str] = []
    for pref in prefixes:
        if "" in pruned:
            break
        if any(pref == existing or pref.startswith(f"{existing}/") for existing in pruned):
            continue
        pruned.append(pref)

    seen: set[str] = set()
    results: list[tuple[str, Path]] = []

    def _maybe_add(full: Path, rel: str) -> None:
        if rel in seen:
            return
        if include_globs and not any(match_glob(rel, pat) for pat in include_globs):
            return
        if exclude_globs and any(match_glob(rel, pat) for pat in exclude_globs):
            return
        seen.add(rel)
        results.append((rel, full))

    for pref in pruned:
        start = ctx.repo_root if not pref else ctx.repo_root / pref
        if start.is_file():
            _maybe_add(start, normalize_posix_path(start, ctx.repo_root))
            continue
        if not start.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(start):
            dirnames[:] = sorted(d for d in dirnames if d not in DEFAULT_IGNORED_DIRS)
            rel_dir_raw = os.path.relpath(dirpath, ctx.repo_root)
            rel_dir = "" if rel_dir_raw == "." else rel_dir_raw.replace("\\", "/")
            base = Path(dirpath)
            for fname in sorted(filenames):
                rel = f"{rel_dir}/{fname}" if rel_dir else fname
                _maybe_add(base / fname, rel)

    results.sort(key=lambda item: item[0])
    return results


def _find_ast_violations(source: str, rel_path: str, ast_kind: str) -> list[tuple[int, str]]:
    try:
        tree = ast.parse(source, filename=rel_path)
    except SyntaxError:
        return []

    hits: list[tuple[int, str]] = []
    if ast_kind in {"sql_fstring", "fstring_sql"}:
        for node in ast.walk(tree):
            if isinstance(node, ast.JoinedStr):
                prefix_parts: list[str] = []
                has_expr = False
                for v in node.values:
                    if isinstance(v, ast.FormattedValue):
                        has_expr = True
                        break
                    if isinstance(v, ast.Constant) and isinstance(v.value, str):
                        prefix_parts.append(v.value)
                if not has_expr:
                    continue
                literal_prefix = "".join(prefix_parts)
                if _SQL_CLAUSE_RE.search(literal_prefix):
                    hits.append((node.lineno, "Unparameterized SQL f-string interpolation detected."))
    elif ast_kind == "sql_concat":
        visited_binops: set[int] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
                if id(node) in visited_binops:
                    continue
                operands: list[ast.expr] = []
                stack: list[ast.expr] = [node]
                while stack:
                    cur = stack.pop()
                    if isinstance(cur, ast.BinOp) and isinstance(cur.op, ast.Add):
                        visited_binops.add(id(cur))
                        stack.append(cur.right)
                        stack.append(cur.left)
                    else:
                        operands.append(cur)
                if not any(not isinstance(op, ast.Constant) for op in operands):
                    continue
                const_text = "".join(
                    op.value
                    for op in operands
                    if isinstance(op, ast.Constant) and isinstance(op.value, str)
                )
                if _SQL_CLAUSE_RE.search(const_text):
                    hits.append((node.lineno, "Raw SQL string concatenation detected."))
    elif ast_kind == "shell_true":
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                for kw in node.keywords:
                    if (
                        kw.arg == "shell"
                        and isinstance(kw.value, ast.Constant)
                        and kw.value.value is True
                    ):
                        hits.append((node.lineno, "Subprocess call with shell=True is banned."))
                if isinstance(node.func, ast.Attribute) and node.func.attr == "system":
                    if isinstance(node.func.value, ast.Name) and node.func.value.id == "os":
                        hits.append((node.lineno, "os.system() is banned; use subprocess.run([...])."))
    elif ast_kind == "eval_exec":
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                if node.func.id in {"eval", "exec"}:
                    hits.append((node.lineno, f"Dynamic '{node.func.id}()' call is banned."))

    hits.sort(key=lambda item: item[0])
    return hits


def _scan_file_with_rule(
    rel: str,
    full: Path,
    rule: _BannedRule,
    text_cache: dict[str, str | None],
) -> list[Finding]:
    if rel in text_cache:
        text = text_cache[rel]
    else:
        try:
            raw_bytes = full.read_bytes()
        except OSError:
            text_cache[rel] = None
            return []
        if b"\x00" in raw_bytes[:4096]:
            text_cache[rel] = None
            return []
        text = raw_bytes.decode("utf-8", errors="replace")
        text_cache[rel] = text
    if text is None:
        return []

    findings: list[Finding] = []
    seen_lines: set[int] = set()
    is_json = full.suffix.lower() == ".json"

    if rule.regex is not None:
        for line_no, line in enumerate(text.splitlines(), start=1):
            matched = rule.regex.search(line) is not None
            if not matched and is_json and "\\\\" in line:
                matched = rule.regex.search(line.replace("\\\\", "\\")) is not None
            if matched:
                seen_lines.add(line_no)
                findings.append(
                    Finding(
                        rule_id=rule.rule_id,
                        layer="L1_ARCH",
                        scope="code",
                        severity=rule.severity,
                        path=rel,
                        line=line_no,
                        message=f"Matched banned pattern {rule.rule_id}.",
                        invariant=rule.invariant,
                        fix_hint=rule.fix_hint,
                    )
                )

    if rule.ast_kinds and full.suffix.lower() == ".py":
        for ast_kind in rule.ast_kinds:
            for line_no, desc in _find_ast_violations(text, rel, ast_kind):
                if line_no in seen_lines:
                    continue
                seen_lines.add(line_no)
                findings.append(
                    Finding(
                        rule_id=rule.rule_id,
                        layer="L1_ARCH",
                        scope="code",
                        severity=rule.severity,
                        path=rel,
                        line=line_no,
                        message=desc,
                        invariant=rule.invariant,
                        fix_hint=rule.fix_hint,
                    )
                )

    return findings


def _git_working_and_staged_paths(
    repo_root: Path,
    pathspecs: Sequence[str] = (),
) -> list[str]:
    if not (repo_root / ".git").exists():
        return []
    cmd = ["git", "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"]
    clean_specs = [p for p in pathspecs if p]
    if clean_specs:
        cmd.append("--")
        if os.name == "nt":
            cmd.extend(p if p.startswith(":(") else f":(icase){p}" for p in clean_specs)
        else:
            cmd.extend(clean_specs)
    paths: set[str] = set()
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []

    if proc.returncode == 0:
        tokens = proc.stdout.split("\0")
        idx = 0
        while idx < len(tokens):
            entry = tokens[idx]
            idx += 1
            if len(entry) < 4:
                continue
            status = entry[:2]
            raw_path = entry[3:]
            if raw_path:
                paths.add(normalize_posix_path(raw_path))
            if ("R" in status or "C" in status) and idx < len(tokens):
                orig_path = tokens[idx]
                idx += 1
                if orig_path:
                    paths.add(normalize_posix_path(orig_path))
    return sorted(paths)


def _has_invalid_banned_regex(entries: Sequence[object]) -> bool:
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        raw_regex = entry.get("regex")
        if isinstance(raw_regex, str) and raw_regex:
            try:
                re.compile(raw_regex)
            except re.error:
                return True
    return False


class BannedPatternsCheck:
    """Layer 1 check evaluating declarative and built-in structural banned patterns."""

    id: str = "L1.BAN.PATTERNS"
    layer: Layer = "L1_ARCH"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        raw_list = config.layer1_arch.get("banned_patterns")
        entries = list(raw_list) if isinstance(raw_list, list) else []
        return {
            "banned_patterns": entries,
            "source_path": (config.source_path or "harness.yaml") if _has_invalid_banned_regex(entries) else "",
        }

    def run(self, ctx: CheckContext) -> list[Finding]:
        rules, findings = _collect_rules(ctx)
        text_cache: dict[str, str | None] = {}
        for rule in rules:
            for rel, full in _walk_files(ctx, rule.paths, rule.exclude_paths):
                findings.extend(_scan_file_with_rule(rel, full, rule, text_cache))
        return findings


class ProtectedBaselineCheck:
    """Layer 1 check blocking direct edits to protected baseline directories in git diffs."""

    id: str = "L1.BAN.PROTECTED_BASELINE"
    layer: Layer = "L1_ARCH"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return list(config.anti_tamper.protected_baseline_paths)

    def run(self, ctx: CheckContext) -> list[Finding]:
        patterns = ctx.config.anti_tamper.protected_baseline_paths
        if not patterns:
            return []

        candidates: set[str] = set(ctx.changed_files)
        if (ctx.repo_root / ".git").exists():
            prefixes = [_glob_prefix(pat) for pat in patterns]
            pathspecs = [] if any(not p for p in prefixes) else sorted(set(prefixes))
            candidates.update(_git_working_and_staged_paths(ctx.repo_root, pathspecs))
        findings: list[Finding] = []
        for rel in sorted(candidates):
            if any(match_glob(rel, pat) for pat in patterns):
                findings.append(
                    Finding(
                        rule_id="L1.BAN.PROTECTED_BASELINE",
                        layer="L1_ARCH",
                        scope="code",
                        severity="error",
                        path=rel,
                        line=None,
                        message=f"Direct modification to protected baseline path '{rel}' is forbidden.",
                        invariant="Protected baseline paths must remain read-only during automated or feature work.",
                        fix_hint=(
                            "Revert edits to this baseline path (git checkout -- <path>) or copy "
                            "into a separate variant directory if a new baseline is intended."
                        ),
                    )
                )
        return findings


CHECKS: tuple[BannedPatternsCheck | ProtectedBaselineCheck, ...] = (
    BannedPatternsCheck(),
    ProtectedBaselineCheck(),
)
