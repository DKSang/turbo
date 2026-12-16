"""Layer 2 pure-stdlib Markdown relative link, heading anchor, backtick path, and local-path checks."""

from __future__ import annotations

import os
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence
from urllib.parse import unquote

from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    CheckContext,
    CheckPlugin,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    RiskTier,
    Scope,
    match_glob,
    normalize_posix_path,
    path_exists_safe,
    path_is_file_safe,
    read_text_safe,
    strip_win_long_path,
    win_long_path,
)

_DEFAULT_ROOTS: tuple[str, ...] = ("docs", "README.md")
_DEFAULT_BACKTICK_PREFIXES: tuple[str, ...] = (
    "docs/",
    "src/",
    "scripts/",
    "harness/",
    "tests/",
    "evidence/",
    "verify/runs/",
)

_FENCE_OPEN_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})([^\n]*)$")
_HEADING_RE = re.compile(r"^[ \t]*(#{1,6})\s+(.+?)\s*#*\s*$")
_INLINE_CODE_RE = re.compile(r"(`+)([^`\n]+?)\1")
_EXTERNAL_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
_LINE_RANGE_SUFFIX_RE = re.compile(r"^(?P<path>.+?):(?P<start>\d+)(?:-(?P<end>\d+))?$")
_ABS_LOCAL_PATH_RE = re.compile(
    r"(?i)("
    r"file:///[^\s`'\"<>)\]]+|"
    r"(?<![A-Za-z0-9_:/\\])[A-Z]:[\\/][^\s`'\"<>|)\]]+|"
    r"(?<![A-Za-z0-9_:/\\])/(?:Users|home)/[A-Za-z0-9._-]+(?:/[^\s`'\"<>|)\]]*)?"
    r")"
)
_MD_LINK_INLINE_TEXT_RE = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_TEMPLATE_CHARS = frozenset("*?<>…{}\"'$ \t")


@dataclass(frozen=True)
class MarkdownLinksConfig:
    roots: tuple[str, ...] = _DEFAULT_ROOTS
    require_relative_links: bool = True
    verify_backticked_repo_paths: bool = True
    backtick_path_prefixes: tuple[str, ...] = _DEFAULT_BACKTICK_PREFIXES
    exclude_globs: tuple[str, ...] = ()


def _str_tuple(raw: Any, default: Sequence[str] = ()) -> tuple[str, ...]:
    if raw is None:
        return tuple(default)
    if isinstance(raw, (list, tuple)):
        return tuple(str(x) for x in raw if isinstance(x, (str, int, float)))
    return tuple(default)


def parse_markdown_links_config(layer2_static: Mapping[str, Any]) -> MarkdownLinksConfig:
    """Parse layer2_static.markdown_links into a typed MarkdownLinksConfig at the boundary."""
    section = layer2_static.get("markdown_links")
    if not isinstance(section, Mapping):
        return MarkdownLinksConfig()

    roots = _str_tuple(section.get("roots"), _DEFAULT_ROOTS)
    req_rel = bool(section.get("require_relative_links", True))
    verify_bt = bool(section.get("verify_backticked_repo_paths", True))
    bt_prefixes = _str_tuple(
        section.get("backtick_path_prefixes"), _DEFAULT_BACKTICK_PREFIXES
    )
    exclude_globs = _str_tuple(section.get("exclude_globs"))

    return MarkdownLinksConfig(
        roots=roots,
        require_relative_links=req_rel,
        verify_backticked_repo_paths=verify_bt,
        backtick_path_prefixes=bt_prefixes,
        exclude_globs=exclude_globs,
    )


def github_heading_slug(heading_text: str) -> str:
    """Compute a GitHub-compatible Unicode Markdown heading anchor slug."""
    cleaned = _MD_LINK_INLINE_TEXT_RE.sub(r"\1", heading_text)
    cleaned = _HTML_TAG_RE.sub("", cleaned)
    cleaned = cleaned.replace("`", "").replace("*", "").replace("~", "")
    cleaned = cleaned.strip().lower()

    out: list[str] = []
    for ch in cleaned:
        if ch in ("-", "_"):
            out.append(ch)
        elif ch.isspace():
            out.append("-")
        else:
            if "\ufe00" <= ch <= "\ufe0f":
                continue
            cat = unicodedata.category(ch)
            if cat.startswith(("P", "S")) or cat in ("Cf", "Me"):
                continue
            out.append(ch)
    return "".join(out)


def _match_fence_open(line: str) -> tuple[str, int] | None:
    """Match a CommonMark §4.5 code fence opener; backtick fences disallow backticks in info."""
    m = _FENCE_OPEN_RE.match(line)
    if not m:
        return None
    marker = m.group(1)
    info = m.group(2)
    if marker[0] == "`" and "`" in info:
        return None
    return marker[0], len(marker)


def _extract_markdown_links(masked_line: str) -> list[tuple[int, int, str]]:
    """Extract inline Markdown link/image destinations supporting balanced parens and nested images."""
    links: list[tuple[int, int, str]] = []
    bracket_stack: list[int] = []
    n = len(masked_line)
    i = 0

    while i < n:
        ch = masked_line[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "[":
            bracket_stack.append(i)
            i += 1
            continue
        if ch == "]":
            if not bracket_stack:
                i += 1
                continue
            bracket_stack.pop()
            if i + 1 < n and masked_line[i + 1] == "(":
                j = i + 2
                while j < n and masked_line[j] in (" ", "\t"):
                    j += 1
                if j >= n:
                    i += 1
                    continue

                dest_start = j
                dest_end = j
                raw_target: str | None = None
                after = j

                if masked_line[j] == "<":
                    k = j + 1
                    valid_angle = False
                    while k < n:
                        c = masked_line[k]
                        if c == "\\" and k + 1 < n:
                            k += 2
                            continue
                        if c == "<" or c == "\n":
                            break
                        if c == ">":
                            valid_angle = True
                            break
                        k += 1
                    if valid_angle:
                        dest_start = j + 1
                        dest_end = k
                        raw_target = masked_line[dest_start:dest_end]
                        after = k + 1
                else:
                    k = j
                    paren_depth = 0
                    while k < n:
                        c = masked_line[k]
                        if c == "\\" and k + 1 < n:
                            k += 2
                            continue
                        if c in (" ", "\t", "\n"):
                            break
                        if c == "(":
                            paren_depth += 1
                            k += 1
                            continue
                        if c == ")":
                            if paren_depth == 0:
                                break
                            paren_depth -= 1
                            k += 1
                            continue
                        k += 1
                    if paren_depth == 0:
                        dest_start = j
                        dest_end = k
                        raw_target = masked_line[dest_start:dest_end]
                        after = k

                if raw_target is not None:
                    while after < n and masked_line[after] in (" ", "\t"):
                        after += 1
                    if after < n and masked_line[after] in ('"', "'", "("):
                        close_q = ")" if masked_line[after] == "(" else masked_line[after]
                        t = after + 1
                        while t < n:
                            tc = masked_line[t]
                            if tc == "\\" and t + 1 < n:
                                t += 2
                                continue
                            if tc == close_q:
                                t += 1
                                break
                            t += 1
                        else:
                            t = n + 1
                        if t <= n:
                            after = t
                            while after < n and masked_line[after] in (" ", "\t"):
                                after += 1
                        else:
                            after = n
                    if after < n and masked_line[after] == ")":
                        links.append((dest_start, dest_end, raw_target.strip()))
                        i = after + 1
                        continue
            i += 1
            continue
        i += 1

    return links


def _split_lines(text: str) -> list[str]:
    if text.startswith("\ufeff"):
        text = text[1:]
    return [line.rstrip("\r") for line in text.split("\n")]


def _iter_non_fence_lines(lines: Sequence[str]) -> list[tuple[int, str]]:
    result: list[tuple[int, str]] = []
    idx = 0
    n = len(lines)

    if n > 0 and lines[0].strip() == "---":
        for end_idx in range(1, n):
            if lines[end_idx].strip() in ("---", "..."):
                idx = end_idx + 1
                break

    while idx < n:
        line = lines[idx]
        fence_open = _match_fence_open(line)
        if fence_open is not None:
            fence_char, fence_len = fence_open
            idx += 1
            while idx < n:
                cur_s = lines[idx].strip()
                idx += 1
                if len(cur_s) >= fence_len and set(cur_s) == {fence_char}:
                    break
            continue
        result.append((idx + 1, line))
        idx += 1
    return result


def extract_heading_anchors(lines: Sequence[str]) -> set[str]:
    """Extract all GitHub-style heading anchor slugs from a Markdown file's lines."""
    anchors: set[str] = set()
    counts: dict[str, int] = {}
    for _line_no, line in _iter_non_fence_lines(lines):
        m = _HEADING_RE.match(line)
        if not m:
            continue
        base = github_heading_slug(m.group(2))
        if not base:
            continue
        seen = counts.get(base, 0)
        counts[base] = seen + 1
        slug = base if seen == 0 else f"{base}-{seen}"
        anchors.add(slug)
        trimmed = slug.strip("-")
        if trimmed:
            anchors.add(trimmed)
    return anchors


def _mask_inline_code(line: str) -> str:
    return _INLINE_CODE_RE.sub(lambda m: " " * len(m.group(0)), line)


def _is_under_roots(rel_path: str, roots: Sequence[str]) -> bool:
    norm = normalize_posix_path(rel_path)
    for root in roots:
        r = normalize_posix_path(root)
        if not r:
            continue
        if any(ch in r for ch in "*?["):
            if match_glob(norm, r):
                return True
        elif norm == r or norm.startswith(r + "/"):
            return True
    return False


def _matching_added_markdown_files(ctx: CheckContext, cfg: MarkdownLinksConfig) -> list[Path]:
    added_files: list[Path] = []
    for rel in sorted(set(ctx.diff_files or ())):
        if not rel.lower().endswith(".md"):
            continue
        if not _is_under_roots(rel, cfg.roots):
            continue
        if cfg.exclude_globs and any(match_glob(rel, pat) for pat in cfg.exclude_globs):
            continue
        full = ctx.repo_root / rel
        if path_is_file_safe(full):
            added_files.append(full)
    return added_files


def _is_pure_addition_diff(ctx: CheckContext) -> bool:
    return (
        ctx.diff_files is not None
        and ctx.diff_deleted is not None
        and ctx.diff_modified_existing is not None
        and len(ctx.diff_deleted) == 0
        and len(ctx.diff_modified_existing) == 0
    )


def _collect_markdown_files(ctx: CheckContext, cfg: MarkdownLinksConfig) -> list[Path]:
    if ctx.changed_only:
        files: list[Path] = []
        for rel in sorted(set(ctx.target_files)):
            if not rel.lower().endswith(".md"):
                continue
            if not _is_under_roots(rel, cfg.roots):
                continue
            if cfg.exclude_globs and any(match_glob(rel, pat) for pat in cfg.exclude_globs):
                continue
            full = ctx.repo_root / rel
            if path_is_file_safe(full):
                files.append(full)
        return files

    if _is_pure_addition_diff(ctx):
        return _matching_added_markdown_files(ctx, cfg)

    seen: set[str] = set()
    collected: list[Path] = []

    for root in cfg.roots:
        r = normalize_posix_path(root)
        if not r:
            continue
        if any(ch in r for ch in "*?["):
            for matched in ctx.iter_files(include_globs=(r,), exclude_globs=cfg.exclude_globs):
                if matched.suffix.lower() != ".md":
                    continue
                rel = normalize_posix_path(matched, ctx.repo_root)
                if rel not in seen:
                    seen.add(rel)
                    collected.append(matched)
            continue

        candidate = ctx.repo_root / r
        if candidate.is_file():
            if candidate.suffix.lower() == ".md":
                rel = normalize_posix_path(candidate, ctx.repo_root)
                if rel not in seen and not (
                    cfg.exclude_globs and any(match_glob(rel, pat) for pat in cfg.exclude_globs)
                ):
                    seen.add(rel)
                    collected.append(candidate)
        elif candidate.is_dir():
            for dirpath, dirnames, filenames in os.walk(win_long_path(candidate, force=True)):
                dirnames[:] = sorted(d for d in dirnames if d not in DEFAULT_IGNORED_DIRS)
                base = Path(strip_win_long_path(dirpath))
                for fname in sorted(filenames):
                    if not fname.lower().endswith(".md"):
                        continue
                    full = base / fname
                    rel = normalize_posix_path(full, ctx.repo_root)
                    if rel in seen:
                        continue
                    if cfg.exclude_globs and any(match_glob(rel, pat) for pat in cfg.exclude_globs):
                        continue
                    seen.add(rel)
                    collected.append(full)

    collected.sort(key=lambda p: normalize_posix_path(p, ctx.repo_root))
    return collected


def _is_absolute_local_target(target: str) -> bool:
    low = target.lower()
    if low.startswith("file:///"):
        return True
    if len(target) >= 3 and target[0].isalpha() and target[1] == ":" and target[2] in ("/", "\\"):
        return True
    if low.startswith(("/users/", "/home/")):
        return True
    return False


def _norm_path_key(path: Path) -> str:
    return os.path.normcase(os.path.normpath(str(path)))


def _get_anchors_cached(
    path: Path,
    cache: dict[str, set[str]],
    *,
    preloaded_lines: Sequence[str] | None = None,
) -> set[str]:
    key = _norm_path_key(path)
    cached = cache.get(key)
    if cached is not None:
        return cached
    if preloaded_lines is not None:
        anchors = extract_heading_anchors(preloaded_lines)
    else:
        try:
            lines = _split_lines(read_text_safe(path))
        except OSError:
            anchors = set()
        else:
            anchors = extract_heading_anchors(lines)
    cache[key] = anchors
    return anchors


def _get_line_count_cached(path: Path, cache: dict[str, int]) -> int:
    key = _norm_path_key(path)
    cached = cache.get(key)
    if cached is not None:
        return cached
    try:
        count = len(_split_lines(read_text_safe(path)))
    except OSError:
        count = 0
    cache[key] = count
    return count


class MarkdownLinksCheck:
    """Layer 2 CheckPlugin verifying relative links, heading anchors, backtick paths, and local paths."""

    id: str = "l2.markdown_links"
    layer: Layer = "L2_STATIC"
    scope: Scope = "docs"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        cfg = parse_markdown_links_config(config.layer2_static)
        return {
            "roots": list(cfg.roots),
            "require_relative_links": cfg.require_relative_links,
            "verify_backticked_repo_paths": cfg.verify_backticked_repo_paths,
            "backtick_path_prefixes": list(cfg.backtick_path_prefixes),
            "exclude_globs": list(cfg.exclude_globs),
        }

    def is_diff_relevant(self, ctx: CheckContext) -> bool:
        if not _is_pure_addition_diff(ctx):
            return True
        cfg = parse_markdown_links_config(ctx.config.layer2_static)
        return bool(_matching_added_markdown_files(ctx, cfg))

    def run(self, ctx: CheckContext) -> list[Finding]:
        if not self.is_diff_relevant(ctx):
            return []
        cfg = parse_markdown_links_config(ctx.config.layer2_static)
        md_files = _collect_markdown_files(ctx, cfg)
        findings: list[Finding] = []
        anchors_cache: dict[str, set[str]] = {}
        line_count_cache: dict[str, int] = {}

        for md_file in md_files:
            rel_path = normalize_posix_path(md_file, ctx.repo_root)
            try:
                raw_text = read_text_safe(md_file)
            except OSError:
                continue
            lines = _split_lines(raw_text)
            line_count_cache[_norm_path_key(md_file)] = len(lines)

            for line_no, line in _iter_non_fence_lines(lines):
                has_link = "](" in line
                has_bt = "`" in line
                low_line = line.lower()
                has_abs_hint = (
                    ":/" in line
                    or ":\\" in line
                    or "/users/" in low_line
                    or "/home/" in low_line
                )
                if not (has_link or has_bt or has_abs_hint):
                    continue

                reported_abs_on_line: set[str] = set()
                reported_abs_spans: list[tuple[int, int]] = []

                if has_link:
                    masked = _mask_inline_code(line) if has_bt else line
                    for dest_start, dest_end, raw_target in _extract_markdown_links(masked):
                        if not raw_target:
                            continue

                        if _is_absolute_local_target(raw_target):
                            if cfg.require_relative_links:
                                reported_abs_spans.append((dest_start, dest_end))
                                if raw_target not in reported_abs_on_line:
                                    reported_abs_on_line.add(raw_target)
                                    findings.append(
                                        Finding(
                                            rule_id="DOC-LINK-004",
                                            layer="L2_STATIC",
                                            scope="docs",
                                            severity="error",
                                            path=rel_path,
                                            line=line_no,
                                            message=f"Absolute local path in Markdown link: '{raw_target}'.",
                                            invariant="Committed documentation must use repo-relative links, never local machine paths.",
                                            fix_hint="Replace the local absolute path with a repo-relative Markdown link.",
                                        )
                                    )
                            continue

                        if _EXTERNAL_SCHEME_RE.match(raw_target):
                            continue

                        path_part, sep, anchor_raw = raw_target.partition("#")
                        path_part = path_part.split("?", 1)[0]
                        decoded_path = unquote(path_part).strip()
                        decoded_anchor = unquote(anchor_raw).strip() if sep else ""

                        if not decoded_path:
                            if decoded_anchor:
                                target_anchors = _get_anchors_cached(
                                    md_file, anchors_cache, preloaded_lines=lines
                                )
                                if decoded_anchor.lower() not in target_anchors:
                                    findings.append(
                                        Finding(
                                            rule_id="DOC-LINK-002",
                                            layer="L2_STATIC",
                                            scope="docs",
                                            severity="error",
                                            path=rel_path,
                                            line=line_no,
                                            message=(
                                                f"Broken same-file heading anchor '#{decoded_anchor}'."
                                            ),
                                            invariant="Every Markdown #heading anchor must match an existing heading.",
                                            fix_hint=(
                                                f"Update '#{decoded_anchor}' to match an existing heading slug in {rel_path}."
                                            ),
                                        )
                                    )
                            continue

                        if decoded_path.startswith("/"):
                            target_fs = Path(
                                os.path.normpath(str(ctx.repo_root / decoded_path.lstrip("/")))
                            )
                        else:
                            target_fs = Path(os.path.normpath(str(md_file.parent / decoded_path)))

                        if not path_exists_safe(target_fs):
                            findings.append(
                                Finding(
                                    rule_id="DOC-LINK-001",
                                    layer="L2_STATIC",
                                    scope="docs",
                                    severity="error",
                                    path=rel_path,
                                    line=line_no,
                                    message=(
                                        f"Broken relative Markdown link target '{raw_target}' "
                                        f"(resolved path does not exist)."
                                    ),
                                    invariant="Every relative Markdown link must resolve to an existing file or directory.",
                                    fix_hint=(
                                        f"Fix the broken link '{raw_target}' or commit the missing target file."
                                    ),
                                )
                            )
                            continue

                        if decoded_anchor and path_is_file_safe(target_fs) and target_fs.suffix.lower() == ".md":
                            target_anchors = _get_anchors_cached(target_fs, anchors_cache)
                            if decoded_anchor.lower() not in target_anchors:
                                target_rel = normalize_posix_path(target_fs, ctx.repo_root)
                                findings.append(
                                    Finding(
                                        rule_id="DOC-LINK-002",
                                        layer="L2_STATIC",
                                        scope="docs",
                                        severity="error",
                                        path=rel_path,
                                        line=line_no,
                                        message=(
                                            f"Broken heading anchor '#{decoded_anchor}' in linked target '{target_rel}'."
                                        ),
                                        invariant="Cross-file Markdown #heading anchors must exist in the target document.",
                                        fix_hint=(
                                            f"Update '#{decoded_anchor}' to match an existing heading in {target_rel}."
                                        ),
                                    )
                                )

                if has_bt and cfg.verify_backticked_repo_paths:
                    seen_bt: set[str] = set()
                    for m_bt in _INLINE_CODE_RE.finditer(line):
                        token = m_bt.group(2).strip()
                        if not token or token in seen_bt:
                            continue
                        seen_bt.add(token)
                        if not any(token.startswith(pfx) for pfx in cfg.backtick_path_prefixes):
                            continue
                        if any(ch in _TEMPLATE_CHARS for ch in token) or "..." in token:
                            continue

                        no_anchor = token.split("#", 1)[0]
                        start_l: int | None = None
                        end_l: int | None = None
                        m_range = _LINE_RANGE_SUFFIX_RE.match(no_anchor)
                        if m_range:
                            clean_rel = m_range.group("path")
                            start_l = int(m_range.group("start"))
                            end_l = int(m_range.group("end")) if m_range.group("end") else start_l
                        else:
                            clean_rel = no_anchor

                        clean_rel = clean_rel.rstrip("/")
                        if not clean_rel:
                            continue
                        target_fs = ctx.repo_root / clean_rel
                        if not path_exists_safe(target_fs):
                            findings.append(
                                Finding(
                                    rule_id="DOC-LINK-003",
                                    layer="L2_STATIC",
                                    scope="docs",
                                    severity="error",
                                    path=rel_path,
                                    line=line_no,
                                    message=(
                                        f"Backticked repository path '{token}' does not exist on disk."
                                    ),
                                    invariant="Every concrete backticked repo path in documentation must exist on disk.",
                                    fix_hint=(
                                        f"Update '{token}' to the current path, commit the missing file, "
                                        "or remove the stale reference."
                                    ),
                                )
                            )
                        elif start_l is not None and target_fs.is_file():
                            total_lines = _get_line_count_cached(target_fs, line_count_cache)
                            eff_end = end_l if end_l is not None else start_l
                            if start_l < 1 or eff_end < start_l or eff_end > total_lines:
                                findings.append(
                                    Finding(
                                        rule_id="DOC-LINK-003",
                                        layer="L2_STATIC",
                                        scope="docs",
                                        severity="error",
                                        path=rel_path,
                                        line=line_no,
                                        message=(
                                            f"Backticked path line range '{token}' is out of bounds "
                                            f"(file has {total_lines} line(s))."
                                        ),
                                        invariant="Documented file line references must fall within the target file's line count.",
                                        fix_hint=(
                                            f"Update the line range in '{token}' to match {clean_rel} (1..{total_lines})."
                                        ),
                                    )
                                )

                if has_abs_hint and cfg.require_relative_links:
                    for m_abs in _ABS_LOCAL_PATH_RE.finditer(line):
                        hit = m_abs.group(1)
                        hit_start, hit_end = m_abs.start(1), m_abs.end(1)
                        if hit in reported_abs_on_line or any(
                            hit_start < s_end and hit_end > s_start
                            for s_start, s_end in reported_abs_spans
                        ):
                            continue
                        reported_abs_on_line.add(hit)
                        findings.append(
                            Finding(
                                rule_id="DOC-LINK-004",
                                layer="L2_STATIC",
                                scope="docs",
                                severity="error",
                                path=rel_path,
                                line=line_no,
                                message=f"Absolute local filesystem path found in doc: '{hit}'.",
                                invariant="Committed documentation must never contain machine-specific absolute local paths.",
                                fix_hint=(
                                    f"Replace '{hit}' with a repo-relative path or environment-neutral reference."
                                ),
                            )
                        )

        findings.sort(key=lambda f: (f.path, f.line or 0, f.rule_id, f.message))
        return findings


CHECKS: tuple[CheckPlugin, ...] = (MarkdownLinksCheck(),)
