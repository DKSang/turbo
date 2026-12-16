"""Layer 2 built-in secrets hygiene and forbidden-path checks."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Mapping

from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    CheckContext,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    RiskTier,
    Scope,
    normalize_posix_path,
    secrets_globs_config_key,
)

_MAX_SCAN_BYTES = 512 * 1024
_BINARY_EXTENSIONS: frozenset[str] = frozenset(
    {
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".bmp",
        ".ico",
        ".webp",
        ".pdf",
        ".pbix",
        ".xlsx",
        ".xlsm",
        ".xls",
        ".zip",
        ".gz",
        ".tar",
        ".7z",
        ".whl",
        ".exe",
        ".dll",
        ".so",
        ".pyd",
        ".pyc",
        ".woff",
        ".woff2",
        ".ttf",
        ".eot",
    }
)

_PLACEHOLDER_PASSWORDS: frozenset[str] = frozenset(
    {
        "changeme",
        "password",
        "your_password",
        "your-password",
        "yourpassword",
        "example",
        "placeholder",
        "redacted",
        "dummy",
        "secret",
        "test",
        "localhost",
        "none",
        "null",
    }
)

@dataclass(frozen=True)
class _SecretPattern:
    name: str
    regex: re.Pattern[str]
    group: int = 1


_SECRET_PATTERNS: tuple[_SecretPattern, ...] = (
    _SecretPattern(
        name="AWS Access Key ID",
        regex=re.compile(r"\b((?:AKIA|ASIA)[0-9A-Z]{16})\b"),
    ),
    _SecretPattern(
        name="GitHub personal access token",
        regex=re.compile(r"\b(gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b"),
    ),
    _SecretPattern(
        name="Azure Storage AccountKey",
        regex=re.compile(r"(?i)\bAccountKey\s*=\s*([A-Za-z0-9+/=]{20,})"),
    ),
    _SecretPattern(
        name="Azure SAS signature",
        regex=re.compile(r"(?i)[?&]sig=([A-Za-z0-9%+/=]{20,})"),
    ),
    _SecretPattern(
        name="Slack API token",
        regex=re.compile(r"\b(xox[baprs]-[0-9A-Za-z-]{10,})\b"),
    ),
    _SecretPattern(
        name="PEM private key header",
        regex=re.compile(
            r"(-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----)"
        ),
    ),
    _SecretPattern(
        name="Connection string password",
        regex=re.compile(
            r"(?i)\b(?:Server|Data Source|Host|Endpoint|Initial Catalog|Database|User ID|Uid)"
            r"\b[^\n;]{0,120}(?:;[^\n;]{0,120}){0,12};\s*(?:Password|Pwd)\s*=\s*(['\"]?)([^;\s'\"<>${}]{6,})\1"
        ),
        group=2,
    ),
    _SecretPattern(
        name="URI credential password",
        regex=re.compile(
            r"(?i)\b(?:postgres(?:ql)?|mysql|mssql|mongodb(?:\+srv)?|redis|rediss|amqps?|sqlserver)"
            r"://[^:/\s'\"<>]*:([^@\s'\"<>${}]{4,})@[A-Za-z0-9.-]+"
        ),
        group=1,
    ),
)


def _redact_secret(value: str) -> str:
    """Return a safe redacted prefix so raw secrets never appear in diagnostics."""
    cleaned = value.strip()
    if len(cleaned) <= 4:
        return "****"
    return f"{cleaned[:4]}***"


def _is_placeholder_secret(kind: str, value: str) -> bool:
    if kind not in {"Connection string password", "URI credential password"}:
        return False
    low = value.strip().lower()
    if low in _PLACEHOLDER_PASSWORDS:
        return True
    if low.startswith(("${", "<", "{", "%", "$")):
        return True
    if len(set(low)) == 1 and low[0] in {"*", "x", "."}:
        return True
    return False


def _matching_patterns_for_text(text: str) -> list[_SecretPattern]:
    """Cheap C-level substring gate so regexes only run when markers exist."""
    active: list[_SecretPattern] = []
    low: str | None = None
    for pat in _SECRET_PATTERNS:
        if pat.name == "AWS Access Key ID":
            if "AKIA" not in text and "ASIA" not in text:
                continue
        elif pat.name == "GitHub personal access token":
            if (
                "ghp_" not in text
                and "gho_" not in text
                and "ghu_" not in text
                and "ghs_" not in text
                and "ghr_" not in text
                and "github_pat_" not in text
            ):
                continue
        elif pat.name == "Azure Storage AccountKey":
            if low is None:
                low = text.lower()
            if "accountkey" not in low:
                continue
        elif pat.name == "Azure SAS signature":
            if low is None:
                low = text.lower()
            if "sig=" not in low:
                continue
        elif pat.name == "Slack API token":
            if "xox" not in text:
                continue
        elif pat.name == "PEM private key header":
            if "PRIVATE KEY-----" not in text:
                continue
        elif pat.name == "Connection string password":
            if low is None:
                low = text.lower()
            if "password" not in low and "pwd" not in low:
                continue
        elif pat.name == "URI credential password":
            if "://" not in text or "@" not in text:
                continue
        active.append(pat)
    return active


def _scan_text_for_secrets(
    rel_path: str,
    text: str,
    seen: set[tuple[str, int, str]],
) -> list[Finding]:
    active_patterns = _matching_patterns_for_text(text)
    if not active_patterns:
        return []
    findings: list[Finding] = []
    for pat in active_patterns:
        for match in pat.regex.finditer(text):
            raw_secret = match.group(pat.group)
            if _is_placeholder_secret(pat.name, raw_secret):
                continue
            line_no = text.count("\n", 0, match.start()) + 1
            key = (rel_path, line_no, pat.name)
            if key in seen:
                continue
            seen.add(key)
            redacted = _redact_secret(raw_secret)
            findings.append(
                Finding(
                    rule_id="L2.SEC.SECRET_LITERAL",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=rel_path,
                    line=line_no,
                    message=f"Potential {pat.name} detected ({redacted}).",
                    invariant="Credentials, tokens, and private keys must never appear in repository source or diffs.",
                    fix_hint=(
                        f"Remove the hardcoded {pat.name} ({redacted}) from {rel_path}.\n"
                        "Load credentials from environment variables or a secret manager, and rotate the exposed token."
                    ),
                )
            )
    return findings


def _scan_lines_for_secrets(
    rel_path: str,
    lines: Iterable[tuple[int, str]],
    seen: set[tuple[str, int, str]],
) -> list[Finding]:
    findings: list[Finding] = []
    for line_no, text in lines:
        for pat in _SECRET_PATTERNS:
            for match in pat.regex.finditer(text):
                raw_secret = match.group(pat.group)
                if _is_placeholder_secret(pat.name, raw_secret):
                    continue
                key = (rel_path, line_no, pat.name)
                if key in seen:
                    continue
                seen.add(key)
                redacted = _redact_secret(raw_secret)
                findings.append(
                    Finding(
                        rule_id="L2.SEC.SECRET_LITERAL",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path=rel_path,
                        line=line_no,
                        message=f"Potential {pat.name} detected ({redacted}).",
                        invariant="Credentials, tokens, and private keys must never appear in repository source or diffs.",
                        fix_hint=(
                            f"Remove the hardcoded {pat.name} ({redacted}) from {rel_path}.\n"
                            "Load credentials from environment variables or a secret manager, and rotate the exposed token."
                        ),
                    )
                )
    return findings


def _configured_full_scan_roots(ctx: CheckContext) -> tuple[str, ...] | None:
    sec_cfg = ctx.config.layer2_static.get("secrets_hygiene", {})
    if isinstance(sec_cfg, dict):
        scan_paths = sec_cfg.get("scan_paths")
        if isinstance(scan_paths, list) and scan_paths:
            return tuple(normalize_posix_path(str(p)) for p in scan_paths)
    py_cfg = ctx.config.layer2_static.get("python", {})
    if isinstance(py_cfg, dict):
        py_paths = py_cfg.get("paths")
        if isinstance(py_paths, list) and py_paths:
            roots = {normalize_posix_path(str(p)) for p in py_paths}
            roots.update({"harness", "config"})
            return tuple(sorted(roots))
    return None


class ForbiddenPathCheck:
    """Block commits or tracked/untracked files matching forbidden secret/customer paths."""

    id: str = "secrets_hygiene_paths"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return secrets_globs_config_key(config)

    def run(self, ctx: CheckContext) -> list[Finding]:
        ctx.begin_check_pass(self.id)

        if ctx.changed_only:
            candidates = sorted(set(ctx.target_files))
        elif ctx.scope_files is not None:
            candidates = [
                rel
                for rel in sorted(set(ctx.scope_files))
                if rel
                and not any(part in DEFAULT_IGNORED_DIRS for part in rel.split("/")[:-1])
                and (ctx.repo_root / rel).is_file()
            ]
        elif ctx.has_git_dir():
            git_paths = ctx.git_repo_paths()
            candidates = (
                git_paths
                if git_paths is not None
                else [ctx.rel_path(p) for p in ctx.iter_files(ignored_dirs=DEFAULT_IGNORED_DIRS)]
            )
        else:
            candidates = [ctx.rel_path(p) for p in ctx.iter_files(ignored_dirs=DEFAULT_IGNORED_DIRS)]

        findings: list[Finding] = []
        seen_paths: set[str] = set()
        for rel in candidates:
            if not rel or rel in seen_paths or not ctx.is_forbidden_secret_path(rel):
                continue
            seen_paths.add(rel)
            findings.append(
                Finding(
                    rule_id="L2.SEC.FORBIDDEN_PATH",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=rel,
                    line=None,
                    message=f"Forbidden secret or customer-data path detected: {rel}",
                    invariant="Secret files, keys, token caches, and customer payloads must stay untracked and gitignored.",
                    fix_hint=(
                        f"Unstage or remove {rel} from repository tracking.\n"
                        "Use an allowlisted template such as config/example.env without real credentials."
                    ),
                )
            )
        return findings


class SecretLiteralCheck:
    """Scan diffs (fast) or target files (full) for hardcoded secrets with prefix redaction."""

    id: str = "secrets_hygiene_literals"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        sec = config.layer2_static.get("secrets_hygiene")
        py_cfg = config.layer2_static.get("python")
        py_paths = py_cfg.get("paths") if isinstance(py_cfg, Mapping) else None
        return {
            "secrets_globs": secrets_globs_config_key(config),
            "scan_paths": sec.get("scan_paths") if isinstance(sec, Mapping) else None,
            "python_paths": py_paths,
        }

    def run(self, ctx: CheckContext) -> list[Finding]:
        ctx.begin_check_pass(self.id)
        has_git = ctx.has_git_dir()
        seen: set[tuple[str, int, str]] = set()
        findings: list[Finding] = []

        if not ctx.changed_only and ctx.scope_files is not None:
            scoped_list = [
                rel
                for rel in sorted(set(ctx.scope_files))
                if rel
                and not any(part in DEFAULT_IGNORED_DIRS for part in rel.split("/")[:-1])
                and not ctx.is_excluded_secret_path(rel)
                and os.path.splitext(rel)[1].lower() not in _BINARY_EXTENSIONS
            ]
            if not scoped_list:
                return findings
            if ctx.mode == "fast" and has_git:
                diff_lines = ctx.cached_diff_added_lines(targets=scoped_list)
                missing = [rel for rel in scoped_list if rel not in diff_lines]
                untracked = ctx.cached_untracked_set(targets=missing) if missing else set()
                for rel in scoped_list:
                    if rel in diff_lines:
                        findings.extend(_scan_lines_for_secrets(rel, diff_lines[rel], seen))
                    elif rel in untracked:
                        text = ctx.read_cached_text(rel, ctx.repo_root / rel, max_bytes=_MAX_SCAN_BYTES)
                        if text is not None:
                            findings.extend(_scan_text_for_secrets(rel, text, seen))
                return findings

            roots = _configured_full_scan_roots(ctx)
            for rel in scoped_list:
                if roots is not None and "/" in rel and not any(
                    rel == root or rel.startswith(f"{root}/") for root in roots
                ):
                    continue
                text = ctx.read_cached_text(rel, ctx.repo_root / rel, max_bytes=_MAX_SCAN_BYTES)
                if text is not None:
                    findings.extend(_scan_text_for_secrets(rel, text, seen))
            return findings

        diff_lines: dict[str, list[tuple[int, str]]] = {}
        need_diff = has_git and (ctx.changed_only or ctx.mode == "fast")
        if need_diff:
            if ctx.changed_only:
                diff_targets = [
                    rel
                    for rel in sorted(set(ctx.target_files))
                    if rel
                    and not ctx.is_excluded_secret_path(rel)
                    and Path(rel).suffix.lower() not in _BINARY_EXTENSIONS
                ]
                if diff_targets:
                    diff_lines = ctx.cached_diff_added_lines(targets=diff_targets)
            else:
                diff_lines = ctx.cached_diff_added_lines(targets=None)

        if ctx.changed_only:
            target_list = [
                rel
                for rel in sorted(set(ctx.target_files))
                if rel and not ctx.is_excluded_secret_path(rel)
            ]
            missing = [rel for rel in target_list if rel not in diff_lines]
            untracked = (
                ctx.cached_untracked_set(targets=missing) if (has_git and missing) else set()
            )
            for rel in target_list:
                if rel in diff_lines:
                    lines = [
                        (ln, txt)
                        for ln, txt in diff_lines[rel]
                        if Path(rel).suffix.lower() not in _BINARY_EXTENSIONS
                    ]
                    if lines:
                        findings.extend(_scan_lines_for_secrets(rel, lines, seen))
                elif not has_git or rel in untracked:
                    if os.path.splitext(rel)[1].lower() not in _BINARY_EXTENSIONS:
                        text = ctx.read_cached_text(rel, ctx.repo_root / rel, max_bytes=_MAX_SCAN_BYTES)
                        if text is not None:
                            findings.extend(_scan_text_for_secrets(rel, text, seen))
            return findings

        if ctx.mode == "fast" and has_git:
            for rel in sorted(diff_lines):
                if os.path.splitext(rel)[1].lower() in _BINARY_EXTENSIONS:
                    continue
                findings.extend(_scan_lines_for_secrets(rel, diff_lines[rel], seen))
            all_untracked = ctx.cached_untracked_set(targets=None)
            untracked = (
                (set(ctx.changed_files) & all_untracked) if ctx.changed_files else all_untracked
            )
            for rel in sorted(untracked):
                if os.path.splitext(rel)[1].lower() in _BINARY_EXTENSIONS:
                    continue
                text = ctx.read_cached_text(rel, ctx.repo_root / rel, max_bytes=_MAX_SCAN_BYTES)
                if text is not None:
                    findings.extend(_scan_text_for_secrets(rel, text, seen))
            return findings

        roots = _configured_full_scan_roots(ctx)
        if roots is not None:
            candidates = ctx.cached_walk_roots(roots)
        elif has_git:
            git_paths = ctx.git_repo_paths()
            candidates = (
                [(rel, ctx.repo_root / rel) for rel in git_paths]
                if git_paths is not None
                else [
                    (ctx.rel_path(p), p)
                    for p in ctx.iter_files(ignored_dirs=DEFAULT_IGNORED_DIRS)
                ]
            )
        else:
            candidates = [
                (ctx.rel_path(p), p)
                for p in ctx.iter_files(ignored_dirs=DEFAULT_IGNORED_DIRS)
            ]

        if ctx.changed_files:
            seen_rel = {rel for rel, _ in candidates}
            for rel in ctx.changed_files:
                if rel and rel not in seen_rel:
                    candidates.append((rel, ctx.repo_root / rel))
                    seen_rel.add(rel)
            candidates.sort(key=lambda pair: pair[0])

        for rel, full in candidates:
            if not rel or os.path.splitext(rel)[1].lower() in _BINARY_EXTENSIONS:
                continue
            text = ctx.read_cached_text(rel, full, max_bytes=_MAX_SCAN_BYTES)
            if text is not None:
                findings.extend(_scan_text_for_secrets(rel, text, seen))
        return findings


CHECKS = (ForbiddenPathCheck(), SecretLiteralCheck())
