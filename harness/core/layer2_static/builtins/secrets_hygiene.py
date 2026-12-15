"""Layer 2 built-in secrets hygiene and forbidden-path checks."""

from __future__ import annotations

import os
import re
import stat
import subprocess
import weakref
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, Sequence

from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    CheckContext,
    FileScope,
    Finding,
    Layer,
    Scope,
    glob_to_regex,
    normalize_posix_path,
)

DEFAULT_DENY_GLOBS: tuple[str, ...] = (
    ".env",
    "**/.env",
    "**/msal_cache.json",
    "**/.msal_cache.json",
    "customer/**",
    "docs/assets/payload-customer/**",
    "**/*.pem",
    "**/*.key",
)

DEFAULT_ALLOW_EXAMPLE_GLOBS: tuple[str, ...] = (
    "**/example.env",
    "**/.env.example",
    "**/.env.sample",
)

_MAX_SCAN_BYTES = 512 * 1024
_MAX_CONTEXT_CACHE = 16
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

_DIFF_HEADER_RE = re.compile(r"^\+\+\+ b/(.+)$")
_HUNK_HEADER_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")
_BRACKET_CLASS_RE = re.compile(r"\[[^\]]*\]")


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


@dataclass(frozen=True)
class _CompiledGlobs:
    regex: re.Pattern[str]
    prefilter_rx: re.Pattern[str] | None
    always_false: bool


def _strip_dot_slash_prefix(path: str) -> str:
    while path.startswith("./"):
        path = path[2:]
    return path


def _extract_fast_affixes(pat: str) -> tuple[str | None, str | None, str | None]:
    """Return a guaranteed literal (prefix, suffix, substring) for a glob."""
    norm = _strip_dot_slash_prefix(pat.replace("\\", "/"))
    if not norm:
        return None, None, None
    if norm.endswith("/**") and not any(ch in norm[:-3] for ch in "*?[]"):
        return norm[:-3], None, None
    last_wild = max((norm.rfind(ch) for ch in "*?[]"), default=-1)
    if last_wild == -1:
        return None, norm, None
    tail = norm[last_wild + 1 :].lstrip("/")
    if tail and "/" not in tail:
        return None, tail, None
    stripped = _BRACKET_CLASS_RE.sub("/", norm)
    chunks = [chunk for chunk in re.split(r"[*?\[\]/]+", stripped) if len(chunk) >= 2]
    if chunks:
        return None, None, max(chunks, key=len)
    return None, None, None


def _compile_glob_set(patterns: Sequence[str]) -> _CompiledGlobs:
    case_sensitive = os.name != "nt"
    if not patterns:
        return _CompiledGlobs(
            regex=re.compile(r"\A(?!x)x\Z"),
            prefilter_rx=None,
            always_false=True,
        )
    parts: list[str] = []
    pre_parts: list[str] = []
    can_prefilter = True

    for pat in patterns:
        expanded = f"**/{pat}" if "/" not in pat else pat
        parts.append(glob_to_regex(expanded, case_sensitive=case_sensitive).pattern)
        if can_prefilter:
            pref, suf, sub = _extract_fast_affixes(expanded)
            if pref is not None:
                pre_parts.append(f"^{re.escape(pref)}")
            elif suf is not None:
                pre_parts.append(f"{re.escape(suf)}$")
            elif sub is not None:
                pre_parts.append(re.escape(sub))
            else:
                can_prefilter = False

    flags = 0 if case_sensitive else re.IGNORECASE
    prefilter_rx = re.compile("|".join(pre_parts), flags) if (can_prefilter and pre_parts) else None
    return _CompiledGlobs(
        regex=re.compile("|".join(parts), flags),
        prefilter_rx=prefilter_rx,
        always_false=False,
    )


def _matches_compiled_globs(rel_path: str, compiled: _CompiledGlobs) -> bool:
    if compiled.always_false:
        return False
    if compiled.prefilter_rx is not None and compiled.prefilter_rx.search(rel_path) is None:
        return False
    return compiled.regex.match(rel_path) is not None


@dataclass
class _ContextCache:
    ref: weakref.ref[CheckContext]
    seen_plugins: set[str] = field(default_factory=set)
    globs: tuple[_CompiledGlobs, _CompiledGlobs] | None = None
    has_git: bool | None = None
    cached_git_paths: list[str] | None = None
    untracked_all: set[str] | None = None
    diff_added: dict[str, list[tuple[int, str]]] | None = None
    diff_covered_targets: frozenset[str] | None = None
    untracked_checked_targets: dict[str, bool] = field(default_factory=dict)
    dir_walk_cache: dict[str, list[tuple[str, Path]]] = field(default_factory=dict)
    full_walk_cache: list[tuple[str, Path]] | None = None
    text_cache: dict[str, str | None] = field(default_factory=dict)
    py_comments_cache: dict[str, list[tuple[int, str, bool]]] = field(default_factory=dict)


_CONTEXT_CACHE: dict[int, _ContextCache] = {}


def _get_context_cache(ctx: CheckContext, plugin_id: str | None = None) -> _ContextCache:
    key = id(ctx)
    entry = _CONTEXT_CACHE.get(key)
    if entry is not None:
        alive = entry.ref()
        if alive is not ctx or (plugin_id is not None and plugin_id in entry.seen_plugins):
            _CONTEXT_CACHE.pop(key, None)
            entry = None
    if entry is None:
        if len(_CONTEXT_CACHE) >= _MAX_CONTEXT_CACHE:
            _CONTEXT_CACHE.pop(next(iter(_CONTEXT_CACHE)))

        def _evict(_ref: weakref.ref[CheckContext], k: int = key) -> None:
            _CONTEXT_CACHE.pop(k, None)

        entry = _ContextCache(ref=weakref.ref(ctx, _evict))
        _CONTEXT_CACHE[key] = entry
    if plugin_id is not None:
        entry.seen_plugins.add(plugin_id)
    return entry


def begin_check_context(ctx: CheckContext, plugin_id: str) -> None:
    """Register a plugin pass on ctx and invalidate stale cache if rerun on same ctx."""
    _get_context_cache(ctx, plugin_id)


def has_git_dir(ctx: CheckContext) -> bool:
    """Return whether ctx.repo_root contains a .git entry (cached per CheckContext)."""
    cache = _get_context_cache(ctx)
    if cache.has_git is None:
        cache.has_git = (ctx.repo_root / ".git").exists()
    return cache.has_git


def _run_git_bytes(repo_root: Path, args: Sequence[str]) -> bytes | None:
    try:
        proc = subprocess.run(
            ["git", "-c", "core.quotepath=false", *args],
            cwd=str(repo_root),
            capture_output=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout


def _fast_rel_posix(raw: str) -> str:
    if "\\" not in raw and "//" not in raw and "/." not in raw and not raw.startswith("./"):
        return raw
    return normalize_posix_path(raw)


def _decode_nul_paths(out: bytes) -> list[str]:
    text = out.decode("utf-8", errors="replace")
    if "\\" not in text and "//" not in text and "/." not in text and not text.startswith("./"):
        return [item for item in text.split("\x00") if item]
    return [_fast_rel_posix(item) for item in text.split("\x00") if item]


def _git_cached_paths(repo_root: Path) -> list[str] | None:
    out = _run_git_bytes(repo_root, ["ls-files", "--cached", "-z"])
    if out is None:
        return None
    return _decode_nul_paths(out)


def _git_status_untracked_paths(repo_root: Path) -> set[str] | None:
    out = _run_git_bytes(repo_root, ["status", "--porcelain=v1", "-z", "-uall"])
    if out is None:
        return None
    text = out.decode("utf-8", errors="replace")
    tokens = text.split("\x00")
    untracked: set[str] = set()
    i = 0
    n = len(tokens)
    while i < n:
        entry = tokens[i]
        if len(entry) >= 4:
            status = entry[:2]
            path = entry[3:]
            if status == "??" and path:
                untracked.add(_fast_rel_posix(path))
            if "R" in status or "C" in status:
                i += 2
                continue
        i += 1
    return untracked


def _git_repo_paths(ctx: CheckContext) -> list[str] | None:
    cache = _get_context_cache(ctx)
    if cache.cached_git_paths is None:
        cached = _git_cached_paths(ctx.repo_root)
        if cached is None:
            return None
        untracked = get_cached_untracked_set(ctx, targets=None)
        if untracked:
            seen = set(cached)
            combined = list(cached)
            for rel in sorted(untracked):
                if rel not in seen:
                    combined.append(rel)
            cache.cached_git_paths = combined
        else:
            cache.cached_git_paths = cached
    return cache.cached_git_paths


def get_cached_untracked_set(
    ctx: CheckContext,
    *,
    targets: Sequence[str] | None = None,
) -> set[str]:
    """Return untracked non-ignored repo paths (filtered to targets when provided)."""
    if not has_git_dir(ctx):
        return set()
    cache = _get_context_cache(ctx)
    if cache.untracked_all is not None:
        return cache.untracked_all

    if targets is None:
        status_untracked = _git_status_untracked_paths(ctx.repo_root)
        if status_untracked is not None:
            cache.untracked_all = status_untracked
            return status_untracked
        out = _run_git_bytes(ctx.repo_root, ["ls-files", "--others", "--exclude-standard", "-z"])
        cache.untracked_all = set(_decode_nul_paths(out)) if out else set()
        return cache.untracked_all

    unchecked = [
        rel
        for rel in sorted(set(targets))
        if rel and rel not in cache.untracked_checked_targets and not is_excluded_secret_path(ctx, rel)
    ]
    if unchecked:
        out = _run_git_bytes(
            ctx.repo_root,
            ["ls-files", "--others", "--exclude-standard", "-z", "--", *unchecked],
        )
        found = set(_decode_nul_paths(out)) if out else set()
        for rel in unchecked:
            cache.untracked_checked_targets[rel] = rel in found
    return {rel for rel, is_untracked in cache.untracked_checked_targets.items() if is_untracked}


def _parse_git_diff_added_lines(
    repo_root: Path,
    *,
    targets: Sequence[str] | None = None,
) -> dict[str, list[tuple[int, str]]]:
    tail: list[str] = ["--", *targets] if targets else []
    out = _run_git_bytes(repo_root, ["diff", "HEAD", "-U0", "--no-color", *tail])
    if out is None:
        # Unborn HEAD (no commits yet): combine staged and unstaged diffs.
        combined: dict[str, list[tuple[int, str]]] = {}
        for extra_args in (
            ["diff", "--cached", "-U0", "--no-color", *tail],
            ["diff", "-U0", "--no-color", *tail],
        ):
            part = _run_git_bytes(repo_root, extra_args)
            if part:
                for k, v in _parse_unified_diff_bytes(part).items():
                    combined.setdefault(k, []).extend(v)
        return combined
    return _parse_unified_diff_bytes(out)


def _parse_unified_diff_bytes(out: bytes) -> dict[str, list[tuple[int, str]]]:
    text = out.decode("utf-8", errors="replace")
    added: dict[str, list[tuple[int, str]]] = {}
    current_path: str | None = None
    current_line = 0

    for line in text.splitlines():
        if line.startswith("diff --git "):
            current_path = None
            current_line = 0
            continue
        if line.startswith("--- "):
            continue
        header_match = _DIFF_HEADER_RE.match(line)
        if header_match:
            raw_p = header_match.group(1)
            if raw_p == "/dev/null":
                current_path = None
            else:
                if raw_p.startswith('"') and raw_p.endswith('"'):
                    raw_p = raw_p[1:-1]
                current_path = _fast_rel_posix(raw_p)
            continue
        if line.startswith("+++ "):
            current_path = None
            continue
        hunk_match = _HUNK_HEADER_RE.match(line)
        if hunk_match:
            current_line = int(hunk_match.group(1))
            continue
        if current_path is None or current_line < 1:
            continue
        if line.startswith("+"):
            added.setdefault(current_path, []).append((current_line, line[1:]))
            current_line += 1
        elif line.startswith(("-", "\\")):
            continue
        else:
            current_line += 1
    return added


def _secrets_globs(
    ctx: CheckContext,
) -> tuple[_CompiledGlobs, _CompiledGlobs]:
    cache = _get_context_cache(ctx)
    if cache.globs is not None:
        return cache.globs
    sec_cfg = ctx.config.layer2_static.get("secrets_hygiene", {})
    raw_deny = sec_cfg.get("deny_read_write_globs") if isinstance(sec_cfg, dict) else None
    raw_allow = sec_cfg.get("allow_example_globs") if isinstance(sec_cfg, dict) else None

    deny_list = tuple(raw_deny) if isinstance(raw_deny, list) and raw_deny else DEFAULT_DENY_GLOBS
    allow_list = (
        tuple(raw_allow) if isinstance(raw_allow, list) else DEFAULT_ALLOW_EXAMPLE_GLOBS
    )
    compiled = (_compile_glob_set(deny_list), _compile_glob_set(allow_list))
    cache.globs = compiled
    return compiled


def _is_forbidden_path(
    rel_path: str,
    deny_globs: _CompiledGlobs,
    allow_globs: _CompiledGlobs,
) -> bool:
    if not _matches_compiled_globs(rel_path, deny_globs):
        return False
    return not _matches_compiled_globs(rel_path, allow_globs)


def is_excluded_secret_path(ctx: CheckContext, rel_path: str) -> bool:
    """Return True if rel_path is under .claude/ or matches deny_read_write_globs."""
    if not rel_path or rel_path == ".claude" or rel_path.startswith(".claude/"):
        return True
    deny_globs, allow_globs = _secrets_globs(ctx)
    return _is_forbidden_path(rel_path, deny_globs, allow_globs)


def get_cached_diff_added_lines(
    ctx: CheckContext,
    *,
    targets: Sequence[str] | None = None,
) -> dict[str, list[tuple[int, str]]]:
    """Return added diff lines per file, excluding forbidden paths before invoking git."""
    if not has_git_dir(ctx):
        return {}
    cache = _get_context_cache(ctx)

    if targets is None:
        if cache.diff_added is not None and cache.diff_covered_targets is None:
            return cache.diff_added
        raw = _parse_git_diff_added_lines(ctx.repo_root, targets=None)
        filtered = {
            rel: entries for rel, entries in raw.items() if not is_excluded_secret_path(ctx, rel)
        }
        cache.diff_added = filtered
        cache.diff_covered_targets = None
        return filtered

    safe_targets = [
        rel
        for rel in sorted(set(targets))
        if rel and not is_excluded_secret_path(ctx, rel)
    ]
    if not safe_targets:
        return {}

    if cache.diff_added is not None:
        if cache.diff_covered_targets is None:
            return cache.diff_added
        missing = [rel for rel in safe_targets if rel not in cache.diff_covered_targets]
        if not missing:
            return cache.diff_added
        extra = _parse_git_diff_added_lines(ctx.repo_root, targets=missing)
        for rel, entries in extra.items():
            if not is_excluded_secret_path(ctx, rel):
                cache.diff_added[rel] = entries
        cache.diff_covered_targets = cache.diff_covered_targets | frozenset(missing)
        return cache.diff_added

    raw = _parse_git_diff_added_lines(ctx.repo_root, targets=safe_targets)
    cache.diff_added = {
        rel: entries for rel, entries in raw.items() if not is_excluded_secret_path(ctx, rel)
    }
    cache.diff_covered_targets = frozenset(safe_targets)
    return cache.diff_added


def get_cached_diff_added_line_numbers(
    ctx: CheckContext,
    *,
    targets: Sequence[str] | None = None,
) -> dict[str, set[int]]:
    """Return added 1-based line numbers per file from the shared git diff cache."""
    raw = get_cached_diff_added_lines(ctx, targets=targets)
    return {rel: {ln for ln, _ in entries} for rel, entries in raw.items()}


def _walk_single_root(repo_root: Path, root: str) -> list[tuple[str, Path]]:
    base = repo_root / root
    if not base.is_dir():
        return []
    out: list[tuple[str, Path]] = []
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if d not in DEFAULT_IGNORED_DIRS and d != ".claude"]
        rel_dir = _fast_rel_posix(os.path.relpath(dirpath, repo_root).replace("\\", "/"))
        dir_path = Path(dirpath)
        for fname in filenames:
            rel = f"{rel_dir}/{fname}" if rel_dir != "." else fname
            out.append((rel, dir_path / fname))
    out.sort(key=lambda pair: pair[0])
    return out


def get_cached_code_files(
    ctx: CheckContext,
    roots: tuple[str, ...] | None,
    exts: frozenset[str],
) -> list[tuple[str, Path]]:
    """Return sorted (rel_path, full_path) pairs excluding forbidden secret paths."""
    if ctx.changed_only or ctx.scope_files is not None:
        raw_targets = ctx.target_files if ctx.changed_only else (ctx.scope_files or ())
        out: list[tuple[str, Path]] = []
        for rel in sorted(set(raw_targets)):
            if not rel:
                continue
            if any(part in DEFAULT_IGNORED_DIRS or part == ".claude" for part in rel.split("/")[:-1]):
                continue
            if (
                not ctx.changed_only
                and roots is not None
                and not any(rel == root or rel.startswith(f"{root}/") for root in roots)
            ):
                continue
            if is_excluded_secret_path(ctx, rel):
                continue
            if Path(rel).suffix.lower() not in exts:
                continue
            full = ctx.repo_root / rel
            if full.is_file():
                out.append((rel, full))
        return out

    cache = _get_context_cache(ctx)
    if roots is not None:
        out = []
        for root in roots:
            entries = cache.dir_walk_cache.get(root)
            if entries is None:
                entries = _walk_single_root(ctx.repo_root, root)
                cache.dir_walk_cache[root] = entries
            for rel, full in entries:
                if os.path.splitext(rel)[1].lower() not in exts:
                    continue
                if is_excluded_secret_path(ctx, rel):
                    continue
                out.append((rel, full))
        out.sort(key=lambda pair: pair[0])
        return out

    if cache.full_walk_cache is None:
        cache.full_walk_cache = [
            (ctx.rel_path(full), full)
            for full in ctx.iter_files(ignored_dirs=DEFAULT_IGNORED_DIRS)
        ]
    return [
        (rel, full)
        for rel, full in cache.full_walk_cache
        if os.path.splitext(rel)[1].lower() in exts and not is_excluded_secret_path(ctx, rel)
    ]


def get_py_comments_cache(ctx: CheckContext) -> dict[str, list[tuple[int, str, bool]]]:
    """Return the per-CheckContext Python comments cache shared across Layer 2 builtins."""
    return _get_context_cache(ctx).py_comments_cache


def read_cached_text(
    ctx: CheckContext,
    rel_path: str,
    full_path: Path,
    *,
    max_bytes: int | None = None,
) -> str | None:
    """Read and cache UTF-8 file text once per CheckContext, refusing forbidden paths."""
    if is_excluded_secret_path(ctx, rel_path):
        return None
    cache = _get_context_cache(ctx)
    if rel_path in cache.text_cache:
        cached = cache.text_cache[rel_path]
        if cached is None or max_bytes is None or len(cached.encode("utf-8", errors="replace")) <= max_bytes:
            return cached
        return None

    try:
        st = full_path.stat()
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode) or st.st_size == 0:
        return None
    if max_bytes is not None and st.st_size > max_bytes:
        return None

    try:
        raw = full_path.read_bytes()
    except OSError:
        return None
    if b"\x00" in raw[:8192]:
        cache.text_cache[rel_path] = None
        return None
    text = raw.decode("utf-8", errors="replace")
    cache.text_cache[rel_path] = text
    return text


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


def _walk_roots_rel_paths(ctx: CheckContext, roots: tuple[str, ...]) -> list[tuple[str, Path]]:
    cache = _get_context_cache(ctx)
    out: list[tuple[str, Path]] = []
    # Root-level files when scanning configured project roots.
    try:
        for entry in os.scandir(ctx.repo_root):
            if entry.is_file():
                out.append((entry.name, Path(entry.path)))
    except OSError:
        pass
    for root in roots:
        entries = cache.dir_walk_cache.get(root)
        if entries is None:
            entries = _walk_single_root(ctx.repo_root, root)
            cache.dir_walk_cache[root] = entries
        out.extend(entries)
    out.sort(key=lambda pair: pair[0])
    return out


class ForbiddenPathCheck:
    """Block commits or tracked/untracked files matching forbidden secret/customer paths."""

    id: str = "secrets_hygiene_paths"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def run(self, ctx: CheckContext) -> list[Finding]:
        begin_check_context(ctx, self.id)
        deny_globs, allow_globs = _secrets_globs(ctx)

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
        elif has_git_dir(ctx):
            git_paths = _git_repo_paths(ctx)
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
            if not rel or rel in seen_paths or not _is_forbidden_path(rel, deny_globs, allow_globs):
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

    def run(self, ctx: CheckContext) -> list[Finding]:
        begin_check_context(ctx, self.id)
        has_git = has_git_dir(ctx)
        seen: set[tuple[str, int, str]] = set()
        findings: list[Finding] = []

        if not ctx.changed_only and ctx.scope_files is not None:
            scoped_list = [
                rel
                for rel in sorted(set(ctx.scope_files))
                if rel
                and not any(part in DEFAULT_IGNORED_DIRS for part in rel.split("/")[:-1])
                and not is_excluded_secret_path(ctx, rel)
                and os.path.splitext(rel)[1].lower() not in _BINARY_EXTENSIONS
            ]
            if not scoped_list:
                return findings
            if ctx.mode == "fast" and has_git:
                diff_lines = get_cached_diff_added_lines(ctx, targets=scoped_list)
                missing = [rel for rel in scoped_list if rel not in diff_lines]
                untracked = get_cached_untracked_set(ctx, targets=missing) if missing else set()
                for rel in scoped_list:
                    if rel in diff_lines:
                        findings.extend(_scan_lines_for_secrets(rel, diff_lines[rel], seen))
                    elif rel in untracked:
                        text = read_cached_text(ctx, rel, ctx.repo_root / rel, max_bytes=_MAX_SCAN_BYTES)
                        if text is not None:
                            findings.extend(_scan_text_for_secrets(rel, text, seen))
                return findings

            roots = _configured_full_scan_roots(ctx)
            for rel in scoped_list:
                if roots is not None and "/" in rel and not any(
                    rel == root or rel.startswith(f"{root}/") for root in roots
                ):
                    continue
                text = read_cached_text(ctx, rel, ctx.repo_root / rel, max_bytes=_MAX_SCAN_BYTES)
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
                    and not is_excluded_secret_path(ctx, rel)
                    and Path(rel).suffix.lower() not in _BINARY_EXTENSIONS
                ]
                if diff_targets:
                    diff_lines = get_cached_diff_added_lines(ctx, targets=diff_targets)
            else:
                diff_lines = get_cached_diff_added_lines(ctx, targets=None)

        if ctx.changed_only:
            target_list = [
                rel
                for rel in sorted(set(ctx.target_files))
                if rel and not is_excluded_secret_path(ctx, rel)
            ]
            missing = [rel for rel in target_list if rel not in diff_lines]
            untracked = (
                get_cached_untracked_set(ctx, targets=missing) if (has_git and missing) else set()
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
                        text = read_cached_text(ctx, rel, ctx.repo_root / rel, max_bytes=_MAX_SCAN_BYTES)
                        if text is not None:
                            findings.extend(_scan_text_for_secrets(rel, text, seen))
            return findings

        if ctx.mode == "fast" and has_git:
            for rel in sorted(diff_lines):
                if os.path.splitext(rel)[1].lower() in _BINARY_EXTENSIONS:
                    continue
                findings.extend(_scan_lines_for_secrets(rel, diff_lines[rel], seen))
            all_untracked = get_cached_untracked_set(ctx, targets=None)
            untracked = (
                (set(ctx.changed_files) & all_untracked) if ctx.changed_files else all_untracked
            )
            for rel in sorted(untracked):
                if os.path.splitext(rel)[1].lower() in _BINARY_EXTENSIONS:
                    continue
                text = read_cached_text(ctx, rel, ctx.repo_root / rel, max_bytes=_MAX_SCAN_BYTES)
                if text is not None:
                    findings.extend(_scan_text_for_secrets(rel, text, seen))
            return findings

        # Full mode (or non-git directory in fast mode): scan working-tree files directly.
        roots = _configured_full_scan_roots(ctx)
        if roots is not None:
            candidates = _walk_roots_rel_paths(ctx, roots)
        elif has_git:
            git_paths = _git_repo_paths(ctx)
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
            text = read_cached_text(ctx, rel, full, max_bytes=_MAX_SCAN_BYTES)
            if text is not None:
                findings.extend(_scan_text_for_secrets(rel, text, seen))
        return findings


CHECKS = (ForbiddenPathCheck(), SecretLiteralCheck())
