"""Per-CheckContext scan caches and source-comment scanners (stdlib only)."""

from __future__ import annotations

import io
import os
import re
import stat
import subprocess
import tokenize
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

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

JS_REGEX_PRECEDING_KEYWORDS: frozenset[str] = frozenset(
    {
        "return",
        "throw",
        "case",
        "delete",
        "void",
        "typeof",
        "instanceof",
        "in",
        "of",
        "else",
        "do",
        "yield",
        "await",
        "new",
        "export",
        "default",
    }
)

_DIFF_HEADER_RE = re.compile(r"^\+\+\+ b/(.+)$")
_HUNK_HEADER_RE = re.compile(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@")
_BRACKET_CLASS_RE = re.compile(r"\[[^\]]*\]")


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


def _compile_glob_set(
    patterns: Sequence[str],
    glob_compiler: Callable[..., re.Pattern[str]],
) -> _CompiledGlobs:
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
        parts.append(glob_compiler(expanded, case_sensitive=case_sensitive).pattern)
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


def _fast_rel_posix(raw: str, path_normalizer: Callable[[str], str]) -> str:
    if "\\" not in raw and "//" not in raw and "/." not in raw and not raw.startswith("./"):
        return raw
    return path_normalizer(raw)


def _decode_nul_paths(out: bytes, path_normalizer: Callable[[str], str]) -> list[str]:
    text = out.decode("utf-8", errors="replace")
    if "\\" not in text and "//" not in text and "/." not in text and not text.startswith("./"):
        return [item for item in text.split("\x00") if item]
    return [_fast_rel_posix(item, path_normalizer) for item in text.split("\x00") if item]


def _git_cached_paths(repo_root: Path, path_normalizer: Callable[[str], str]) -> list[str] | None:
    out = _run_git_bytes(repo_root, ["ls-files", "--cached", "-z"])
    if out is None:
        return None
    return _decode_nul_paths(out, path_normalizer)


def _git_status_untracked_paths(
    repo_root: Path,
    path_normalizer: Callable[[str], str],
) -> set[str] | None:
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
                untracked.add(_fast_rel_posix(path, path_normalizer))
            if "R" in status or "C" in status:
                i += 2
                continue
        i += 1
    return untracked


def _parse_unified_diff_bytes(
    out: bytes,
    path_normalizer: Callable[[str], str],
) -> tuple[dict[str, list[tuple[int, str]]], dict[str, list[tuple[int, str]]]]:
    text = out.decode("utf-8", errors="replace")
    added: dict[str, list[tuple[int, str]]] = {}
    removed: dict[str, list[tuple[int, str]]] = {}
    current_path: str | None = None
    current_line = 0
    old_line = 0
    in_hunk = False

    for line in text.splitlines():
        if line.startswith("diff --git "):
            current_path = None
            current_line = 0
            old_line = 0
            in_hunk = False
            continue
        if not in_hunk:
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
                    current_path = _fast_rel_posix(raw_p, path_normalizer)
                continue
            if line.startswith("+++ "):
                current_path = None
                continue
        hunk_match = _HUNK_HEADER_RE.match(line)
        if hunk_match:
            old_line = int(hunk_match.group(1))
            current_line = int(hunk_match.group(2))
            in_hunk = True
            continue
        if not in_hunk or current_path is None:
            continue
        if line.startswith("+"):
            if current_line >= 1:
                added.setdefault(current_path, []).append((current_line, line[1:]))
            current_line += 1
        elif line.startswith("-"):
            if old_line >= 1:
                removed.setdefault(current_path, []).append((old_line, line[1:]))
            old_line += 1
        elif line.startswith("\\"):
            continue
        else:
            old_line += 1
            current_line += 1
    return added, removed


def _parse_git_diff_lines(
    repo_root: Path,
    path_normalizer: Callable[[str], str],
    *,
    targets: Sequence[str] | None = None,
) -> tuple[dict[str, list[tuple[int, str]]], dict[str, list[tuple[int, str]]]]:
    tail: list[str] = ["--", *targets] if targets else []
    out = _run_git_bytes(repo_root, ["diff", "HEAD", "-U0", "--no-color", *tail])
    if out is None:
        combined_added: dict[str, list[tuple[int, str]]] = {}
        combined_removed: dict[str, list[tuple[int, str]]] = {}
        for extra_args in (
            ["diff", "--cached", "-U0", "--no-color", *tail],
            ["diff", "-U0", "--no-color", *tail],
        ):
            part = _run_git_bytes(repo_root, extra_args)
            if part:
                part_added, part_removed = _parse_unified_diff_bytes(part, path_normalizer)
                for k, v in part_added.items():
                    combined_added.setdefault(k, []).extend(v)
                for k, v in part_removed.items():
                    combined_removed.setdefault(k, []).extend(v)
        return combined_added, combined_removed
    return _parse_unified_diff_bytes(out, path_normalizer)


def _walk_single_root(
    repo_root: Path,
    root: str,
    ignored_dirs: frozenset[str],
    path_normalizer: Callable[[str], str],
) -> list[tuple[str, Path]]:
    base = repo_root / root
    if not base.is_dir():
        return []
    out: list[tuple[str, Path]] = []
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if d not in ignored_dirs and d != ".claude"]
        rel_dir = _fast_rel_posix(os.path.relpath(dirpath, repo_root).replace("\\", "/"), path_normalizer)
        dir_path = Path(dirpath)
        for fname in filenames:
            rel = f"{rel_dir}/{fname}" if rel_dir != "." else fname
            out.append((rel, dir_path / fname))
    out.sort(key=lambda pair: pair[0])
    return out


def _join_code_tokens(parts: list[str]) -> str:
    out: list[str] = []
    for tok in parts:
        if (
            out
            and tok not in {".", "(", ")", "[", "]", ",", ":"}
            and out[-1] not in {".", "@", "(", "["}
        ):
            out.append(" ")
        out.append(tok)
    return "".join(out)


def scan_jsts_regex_literal(text: str, start: int) -> int | None:
    """Return end index after a JS/TS regex literal starting at '/', or None if unclosed."""
    n = len(text)
    i = start + 1
    in_char_class = False
    while i < n:
        ch = text[i]
        if ch == "\n" or ch == "\r":
            return None
        if ch == "\\":
            if i + 1 < n and text[i + 1] not in ("\n", "\r"):
                i += 2
                continue
            return None
        if ch == "[":
            in_char_class = True
        elif ch == "]" and in_char_class:
            in_char_class = False
        elif ch == "/" and not in_char_class:
            i += 1
            while i < n and (text[i].isalpha() or text[i] == "_"):
                i += 1
            return i
        i += 1
    return None


def _scan_jsts_comments_and_code(
    text: str,
) -> tuple[list[tuple[int, str, bool]], dict[int, str]]:
    comments: list[tuple[int, str, bool]] = []
    code_chars: dict[int, list[str]] = {}
    n = len(text)
    i = 0
    line = 1
    line_start_idx = 0
    in_quote: str | None = None
    regex_allowed = True

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""

        if in_quote is not None:
            if ch == "\\" and i + 1 < n:
                if text[i + 1] == "\n":
                    line += 1
                    line_start_idx = i + 2
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
                regex_allowed = False
            if ch == "\n":
                line += 1
                line_start_idx = i + 1
            i += 1
            continue

        if ch in ("'", '"', "`"):
            in_quote = ch
            i += 1
            continue

        if ch == "/" and nxt == "/":
            standalone = text[line_start_idx:i].strip() == ""
            end = text.find("\n", i)
            if end == -1:
                comments.append((line, text[i:], standalone))
                break
            comments.append((line, text[i:end], standalone))
            line += 1
            i = end + 1
            line_start_idx = i
            continue

        if ch == "/" and nxt == "*":
            standalone = text[line_start_idx:i].strip() == ""
            end = text.find("*/", i + 2)
            block = text[i:] if end == -1 else text[i : end + 2]
            for offset, part in enumerate(block.splitlines()):
                ln = line + offset
                comments.append((ln, part, standalone if offset == 0 else True))
            if end == -1:
                break
            line += block.count("\n")
            last_nl = block.rfind("\n")
            if last_nl != -1:
                line_start_idx = i + last_nl + 1
            i = end + 2
            continue

        if ch == "/" and regex_allowed:
            regex_end = scan_jsts_regex_literal(text, i)
            if regex_end is not None:
                i = regex_end
                regex_allowed = False
                continue

        if ch == "\n":
            line += 1
            line_start_idx = i + 1
            i += 1
            continue

        code_chars.setdefault(line, []).append(ch)
        if ch.isspace():
            i += 1
            continue

        if ch.isalpha() or ch in ("_", "$"):
            j = i + 1
            while j < n and (text[j].isalnum() or text[j] in ("_", "$")):
                j += 1
            ident = text[i:j]
            if j > i + 1:
                code_chars[line].extend(text[i + 1 : j])
            regex_allowed = ident in JS_REGEX_PRECEDING_KEYWORDS
            i = j
            continue

        if ch.isdigit():
            regex_allowed = False
        elif ch in (")", "]", "}", "."):
            regex_allowed = False
        elif ch in ("+", "-") and nxt == ch:
            code_chars[line].append(nxt)
            regex_allowed = False
            i += 2
            continue
        else:
            regex_allowed = True

        i += 1

    return comments, {ln: "".join(chars) for ln, chars in code_chars.items()}


@dataclass
class CheckScanCache:
    """Mutable per-CheckContext scan cache for file reads, walks, git diffs, and comment scans."""

    glob_compiler: Callable[..., re.Pattern[str]]
    path_normalizer: Callable[[str], str]
    ignored_dirs: frozenset[str]
    seen_plugins: set[str] = field(default_factory=set)
    globs: tuple[_CompiledGlobs, _CompiledGlobs] | None = None
    has_git: bool | None = None
    cached_git_paths: list[str] | None = None
    untracked_all: set[str] | None = None
    diff_added: dict[str, list[tuple[int, str]]] | None = None
    diff_removed: dict[str, list[tuple[int, str]]] | None = None
    diff_covered_targets: frozenset[str] | None = None
    untracked_checked_targets: dict[str, bool] = field(default_factory=dict)
    dir_walk_cache: dict[str, list[tuple[str, Path]]] = field(default_factory=dict)
    full_walk_cache: list[tuple[str, Path]] | None = None
    text_cache: dict[str, str | None] = field(default_factory=dict)
    py_comments_cache: dict[str, list[tuple[int, str, bool]]] = field(default_factory=dict)
    jsts_comments_cache: dict[str, tuple[list[tuple[int, str, bool]], dict[int, str]]] = field(
        default_factory=dict
    )

    def begin_plugin(self, plugin_id: str) -> None:
        """Start a plugin pass and invalidate cached scan state if the same plugin reruns."""
        if plugin_id in self.seen_plugins:
            self.seen_plugins.clear()
            self.globs = None
            self.has_git = None
            self.cached_git_paths = None
            self.untracked_all = None
            self.diff_added = None
            self.diff_removed = None
            self.diff_covered_targets = None
            self.untracked_checked_targets.clear()
            self.dir_walk_cache.clear()
            self.full_walk_cache = None
            self.text_cache.clear()
            self.py_comments_cache.clear()
            self.jsts_comments_cache.clear()
        self.seen_plugins.add(plugin_id)

    def has_git_dir(self, repo_root: Path) -> bool:
        """Return whether repo_root contains a .git entry (cached per pass)."""
        if self.has_git is None:
            self.has_git = (repo_root / ".git").exists()
        return self.has_git

    def _secrets_globs(self, layer2_static: Mapping[str, Any]) -> tuple[_CompiledGlobs, _CompiledGlobs]:
        if self.globs is not None:
            return self.globs
        sec_cfg = layer2_static.get("secrets_hygiene", {})
        raw_deny = sec_cfg.get("deny_read_write_globs") if isinstance(sec_cfg, Mapping) else None
        raw_allow = sec_cfg.get("allow_example_globs") if isinstance(sec_cfg, Mapping) else None

        deny_list = tuple(raw_deny) if isinstance(raw_deny, list) and raw_deny else DEFAULT_DENY_GLOBS
        allow_list = tuple(raw_allow) if isinstance(raw_allow, list) else DEFAULT_ALLOW_EXAMPLE_GLOBS
        compiled = (
            _compile_glob_set(deny_list, self.glob_compiler),
            _compile_glob_set(allow_list, self.glob_compiler),
        )
        self.globs = compiled
        return compiled

    def is_forbidden_secret_path(self, layer2_static: Mapping[str, Any], rel_path: str) -> bool:
        """Return True if rel_path matches deny_read_write_globs and not allow_example_globs."""
        deny_globs, allow_globs = self._secrets_globs(layer2_static)
        if not _matches_compiled_globs(rel_path, deny_globs):
            return False
        return not _matches_compiled_globs(rel_path, allow_globs)

    def is_excluded_secret_path(self, layer2_static: Mapping[str, Any], rel_path: str) -> bool:
        """Return True if rel_path is under .claude/ or matches forbidden secret globs."""
        if not rel_path or rel_path == ".claude" or rel_path.startswith(".claude/"):
            return True
        return self.is_forbidden_secret_path(layer2_static, rel_path)

    def git_repo_paths(self, repo_root: Path, layer2_static: Mapping[str, Any]) -> list[str] | None:
        """Return tracked plus untracked non-ignored repo paths (cached per pass)."""
        if self.cached_git_paths is None:
            cached = _git_cached_paths(repo_root, self.path_normalizer)
            if cached is None:
                return None
            untracked = self.untracked_set(repo_root, layer2_static, targets=None)
            if untracked:
                seen = set(cached)
                combined = list(cached)
                for rel in sorted(untracked):
                    if rel not in seen:
                        combined.append(rel)
                self.cached_git_paths = combined
            else:
                self.cached_git_paths = cached
        return self.cached_git_paths

    def untracked_set(
        self,
        repo_root: Path,
        layer2_static: Mapping[str, Any],
        *,
        targets: Sequence[str] | None = None,
    ) -> set[str]:
        """Return untracked non-ignored repo paths (filtered to targets when provided)."""
        if not self.has_git_dir(repo_root):
            return set()
        if self.untracked_all is not None:
            return self.untracked_all

        if targets is None:
            status_untracked = _git_status_untracked_paths(repo_root, self.path_normalizer)
            if status_untracked is not None:
                self.untracked_all = status_untracked
                return status_untracked
            out = _run_git_bytes(repo_root, ["ls-files", "--others", "--exclude-standard", "-z"])
            self.untracked_all = set(_decode_nul_paths(out, self.path_normalizer)) if out else set()
            return self.untracked_all

        unchecked = [
            rel
            for rel in sorted(set(targets))
            if rel
            and rel not in self.untracked_checked_targets
            and not self.is_excluded_secret_path(layer2_static, rel)
        ]
        if unchecked:
            out = _run_git_bytes(
                repo_root,
                ["ls-files", "--others", "--exclude-standard", "-z", "--", *unchecked],
            )
            found = set(_decode_nul_paths(out, self.path_normalizer)) if out else set()
            for rel in unchecked:
                self.untracked_checked_targets[rel] = rel in found
        return {rel for rel, is_untracked in self.untracked_checked_targets.items() if is_untracked}

    def _ensure_diff_lines(
        self,
        repo_root: Path,
        layer2_static: Mapping[str, Any],
        *,
        targets: Sequence[str] | None = None,
    ) -> None:
        if not self.has_git_dir(repo_root):
            return

        if targets is None:
            if self.diff_added is not None and self.diff_covered_targets is None:
                return
            raw_added, raw_removed = _parse_git_diff_lines(repo_root, self.path_normalizer, targets=None)
            self.diff_added = {
                rel: entries
                for rel, entries in raw_added.items()
                if not self.is_excluded_secret_path(layer2_static, rel)
            }
            self.diff_removed = {
                rel: entries
                for rel, entries in raw_removed.items()
                if not self.is_excluded_secret_path(layer2_static, rel)
            }
            self.diff_covered_targets = None
            return

        safe_targets = [
            rel
            for rel in sorted(set(targets))
            if rel and not self.is_excluded_secret_path(layer2_static, rel)
        ]
        if not safe_targets:
            return

        if self.diff_added is not None:
            if self.diff_covered_targets is None:
                return
            missing = [rel for rel in safe_targets if rel not in self.diff_covered_targets]
            if not missing:
                return
            extra_added, extra_removed = _parse_git_diff_lines(repo_root, self.path_normalizer, targets=missing)
            if self.diff_removed is None:
                self.diff_removed = {}
            for rel, entries in extra_added.items():
                if not self.is_excluded_secret_path(layer2_static, rel):
                    self.diff_added[rel] = entries
            for rel, entries in extra_removed.items():
                if not self.is_excluded_secret_path(layer2_static, rel):
                    self.diff_removed[rel] = entries
            self.diff_covered_targets = self.diff_covered_targets | frozenset(missing)
            return

        raw_added, raw_removed = _parse_git_diff_lines(repo_root, self.path_normalizer, targets=safe_targets)
        self.diff_added = {
            rel: entries
            for rel, entries in raw_added.items()
            if not self.is_excluded_secret_path(layer2_static, rel)
        }
        self.diff_removed = {
            rel: entries
            for rel, entries in raw_removed.items()
            if not self.is_excluded_secret_path(layer2_static, rel)
        }
        self.diff_covered_targets = frozenset(safe_targets)

    def diff_added_lines(
        self,
        repo_root: Path,
        layer2_static: Mapping[str, Any],
        *,
        targets: Sequence[str] | None = None,
    ) -> dict[str, list[tuple[int, str]]]:
        """Return added diff lines per file, excluding forbidden paths before invoking git."""
        self._ensure_diff_lines(repo_root, layer2_static, targets=targets)
        return self.diff_added if self.diff_added is not None else {}

    def diff_removed_lines(
        self,
        repo_root: Path,
        layer2_static: Mapping[str, Any],
        *,
        targets: Sequence[str] | None = None,
    ) -> dict[str, list[tuple[int, str]]]:
        """Return removed diff lines per file, excluding forbidden paths before invoking git."""
        self._ensure_diff_lines(repo_root, layer2_static, targets=targets)
        return self.diff_removed if self.diff_removed is not None else {}

    def walk_root(self, repo_root: Path, root: str) -> list[tuple[str, Path]]:
        """Walk one configured subdirectory and cache the sorted (rel_path, full_path) list."""
        entries = self.dir_walk_cache.get(root)
        if entries is None:
            entries = _walk_single_root(repo_root, root, self.ignored_dirs, self.path_normalizer)
            self.dir_walk_cache[root] = entries
        return entries

    def walk_roots(self, repo_root: Path, roots: tuple[str, ...]) -> list[tuple[str, Path]]:
        """Return root-level files plus cached walks of configured roots."""
        out: list[tuple[str, Path]] = []
        try:
            for entry in os.scandir(repo_root):
                if entry.is_file():
                    out.append((entry.name, Path(entry.path)))
        except OSError:
            pass
        for root in roots:
            out.extend(self.walk_root(repo_root, root))
        out.sort(key=lambda pair: pair[0])
        return out

    def code_files(
        self,
        repo_root: Path,
        layer2_static: Mapping[str, Any],
        *,
        changed_only: bool,
        target_files: tuple[str, ...],
        scope_files: tuple[str, ...] | None,
        iter_full_files: Callable[[], list[tuple[str, Path]]],
        roots: tuple[str, ...] | None,
        exts: frozenset[str],
    ) -> list[tuple[str, Path]]:
        """Return sorted (rel_path, full_path) pairs excluding forbidden secret paths."""
        if changed_only or scope_files is not None:
            raw_targets = target_files if changed_only else (scope_files or ())
            out: list[tuple[str, Path]] = []
            for rel in sorted(set(raw_targets)):
                if not rel:
                    continue
                if any(part in self.ignored_dirs or part == ".claude" for part in rel.split("/")[:-1]):
                    continue
                if (
                    not changed_only
                    and roots is not None
                    and not any(rel == root or rel.startswith(f"{root}/") for root in roots)
                ):
                    continue
                if self.is_excluded_secret_path(layer2_static, rel):
                    continue
                if Path(rel).suffix.lower() not in exts:
                    continue
                full = repo_root / rel
                if full.is_file():
                    out.append((rel, full))
            return out

        if roots is not None:
            out = []
            for root in roots:
                for rel, full in self.walk_root(repo_root, root):
                    if os.path.splitext(rel)[1].lower() not in exts:
                        continue
                    if self.is_excluded_secret_path(layer2_static, rel):
                        continue
                    out.append((rel, full))
            out.sort(key=lambda pair: pair[0])
            return out

        if self.full_walk_cache is None:
            self.full_walk_cache = iter_full_files()
        return [
            (rel, full)
            for rel, full in self.full_walk_cache
            if os.path.splitext(rel)[1].lower() in exts
            and not self.is_excluded_secret_path(layer2_static, rel)
        ]

    def read_text(
        self,
        layer2_static: Mapping[str, Any],
        rel_path: str,
        full_path: Path,
        *,
        max_bytes: int | None = None,
    ) -> str | None:
        """Read and cache UTF-8 file text once per CheckContext, refusing forbidden paths."""
        if self.is_excluded_secret_path(layer2_static, rel_path):
            return None
        if rel_path in self.text_cache:
            cached = self.text_cache[rel_path]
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
            self.text_cache[rel_path] = None
            return None
        text = raw.decode("utf-8", errors="replace")
        self.text_cache[rel_path] = text
        return text

    def extract_python_comments(
        self,
        rel_path: str,
        text: str,
        *,
        need_code: bool,
    ) -> tuple[list[tuple[int, str, bool]], dict[int, str]]:
        """Return cached Python (line_no, comment, is_standalone) and optional code-only lines."""
        cached_comments = self.py_comments_cache.get(rel_path)
        if cached_comments is not None and not need_code:
            return cached_comments, {}

        lines = text.splitlines()
        comments: list[tuple[int, str, bool]] = []
        code_tokens_by_line: dict[int, list[str]] = {}
        try:
            for tok in tokenize.generate_tokens(io.StringIO(text).readline):
                if tok.type == tokenize.COMMENT:
                    if cached_comments is None:
                        ln, col = tok.start
                        src_line = lines[ln - 1] if 1 <= ln <= len(lines) else ""
                        standalone = src_line[:col].strip() == ""
                        comments.append((ln, tok.string, standalone))
                elif need_code and tok.type not in (
                    tokenize.STRING,
                    tokenize.NL,
                    tokenize.NEWLINE,
                    tokenize.INDENT,
                    tokenize.DEDENT,
                    tokenize.ENDMARKER,
                    tokenize.ENCODING,
                ):
                    code_tokens_by_line.setdefault(tok.start[0], []).append(tok.string)
        except (tokenize.TokenError, IndentationError):
            if cached_comments is None:
                comments = []
            for idx, line in enumerate(lines, start=1):
                hash_pos = line.find("#")
                if hash_pos != -1:
                    if cached_comments is None:
                        standalone = line[:hash_pos].strip() == ""
                        comments.append((idx, line[hash_pos:], standalone))
                    if need_code:
                        code_tokens_by_line[idx] = [line[:hash_pos]]
                elif need_code:
                    code_tokens_by_line[idx] = [line]
            if cached_comments is None:
                self.py_comments_cache[rel_path] = comments
            return (
                self.py_comments_cache[rel_path],
                {ln: "".join(parts) for ln, parts in code_tokens_by_line.items()} if need_code else {},
            )

        if cached_comments is None:
            self.py_comments_cache[rel_path] = comments
        return (
            self.py_comments_cache[rel_path],
            {ln: _join_code_tokens(parts) for ln, parts in code_tokens_by_line.items()} if need_code else {},
        )

    def extract_jsts_comments_and_code(
        self,
        rel_path: str,
        text: str,
    ) -> tuple[list[tuple[int, str, bool]], dict[int, str]]:
        """Return cached JS/TS (line_no, comment, is_standalone) and stripped code lines."""
        cached = self.jsts_comments_cache.get(rel_path)
        if cached is not None:
            return cached
        scanned = _scan_jsts_comments_and_code(text)
        self.jsts_comments_cache[rel_path] = scanned
        return scanned
