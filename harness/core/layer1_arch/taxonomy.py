"""Layer 1 repository doc taxonomy and workspace quarantine checks."""

from __future__ import annotations

import fnmatch
import os
import re
from pathlib import Path
from typing import Any, Mapping

from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    CheckContext,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    RiskTier,
    Scope,
    match_glob,
    normalize_posix_path,
)

_DEFAULT_QUARANTINE_GLOBS: tuple[str, ...] = ("tmp_*", "debug_*", "*.tmp", "*.bak")
_QUARANTINE_BASENAME_SET: frozenset[str] = frozenset(_DEFAULT_QUARANTINE_GLOBS)
_QUARANTINE_IGNORED_DIRS: frozenset[str] = DEFAULT_IGNORED_DIRS | {".scratch"}


def _as_str_tuple(raw: object) -> tuple[str, ...]:
    if isinstance(raw, str):
        return (raw,) if raw.strip() else ()
    if isinstance(raw, (list, tuple)):
        return tuple(item.strip() for item in raw if isinstance(item, str) and item.strip())
    return ()


def _doc_forbid_globs(doc_cfg: dict[str, object]) -> tuple[str, ...]:
    raw = _as_str_tuple(doc_cfg.get("forbid_committed_globs"))
    return tuple(pat for pat in raw if pat not in _QUARANTINE_BASENAME_SET)


def _doc_all_forbid_globs(ctx: CheckContext) -> tuple[str, ...]:
    doc_cfg = ctx.config.layer1_arch.get("doc_taxonomy")
    if not isinstance(doc_cfg, dict) or not doc_cfg:
        return ()
    return _as_str_tuple(doc_cfg.get("forbid_committed_globs"))


def _matches_quarantine_glob(rel: str, fname: str, pat: str) -> bool:
    if "/" in pat or "**" in pat:
        return match_glob(rel, pat)
    return fnmatch.fnmatch(fname, pat)


def _quarantine_globs_for_config(config: HarnessConfig) -> tuple[str, ...]:
    secrets_cfg = config.layer2_static.get("secrets_hygiene")
    extra: tuple[str, ...] = ()
    if isinstance(secrets_cfg, Mapping):
        extra = _as_str_tuple(secrets_cfg.get("forbid_temp_globs"))
    seen: list[str] = list(_DEFAULT_QUARANTINE_GLOBS)
    for pat in extra:
        if pat not in seen:
            seen.append(pat)
    return tuple(seen)


def _has_invalid_regex(raw_pattern: object) -> bool:
    if not isinstance(raw_pattern, str) or not raw_pattern.strip():
        return False
    try:
        re.compile(raw_pattern)
    except re.error:
        return True
    return False


def _is_asset_nested(parts_under_subdir: tuple[str, ...]) -> bool:
    return any(part.endswith("-assets") for part in parts_under_subdir[:-1])


class DocTaxonomyCheck:
    """Layer 1 check enforcing doc_taxonomy subdirs, filename pattern, and forbidden globs."""

    id: str = "L1.TAX.DOC_LAYOUT"
    layer: Layer = "L1_ARCH"
    scope: Scope = "docs"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        raw_cfg = config.layer1_arch.get("doc_taxonomy")
        if not isinstance(raw_cfg, Mapping) or not raw_cfg:
            return {}
        return {
            "doc_taxonomy": raw_cfg,
            "source_path": (config.source_path or "harness.yaml")
            if _has_invalid_regex(raw_cfg.get("filename_pattern"))
            else "",
        }

    def run(self, ctx: CheckContext) -> list[Finding]:
        raw_cfg = ctx.config.layer1_arch.get("doc_taxonomy")
        if not isinstance(raw_cfg, dict) or not raw_cfg:
            return []

        doc_root_rel = normalize_posix_path(str(raw_cfg.get("root", "docs"))) or "docs"
        doc_root = ctx.repo_root / doc_root_rel
        if not doc_root.is_dir():
            return []

        allowed_subdirs = _as_str_tuple(raw_cfg.get("allowed_subdirs"))
        allowed_set = set(allowed_subdirs)
        ignore_filename_subdirs = set(_as_str_tuple(raw_cfg.get("ignore_filename_subdirs"))) or {
            "assets"
        }
        forbid_globs = _doc_forbid_globs(raw_cfg)

        findings: list[Finding] = []
        raw_pattern = raw_cfg.get("filename_pattern")
        filename_re: re.Pattern[str] | None = None
        if isinstance(raw_pattern, str) and raw_pattern.strip():
            try:
                filename_re = re.compile(raw_pattern)
            except re.error as exc:
                config_path = ctx.config.source_path or "harness.yaml"
                findings.append(
                    Finding(
                        rule_id="L1.TAX.INVALID_CONFIG",
                        layer="L1_ARCH",
                        scope="docs",
                        severity="error",
                        path=config_path,
                        line=None,
                        message=f"Invalid regex in doc_taxonomy.filename_pattern: {raw_pattern!r} ({exc}).",
                        invariant="Configured doc_taxonomy.filename_pattern must be a valid regular expression.",
                        fix_hint=f"Fix doc_taxonomy.filename_pattern in {config_path} so it compiles as a Python regex (error: {exc}).",
                    )
                )

        allowed_hint = ", ".join(allowed_subdirs) if allowed_subdirs else "(none configured)"

        if ctx.changed_only:
            prefix = f"{doc_root_rel}/"
            for rel in sorted(ctx.target_files):
                if not rel.startswith(prefix):
                    continue
                if not (ctx.repo_root / rel).is_file():
                    continue
                sub_rel = rel[len(prefix) :]
                parts = tuple(p for p in sub_rel.split("/") if p)
                if not parts:
                    continue

                if any(match_glob(rel, pat) for pat in forbid_globs):
                    findings.append(
                        Finding(
                            rule_id="L1.TAX.FORBIDDEN_DOC",
                            layer="L1_ARCH",
                            scope="docs",
                            severity="error",
                            path=rel,
                            line=None,
                            message=f"Forbidden temporary/WIP documentation file '{rel}'.",
                            invariant="Work-in-progress or forbidden doc globs must not be committed.",
                            fix_hint="Remove the temporary/WIP doc or rename it after promotion.",
                        )
                    )
                    continue

                if allowed_set:
                    if len(parts) == 1:
                        findings.append(
                            Finding(
                                rule_id="L1.TAX.DOC_LAYOUT",
                                layer="L1_ARCH",
                                scope="docs",
                                severity="error",
                                path=rel,
                                line=None,
                                message=f"File '{rel}' sits directly under '{doc_root_rel}/' outside allowed subdirs [{allowed_hint}].",
                                invariant=f"Documents under '{doc_root_rel}/' must live in [{allowed_hint}].",
                                fix_hint=f"Move '{rel}' into one of [{allowed_hint}].",
                            )
                        )
                        continue
                    if parts[0] not in allowed_set:
                        findings.append(
                            Finding(
                                rule_id="L1.TAX.DOC_LAYOUT",
                                layer="L1_ARCH",
                                scope="docs",
                                severity="error",
                                path=rel,
                                line=None,
                                message=f"Directory '{doc_root_rel}/{parts[0]}' is not in allowed subdirs [{allowed_hint}].",
                                invariant=f"Subdirectories under '{doc_root_rel}/' must be one of [{allowed_hint}].",
                                fix_hint=f"Move files from '{doc_root_rel}/{parts[0]}/' into [{allowed_hint}].",
                            )
                        )
                        continue

                if (
                    filename_re is not None
                    and parts[-1].lower().endswith(".md")
                    and parts[0] not in ignore_filename_subdirs
                    and not _is_asset_nested(parts[1:])
                    and filename_re.match(parts[-1]) is None
                ):
                    findings.append(
                        Finding(
                            rule_id="L1.TAX.DOC_FILENAME",
                            layer="L1_ARCH",
                            scope="docs",
                            severity="error",
                            path=rel,
                            line=None,
                            message=f"Doc filename '{parts[-1]}' does not match required pattern '{raw_pattern}'.",
                            invariant=f"Markdown documents under '{doc_root_rel}/' must match '{raw_pattern}'.",
                            fix_hint=f"Rename '{parts[-1]}' to match '{raw_pattern}'.",
                        )
                    )
            return findings

        try:
            top_entries = sorted(os.scandir(doc_root), key=lambda e: e.name)
        except OSError:
            return findings

        for entry in top_entries:
            name = entry.name
            rel_entry = f"{doc_root_rel}/{name}"
            if entry.is_dir(follow_symlinks=False):
                if name in DEFAULT_IGNORED_DIRS:
                    continue
                if allowed_set and name not in allowed_set:
                    findings.append(
                        Finding(
                            rule_id="L1.TAX.DOC_LAYOUT",
                            layer="L1_ARCH",
                            scope="docs",
                            severity="error",
                            path=rel_entry,
                            line=None,
                            message=f"Directory '{rel_entry}' is not in allowed subdirs [{allowed_hint}].",
                            invariant=f"Subdirectories under '{doc_root_rel}/' must be one of [{allowed_hint}].",
                            fix_hint=f"Move contents into one of [{allowed_hint}] and remove '{rel_entry}'.",
                        )
                    )
                    continue

                is_ignored_fn_dir = name in ignore_filename_subdirs
                for dirpath, dirnames, filenames in os.walk(entry.path):
                    dirnames[:] = sorted(d for d in dirnames if d not in DEFAULT_IGNORED_DIRS)
                    base = Path(dirpath)
                    for fname in sorted(filenames):
                        full = base / fname
                        rel = normalize_posix_path(full, ctx.repo_root)
                        if forbid_globs and any(match_glob(rel, pat) for pat in forbid_globs):
                            findings.append(
                                Finding(
                                    rule_id="L1.TAX.FORBIDDEN_DOC",
                                    layer="L1_ARCH",
                                    scope="docs",
                                    severity="error",
                                    path=rel,
                                    line=None,
                                    message=f"Forbidden temporary/WIP documentation file '{rel}'.",
                                    invariant="Work-in-progress or forbidden doc globs must not remain in docs/.",
                                    fix_hint="Remove the temporary/WIP doc or promote it to a numbered document.",
                                )
                            )
                            continue
                        if (
                            not is_ignored_fn_dir
                            and filename_re is not None
                            and fname.lower().endswith(".md")
                        ):
                            sub_parts = tuple(rel[len(rel_entry) + 1 :].split("/"))
                            if not _is_asset_nested(sub_parts) and filename_re.match(fname) is None:
                                findings.append(
                                    Finding(
                                        rule_id="L1.TAX.DOC_FILENAME",
                                        layer="L1_ARCH",
                                        scope="docs",
                                        severity="error",
                                        path=rel,
                                        line=None,
                                        message=f"Doc filename '{fname}' does not match required pattern '{raw_pattern}'.",
                                        invariant=f"Markdown documents under '{doc_root_rel}/' must match '{raw_pattern}'.",
                                        fix_hint=f"Rename '{fname}' to match '{raw_pattern}'.",
                                    )
                                )
            elif entry.is_file(follow_symlinks=False):
                if forbid_globs and any(match_glob(rel_entry, pat) for pat in forbid_globs):
                    findings.append(
                        Finding(
                            rule_id="L1.TAX.FORBIDDEN_DOC",
                            layer="L1_ARCH",
                            scope="docs",
                            severity="error",
                            path=rel_entry,
                            line=None,
                            message=f"Forbidden temporary/WIP documentation file '{rel_entry}'.",
                            invariant="Work-in-progress or forbidden doc globs must not remain in docs/.",
                            fix_hint="Remove the temporary/WIP doc or promote it to a numbered document.",
                        )
                    )
                elif allowed_set:
                    findings.append(
                        Finding(
                            rule_id="L1.TAX.DOC_LAYOUT",
                            layer="L1_ARCH",
                            scope="docs",
                            severity="error",
                            path=rel_entry,
                            line=None,
                            message=f"File '{rel_entry}' sits directly under '{doc_root_rel}/' outside allowed subdirs [{allowed_hint}].",
                            invariant=f"Documents under '{doc_root_rel}/' must live in [{allowed_hint}].",
                            fix_hint=f"Move '{rel_entry}' into one of [{allowed_hint}].",
                        )
                    )
                elif (
                    filename_re is not None
                    and name.lower().endswith(".md")
                    and filename_re.match(name) is None
                ):
                    findings.append(
                        Finding(
                            rule_id="L1.TAX.DOC_FILENAME",
                            layer="L1_ARCH",
                            scope="docs",
                            severity="error",
                            path=rel_entry,
                            line=None,
                            message=f"Doc filename '{name}' does not match required pattern '{raw_pattern}'.",
                            invariant=f"Markdown documents under '{doc_root_rel}/' must match '{raw_pattern}'.",
                            fix_hint=f"Rename '{name}' to match '{raw_pattern}'.",
                        )
                    )

        return findings


class WorkspaceQuarantineCheck:
    """Layer 1 check enforcing Workspace Quarantine Zone (tmp_*, debug_*, *.tmp, *.bak)."""

    id: str = "L1.TAX.QUARANTINE"
    layer: Layer = "L1_ARCH"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        doc_cfg = config.layer1_arch.get("doc_taxonomy")
        doc_forbid = doc_cfg.get("forbid_committed_globs") if isinstance(doc_cfg, Mapping) and doc_cfg else None
        return {
            "quarantine_globs": list(_quarantine_globs_for_config(config)),
            "doc_forbid": doc_forbid,
        }

    def run(self, ctx: CheckContext) -> list[Finding]:
        globs = _quarantine_globs_for_config(ctx.config)
        doc_forbid = _doc_all_forbid_globs(ctx)
        findings: list[Finding] = []

        def _check_candidate(rel: str, fname: str) -> None:
            matched = any(_matches_quarantine_glob(rel, fname, pat) for pat in globs)
            if not matched and rel.startswith("docs/") and fnmatch.fnmatch(fname, "_wip-*.md"):
                if not any(match_glob(rel, pat) for pat in doc_forbid):
                    matched = True
            if matched:
                findings.append(
                    Finding(
                        rule_id="L1.TAX.QUARANTINE",
                        layer="L1_ARCH",
                        scope="code",
                        severity="error",
                        path=rel,
                        line=None,
                        message=f"Quarantine violation: temporary/debug file '{rel}' found inside repo workspace.",
                        invariant=(
                            "Temporary scripts and artifacts (tmp_*, debug_*, *.tmp, *.bak) must "
                            "live in scratch/ or %TEMP%, never inside the repo workspace."
                        ),
                        fix_hint=f"Delete '{rel}' or move it outside the repository workspace.",
                    )
                )

        if ctx.changed_only or ctx.scope_files is not None:
            raw_targets = ctx.target_files if ctx.changed_only else (ctx.scope_files or ())
            for rel in sorted(set(raw_targets)):
                if not rel:
                    continue
                parts = rel.split("/")
                if any(part in _QUARANTINE_IGNORED_DIRS for part in parts[:-1]):
                    continue
                full = ctx.repo_root / rel
                if full.is_file():
                    _check_candidate(rel, full.name)
            return findings

        extra_globs = tuple(g for g in globs if g not in _QUARANTINE_BASENAME_SET)
        extra_basename_globs = tuple(g for g in extra_globs if "/" not in g and "**" not in g)
        extra_path_globs = tuple(g for g in extra_globs if "/" in g or "**" in g)
        hits: list[tuple[str, str]] = []
        stack: list[tuple[str, str]] = [(str(ctx.repo_root), "")]
        while stack:
            cur, rel_dir = stack.pop()
            try:
                with os.scandir(cur) as it:
                    for entry in it:
                        name = entry.name
                        if entry.is_dir(follow_symlinks=False):
                            if name not in _QUARANTINE_IGNORED_DIRS:
                                sub_rel = f"{rel_dir}/{name}" if rel_dir else name
                                stack.append((entry.path, sub_rel))
                        elif entry.is_file(follow_symlinks=False):
                            rel = f"{rel_dir}/{name}" if rel_dir else name
                            if (
                                name.startswith(("tmp_", "debug_"))
                                or name.endswith((".tmp", ".bak"))
                                or (name.startswith("_wip-") and name.endswith(".md") and rel.startswith("docs/"))
                                or (extra_basename_globs and any(fnmatch.fnmatch(name, pat) for pat in extra_basename_globs))
                                or (extra_path_globs and any(match_glob(rel, pat) for pat in extra_path_globs))
                            ):
                                hits.append((rel, name))
            except OSError:
                continue

        hits.sort(key=lambda item: item[0])
        for rel, name in hits:
            _check_candidate(rel, name)
        return findings


CHECKS: tuple[DocTaxonomyCheck | WorkspaceQuarantineCheck, ...] = (
    DocTaxonomyCheck(),
    WorkspaceQuarantineCheck(),
)
