"""Project-agnostic Layer 3 feature map validator and 4-H2 doc checker."""

from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
import re
from typing import Any, Collection, Sequence

from harness.core.config import ConfigError, load_structured_file
from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    VALID_RISK_TIERS,
    Finding,
    RiskTier,
    match_glob,
    normalize_posix_path,
)

DEFAULT_FEATURE_MAP_REL = Path("harness/project/feature_map.yaml")

REQUIRED_FEATURE_H2_SECTIONS: tuple[tuple[str, str], ...] = (
    ("sub-features", "Sub-features"),
    ("how to get to it", "How to get to it"),
    ("driving it", "Driving it"),
    ("gotchas", "Gotchas"),
)

_GLOB_META_RE = re.compile(r"[*?\[\]]")
_H2_RE = re.compile(r"^##\s+(.+?)\s*$")
_FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")


class FeatureMapError(ValueError):
    """Raised when a feature_map.yaml file cannot be parsed or fails boundary schema."""


@dataclass(frozen=True)
class FeatureEntry:
    """Single declared feature mapping code, offline tests, verify contracts, and docs."""

    id: str
    title: str
    risk_tier: RiskTier
    code_globs: tuple[str, ...]
    offline_tests: tuple[str, ...]
    verify_contracts: tuple[str, ...] = ()
    docs: tuple[str, ...] = ()
    user_facing: bool = False
    feature_doc: str | None = None
    sub_features: tuple[str, ...] = ()
    how_to_get_to_it: tuple[str, ...] = ()
    driving_it: tuple[str, ...] = ()
    gotchas: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "risk_tier": self.risk_tier,
            "code_globs": list(self.code_globs),
            "offline_tests": list(self.offline_tests),
            "verify_contracts": list(self.verify_contracts),
            "docs": list(self.docs),
            "user_facing": self.user_facing,
            "feature_doc": self.feature_doc,
            "sub_features": list(self.sub_features),
            "how_to_get_to_it": list(self.how_to_get_to_it),
            "driving_it": list(self.driving_it),
            "gotchas": list(self.gotchas),
        }


@dataclass(frozen=True)
class FeatureMapIssue:
    """Single broken path, missing contract, or 4-H2 violation in feature_map.yaml."""

    feature_id: str
    rule_id: str
    field: str
    message: str
    path: str

    def to_finding(self) -> Finding:
        return Finding(
            rule_id=self.rule_id,
            layer="L3_VERIFY",
            scope="harness",
            severity="error",
            path=self.path,
            line=None,
            message=f"[{self.feature_id}] {self.message}",
            invariant=(
                "Every feature in feature_map.yaml must resolve to live code, offline tests, "
                "valid docs, and (for Tier 2/3) declared verify contracts."
            ),
            fix_hint=(
                f"Update '{self.field}' for feature '{self.feature_id}' in {self.path} "
                "so it points to an existing repository artifact."
            ),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "feature_id": self.feature_id,
            "rule_id": self.rule_id,
            "field": self.field,
            "message": self.message,
            "path": self.path,
        }


@dataclass(frozen=True)
class FeatureMapValidationResult:
    """Outcome of validating a repository's feature_map.yaml."""

    valid: bool
    feature_count: int
    issues: tuple[FeatureMapIssue, ...]
    source_path: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "valid": self.valid,
            "feature_count": self.feature_count,
            "issue_count": len(self.issues),
            "source_path": self.source_path,
            "issues": [issue.to_dict() for issue in self.issues],
        }


def _as_str_tuple(raw: Any, field_name: str, feature_id: str) -> tuple[str, ...]:
    if raw is None:
        return ()
    if isinstance(raw, str):
        cleaned = raw.strip()
        return (cleaned,) if cleaned else ()
    if not isinstance(raw, (list, tuple)):
        raise FeatureMapError(
            f"Feature '{feature_id}' field '{field_name}' must be a list of strings"
        )
    out: list[str] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, str) or not item.strip():
            raise FeatureMapError(
                f"Feature '{feature_id}' field '{field_name}[{idx}]' must be a non-empty string"
            )
        out.append(item.strip())
    return tuple(out)


def load_feature_map(
    path: Path,
    *,
    force_stdlib_yaml: bool = False,
) -> tuple[FeatureEntry, ...]:
    """Load and parse a feature_map.yaml file at the boundary."""
    resolved = Path(path).resolve()
    try:
        raw = load_structured_file(resolved, force_stdlib_yaml=force_stdlib_yaml)
    except ConfigError as exc:
        raise FeatureMapError(str(exc)) from exc

    raw_features = raw.get("features")
    if not isinstance(raw_features, list):
        raise FeatureMapError(f"Expected top-level 'features' list in {resolved}")

    entries: list[FeatureEntry] = []
    seen_ids: set[str] = set()
    for idx, item in enumerate(raw_features):
        if not isinstance(item, dict):
            raise FeatureMapError(f"features[{idx}] in {resolved} must be a mapping")
        raw_id = item.get("id")
        if not isinstance(raw_id, str) or not raw_id.strip():
            raise FeatureMapError(f"features[{idx}] in {resolved} requires non-empty string 'id'")
        feature_id = raw_id.strip()
        if feature_id in seen_ids:
            raise FeatureMapError(f"Duplicate feature id {feature_id!r} in {resolved}")
        seen_ids.add(feature_id)

        raw_title = item.get("title", feature_id)
        if not isinstance(raw_title, str) or not raw_title.strip():
            raise FeatureMapError(f"Feature '{feature_id}' requires non-empty string 'title'")

        raw_tier = item.get("risk_tier", 2)
        if isinstance(raw_tier, bool) or not isinstance(raw_tier, int) or raw_tier not in VALID_RISK_TIERS:
            raise FeatureMapError(
                f"Feature '{feature_id}' has invalid risk_tier {raw_tier!r} (expected 1, 2, or 3)"
            )
        risk_tier: RiskTier = 1 if raw_tier == 1 else (2 if raw_tier == 2 else 3)

        raw_user_facing = item.get("user_facing", False)
        if not isinstance(raw_user_facing, bool):
            raise FeatureMapError(f"Feature '{feature_id}' field 'user_facing' must be a boolean")

        raw_fdoc = item.get("feature_doc")
        if raw_fdoc is not None and (not isinstance(raw_fdoc, str) or not raw_fdoc.strip()):
            raise FeatureMapError(f"Feature '{feature_id}' field 'feature_doc' must be a string")

        contracts_raw = item.get("verify_contracts", item.get("verify_contract"))

        entries.append(
            FeatureEntry(
                id=feature_id,
                title=raw_title.strip(),
                risk_tier=risk_tier,
                code_globs=_as_str_tuple(item.get("code_globs"), "code_globs", feature_id),
                offline_tests=_as_str_tuple(item.get("offline_tests"), "offline_tests", feature_id),
                verify_contracts=_as_str_tuple(contracts_raw, "verify_contracts", feature_id),
                docs=_as_str_tuple(item.get("docs"), "docs", feature_id),
                user_facing=raw_user_facing,
                feature_doc=raw_fdoc.strip() if isinstance(raw_fdoc, str) else None,
                sub_features=_as_str_tuple(item.get("sub_features"), "sub_features", feature_id),
                how_to_get_to_it=_as_str_tuple(
                    item.get("how_to_get_to_it"), "how_to_get_to_it", feature_id
                ),
                driving_it=_as_str_tuple(item.get("driving_it"), "driving_it", feature_id),
                gotchas=_as_str_tuple(item.get("gotchas"), "gotchas", feature_id),
            )
        )
    return tuple(entries)


def _matches_h2_prefix(heading: str, prefix: str) -> bool:
    return heading == prefix or heading.startswith((f"{prefix} ", f"{prefix}(", f"{prefix}:"))


def validate_feature_doc_4h2(doc_path: Path) -> list[str]:
    """Validate a user-facing Feature Map Markdown file against the 4-H2 contract."""
    resolved = Path(doc_path).resolve()
    if not resolved.is_file():
        return [f"Feature doc not found: {doc_path}"]

    text = resolved.read_text(encoding="utf-8-sig")
    sections: dict[str, list[str]] = {}
    order_index = {prefix: idx for idx, (prefix, _label) in enumerate(REQUIRED_FEATURE_H2_SECTIONS)}
    label_by_prefix = dict(REQUIRED_FEATURE_H2_SECTIONS)
    max_seen_idx = -1
    order_errors: list[str] = []
    current_key: str | None = None
    in_fence = False

    for line in text.splitlines():
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            if current_key is not None:
                sections[current_key].append(line)
            continue
        if not in_fence:
            match = _H2_RE.match(line)
            if match:
                heading = match.group(1).strip().lower()
                matched_key: str | None = None
                for prefix, _label in REQUIRED_FEATURE_H2_SECTIONS:
                    if _matches_h2_prefix(heading, prefix):
                        matched_key = prefix
                        break
                current_key = matched_key
                if current_key is not None:
                    if current_key not in sections:
                        sections[current_key] = []
                    section_idx = order_index[current_key]
                    if section_idx < max_seen_idx:
                        order_errors.append(
                            f"Required H2 section '## {label_by_prefix[current_key]}' appears out of canonical order"
                        )
                    else:
                        max_seen_idx = section_idx
                continue
        if current_key is not None and line.strip():
            sections[current_key].append(line.strip())

    errors: list[str] = []
    for prefix, label in REQUIRED_FEATURE_H2_SECTIONS:
        if prefix not in sections:
            errors.append(f"Missing required H2 section '## {label}'")
        elif not sections[prefix]:
            errors.append(f"Required H2 section '## {label}' has empty body")
    errors.extend(order_errors)
    return errors


def render_feature_doc_4h2(entry: FeatureEntry) -> str:
    """Render a 4-H2 Feature Map Markdown document from a FeatureEntry."""
    def _bullets(items: Sequence[str]) -> list[str]:
        return [f"- {item}" for item in items] if items else ["- (none)"]

    lines = [
        f"# {entry.title}",
        "",
        "## Sub-features",
        *_bullets(entry.sub_features),
        "",
        "## How to get to it (user POV)",
        *_bullets(entry.how_to_get_to_it),
        "",
        "## Driving it",
        *_bullets(entry.driving_it),
        "",
        "## Gotchas",
        *_bullets(entry.gotchas),
        "",
    ]
    return "\n".join(lines)


def _static_glob_prefix(pattern: str) -> str:
    norm = normalize_posix_path(pattern)
    parts = norm.split("/")
    static_parts: list[str] = []
    for part in parts:
        if _GLOB_META_RE.search(part):
            break
        static_parts.append(part)
    return "/".join(static_parts)


def _pattern_matches_any_file(repo_root: Path, pattern: str) -> bool:
    norm = normalize_posix_path(pattern)
    if not norm or norm.startswith("..") or norm.startswith("/"):
        return False

    if not _GLOB_META_RE.search(norm):
        candidate = (repo_root / norm).resolve()
        try:
            candidate.relative_to(repo_root)
        except ValueError:
            return False
        return candidate.is_file()

    prefix = _static_glob_prefix(norm)
    start_dir = (repo_root / prefix).resolve() if prefix else repo_root
    try:
        start_dir.relative_to(repo_root)
    except ValueError:
        return False
    if not start_dir.exists():
        return False
    if start_dir.is_file():
        return match_glob(normalize_posix_path(start_dir, repo_root), norm)

    for dirpath, dirnames, filenames in os.walk(start_dir):
        dirnames[:] = sorted(d for d in dirnames if d not in DEFAULT_IGNORED_DIRS)
        base = Path(dirpath)
        for fname in filenames:
            rel = normalize_posix_path(base / fname, repo_root)
            if match_glob(rel, norm):
                return True
    return False


def validate_feature_map(
    repo_root: Path,
    feature_map_path: Path | None = None,
    *,
    known_contracts: Collection[str] | None = None,
    force_stdlib_yaml: bool = False,
) -> FeatureMapValidationResult:
    """Validate feature_map.yaml against live repository paths and contracts."""
    root = Path(repo_root).resolve()
    target = (
        (feature_map_path if feature_map_path.is_absolute() else root / feature_map_path).resolve()
        if feature_map_path is not None
        else (root / DEFAULT_FEATURE_MAP_REL).resolve()
    )
    rel_source = normalize_posix_path(target, root)

    entries = load_feature_map(target, force_stdlib_yaml=force_stdlib_yaml)
    issues: list[FeatureMapIssue] = []

    if not entries:
        issues.append(
            FeatureMapIssue(
                feature_id="*",
                rule_id="L3.FMAP.EMPTY",
                field="features",
                message="feature_map.yaml declares zero features",
                path=rel_source,
            )
        )

    known_set = set(known_contracts) if known_contracts is not None else None

    for entry in entries:
        if not entry.code_globs:
            issues.append(
                FeatureMapIssue(
                    feature_id=entry.id,
                    rule_id="L3.FMAP.CODE_GLOB_EMPTY",
                    field="code_globs",
                    message="Feature must declare at least one code_globs pattern",
                    path=rel_source,
                )
            )
        else:
            for pattern in entry.code_globs:
                if not _pattern_matches_any_file(root, pattern):
                    issues.append(
                        FeatureMapIssue(
                            feature_id=entry.id,
                            rule_id="L3.FMAP.CODE_GLOB_NO_MATCH",
                            field="code_globs",
                            message=f"Code glob matched zero existing files: '{pattern}'",
                            path=rel_source,
                        )
                    )

        if not entry.offline_tests:
            issues.append(
                FeatureMapIssue(
                    feature_id=entry.id,
                    rule_id="L3.FMAP.OFFLINE_TEST_MISSING",
                    field="offline_tests",
                    message="Feature must declare at least one offline test path or glob",
                    path=rel_source,
                )
            )
        else:
            for pattern in entry.offline_tests:
                if not _pattern_matches_any_file(root, pattern):
                    issues.append(
                        FeatureMapIssue(
                            feature_id=entry.id,
                            rule_id="L3.FMAP.OFFLINE_TEST_NO_MATCH",
                            field="offline_tests",
                            message=f"Offline test path/glob matched zero files: '{pattern}'",
                            path=rel_source,
                        )
                    )

        if entry.risk_tier in (2, 3) and not entry.verify_contracts:
            issues.append(
                FeatureMapIssue(
                    feature_id=entry.id,
                    rule_id="L3.FMAP.CONTRACT_REQUIRED",
                    field="verify_contracts",
                    message=(
                        f"Tier {entry.risk_tier} feature must map to at least one verification contract"
                    ),
                    path=rel_source,
                )
            )
        if known_set is not None:
            for contract_id in entry.verify_contracts:
                if contract_id not in known_set:
                    issues.append(
                        FeatureMapIssue(
                            feature_id=entry.id,
                            rule_id="L3.FMAP.CONTRACT_UNKNOWN",
                            field="verify_contracts",
                            message=f"References unknown verification contract: '{contract_id}'",
                            path=rel_source,
                        )
                    )

        if not entry.docs:
            issues.append(
                FeatureMapIssue(
                    feature_id=entry.id,
                    rule_id="L3.FMAP.DOC_MISSING",
                    field="docs",
                    message="Feature must declare at least one valid doc pointer",
                    path=rel_source,
                )
            )
        else:
            for doc_rel in entry.docs:
                if not _pattern_matches_any_file(root, doc_rel):
                    issues.append(
                        FeatureMapIssue(
                            feature_id=entry.id,
                            rule_id="L3.FMAP.DOC_NOT_FOUND",
                            field="docs",
                            message=f"Document pointer does not exist: '{doc_rel}'",
                            path=rel_source,
                        )
                    )

        if entry.feature_doc is not None:
            fdoc_path = (root / entry.feature_doc).resolve()
            if not _pattern_matches_any_file(root, entry.feature_doc):
                issues.append(
                    FeatureMapIssue(
                        feature_id=entry.id,
                        rule_id="L3.FMAP.FEATURE_DOC_NOT_FOUND",
                        field="feature_doc",
                        message=f"4-H2 feature_doc not found: '{entry.feature_doc}'",
                        path=rel_source,
                    )
                )
            else:
                for h2_err in validate_feature_doc_4h2(fdoc_path):
                    issues.append(
                        FeatureMapIssue(
                            feature_id=entry.id,
                            rule_id="L3.FMAP.FEATURE_DOC_4H2",
                            field="feature_doc",
                            message=f"{entry.feature_doc}: {h2_err}",
                            path=rel_source,
                        )
                    )
        elif entry.user_facing:
            inline_required = (
                ("sub_features", entry.sub_features),
                ("how_to_get_to_it", entry.how_to_get_to_it),
                ("driving_it", entry.driving_it),
                ("gotchas", entry.gotchas),
            )
            for field_name, vals in inline_required:
                if not vals:
                    issues.append(
                        FeatureMapIssue(
                            feature_id=entry.id,
                            rule_id="L3.FMAP.USER_FACING_4H2",
                            field=field_name,
                            message=(
                                f"User-facing feature must provide 'feature_doc' or non-empty "
                                f"4-H2 field '{field_name}'"
                            ),
                            path=rel_source,
                        )
                    )

    return FeatureMapValidationResult(
        valid=len(issues) == 0,
        feature_count=len(entries),
        issues=tuple(issues),
        source_path=rel_source,
    )
