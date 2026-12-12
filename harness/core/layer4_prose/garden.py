"""Layer 4 gardening audit engine (`python harness/cli.py audit`)."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import date
import hashlib
import importlib
import inspect
import json
import os
from pathlib import Path
import re
import sys
import time
from typing import Any, Collection, Literal, Mapping, Sequence

from harness import __version__ as HARNESS_VERSION
from harness.core.config import (
    ConfigError,
    compute_config_hash,
    deep_merge_config,
    load_config,
    load_structured_file,
    resolve_config_path,
)
from harness.core.layer4_prose.agents_gen import AgentsCheckResult, check_agents_md
from harness.core.layer4_prose.exceptions import ExceptionAuditResult, validate_exceptions
from harness.core.layer4_prose.graduate import IncidentAuditResult, audit_incidents
from harness.core.schema import (
    AntiTamperConfig,
    CheckResult,
    Finding,
    HarnessConfig,
    HooksConfig,
    ProjectConfig,
    RiskTiersConfig,
    SchemaValidationError,
    Severity,
    normalize_posix_path,
)

VERSION_FILE_REL = "harness/VERSION"
MANIFEST_COMPANION_REL = "harness/MANIFEST.sha256"

_TRACKED_CORE_DIRS: tuple[str, ...] = ("harness/core", "harness/profiles")
_TRACKED_CORE_FILES: tuple[str, ...] = ("harness/cli.py",)
_IGNORED_MANIFEST_DIRS: frozenset[str] = frozenset({"__pycache__", ".pytest_cache", ".mypy_cache"})
_IGNORED_MANIFEST_SUFFIXES: tuple[str, ...] = (".pyc", ".pyo")
_IGNORED_MANIFEST_NAMES: frozenset[str] = frozenset({".DS_Store", "Thumbs.db"})

_SHA256_LINE_RE = re.compile(r"^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$")
_YAML_HASH_ENTRY_RE = re.compile(r'^\s*["\']?([^"\':\s][^"\':]*?)["\']?\s*:\s*["\']?([0-9a-fA-F]{64})["\']?\s*$')
_VERSION_LINE_RE = re.compile(r"^\s*version\s*[:=]\s*['\"]?([^'\"\s#]+)['\"]?\s*$", re.IGNORECASE)
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")


@dataclass(frozen=True)
class ManifestAuditResult:
    """Integrity verification outcome for harness/VERSION MANIFEST.sha256."""

    status: Literal["verified", "missing", "failed"]
    version: str | None
    tracked_count: int
    findings: tuple[Finding, ...]


@dataclass(frozen=True)
class AuditReport:
    """Aggregated Layer 4 governance and gardening audit result."""

    result: CheckResult
    manifest: ManifestAuditResult
    exceptions: ExceptionAuditResult
    agents: AgentsCheckResult
    incidents: IncidentAuditResult

    def to_dict(self) -> dict[str, Any]:
        payload = self.result.to_dict()
        payload["command"] = "audit"
        payload["metadata"] = {
            "manifest_status": self.manifest.status,
            "manifest_version": self.manifest.version,
            "manifest_tracked_files": self.manifest.tracked_count,
            "exceptions_file": self.exceptions.path,
            "exceptions_valid_count": len(self.exceptions.records),
            "exceptions_max_ttl_days": self.exceptions.max_ttl_days,
            "agents_md_path": self.agents.path,
            "agents_md_lines": self.agents.line_count,
            "agents_md_max_lines": self.agents.max_lines,
            "agents_md_matrix_up_to_date": self.agents.matrix_up_to_date,
            "incidents_file": self.incidents.path,
            "incidents_count": len(self.incidents.records),
            "incidents_ungraduated_repeats": len(self.incidents.repeat_groups),
        }
        return payload


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def collect_core_manifest(repo_root: Path) -> dict[str, str]:
    """Compute deterministic sorted SHA-256 digests for harness core, profiles, and cli.py."""
    root = Path(repo_root).resolve()
    entries: dict[str, str] = {}

    for rel_file in _TRACKED_CORE_FILES:
        full = root / rel_file
        if full.is_file():
            entries[normalize_posix_path(full, root)] = _sha256_file(full)

    for rel_dir in _TRACKED_CORE_DIRS:
        base_dir = root / rel_dir
        if not base_dir.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(base_dir):
            dirnames[:] = sorted(d for d in dirnames if d not in _IGNORED_MANIFEST_DIRS)
            cur = Path(dirpath)
            for fname in sorted(filenames):
                if fname in _IGNORED_MANIFEST_NAMES or fname.endswith(_IGNORED_MANIFEST_SUFFIXES):
                    continue
                full = cur / fname
                entries[normalize_posix_path(full, root)] = _sha256_file(full)

    return dict(sorted(entries.items()))


def format_version_manifest(repo_root: Path, *, version: str = HARNESS_VERSION) -> str:
    """Format a canonical harness/VERSION document containing semver and MANIFEST.sha256 lines."""
    entries = collect_core_manifest(repo_root)
    lines = [
        f"version: {version}",
        "# MANIFEST.sha256",
    ]
    for rel_path, digest in entries.items():
        lines.append(f"{digest}  {rel_path}")
    return "\n".join(lines) + "\n"


def _parse_manifest_entries(text: str) -> tuple[str | None, list[tuple[str, str]]]:
    stripped = text.strip()
    if not stripped:
        return None, []

    if stripped.startswith("{"):
        parsed = json.loads(stripped, object_pairs_hook=tuple)
        if isinstance(parsed, tuple):
            top_dict = {k: v for k, v in parsed if isinstance(k, str)}
            ver = top_dict.get("version")
            version_str = str(ver).strip() if isinstance(ver, str) and ver.strip() else None
            raw_map = None
            for map_key in ("MANIFEST.sha256", "manifest", "files", "sha256"):
                candidate_map = top_dict.get(map_key)
                if isinstance(candidate_map, tuple):
                    raw_map = candidate_map
                    break
            entries: list[tuple[str, str]] = []
            if raw_map is not None:
                for key, val in raw_map:
                    if (
                        isinstance(key, str)
                        and isinstance(val, str)
                        and re.fullmatch(r"[0-9a-fA-F]{64}", val.strip())
                    ):
                        entries.append((key, val.strip().lower()))
            return version_str, entries

    version_str = None
    entries = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        sha_match = _SHA256_LINE_RE.match(line)
        if sha_match:
            digest = sha_match.group(1).lower()
            raw_rel = sha_match.group(2).strip()
            if raw_rel:
                entries.append((raw_rel, digest))
            continue
        ver_match = _VERSION_LINE_RE.match(line)
        if ver_match and version_str is None:
            version_str = ver_match.group(1).strip()
            continue
        yaml_match = _YAML_HASH_ENTRY_RE.match(raw_line)
        if yaml_match:
            raw_rel = yaml_match.group(1).strip()
            digest = yaml_match.group(2).lower()
            if raw_rel and raw_rel.lower() not in ("version", "schema_version"):
                entries.append((raw_rel, digest))
            continue
        if version_str is None and re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][A-Za-z0-9_.-]+)?", line):
            version_str = line

    return version_str, entries


def _validate_manifest_path(raw_path: str, root: Path) -> tuple[bool, str]:
    cleaned = raw_path.strip().replace("\\", "/")
    if (
        not cleaned
        or cleaned.startswith("/")
        or _DRIVE_PREFIX_RE.match(cleaned)
        or Path(raw_path.strip()).is_absolute()
    ):
        return False, cleaned or raw_path
    if ".." in cleaned.split("/"):
        return False, cleaned
    norm_rel = normalize_posix_path(cleaned)
    if (
        not norm_rel
        or norm_rel.startswith("/")
        or _DRIVE_PREFIX_RE.match(norm_rel)
        or ".." in norm_rel.split("/")
    ):
        return False, norm_rel or cleaned
    resolved_root = root.resolve()
    try:
        resolved_target = (resolved_root / norm_rel).resolve()
    except OSError:
        return False, norm_rel
    if not resolved_target.is_relative_to(resolved_root):
        return False, norm_rel
    is_tracked = norm_rel in _TRACKED_CORE_FILES or any(
        norm_rel.startswith(f"{prefix}/") for prefix in _TRACKED_CORE_DIRS
    )
    return is_tracked, norm_rel


def _collect_validated_manifest_entries(
    raw_entries: Sequence[tuple[str, str]],
    root: Path,
    manifest_rel: str,
) -> tuple[dict[str, str], list[Finding]]:
    validated: dict[str, str] = {}
    findings: list[Finding] = []
    for raw_path, digest in raw_entries:
        valid_path, norm_rel = _validate_manifest_path(raw_path, root)
        if not valid_path:
            findings.append(
                Finding(
                    rule_id="L4.MANIFEST.INVALID_PATH",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=norm_rel,
                    line=None,
                    message=(
                        f"Manifest entry '{raw_path}' in {manifest_rel} is outside tracked core paths "
                        "(harness/core/**, harness/profiles/**, harness/cli.py) or attempts path traversal."
                    ),
                    invariant=(
                        "MANIFEST.sha256 may only reference repository-relative files under "
                        "harness/core/, harness/profiles/, and harness/cli.py."
                    ),
                    fix_hint=f"Remove or fix invalid manifest path '{raw_path}' in {manifest_rel}.",
                )
            )
            continue
        if norm_rel in validated:
            findings.append(
                Finding(
                    rule_id="L4.MANIFEST.DUPLICATE_ENTRY",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=norm_rel,
                    line=None,
                    message=f"Duplicate manifest entry for '{norm_rel}' in {manifest_rel}.",
                    invariant="Every tracked core file may appear at most once in MANIFEST.sha256.",
                    fix_hint=f"Deduplicate entries for '{norm_rel}' in {manifest_rel}.",
                )
            )
            continue
        validated[norm_rel] = digest
    return validated, findings


def verify_version_manifest(
    repo_root: Path,
    config: HarnessConfig | None = None,
    *,
    strict: bool = False,
) -> ManifestAuditResult:
    """Verify harness/VERSION (and optional harness/MANIFEST.sha256) against core files."""
    root = Path(repo_root).resolve()
    version_file = root / VERSION_FILE_REL
    companion_file = root / MANIFEST_COMPANION_REL
    require_manifest = bool(
        config is not None and config.layer4_prose.get("require_version_manifest")
    )

    if not version_file.is_file() and not companion_file.is_file():
        severity: Severity = "error" if (strict and require_manifest) else "info"
        return ManifestAuditResult(
            status="missing",
            version=None,
            tracked_count=0,
            findings=(
                Finding(
                    rule_id="L4.MANIFEST.MISSING",
                    layer="L4_PROSE",
                    scope="harness",
                    severity=severity,
                    path=VERSION_FILE_REL,
                    line=None,
                    message=(
                        f"{VERSION_FILE_REL} not found; core MANIFEST.sha256 integrity verification skipped."
                    ),
                    invariant="Core harness files should be pinned by a cryptographic MANIFEST.sha256 in harness/VERSION.",
                    fix_hint=(
                        "Generate harness/VERSION containing MANIFEST.sha256 hashes for harness/core/, "
                        "harness/profiles/, and harness/cli.py."
                    ),
                ),
            ),
        )

    authoritative_file = version_file if version_file.is_file() else companion_file
    authoritative_rel = normalize_posix_path(authoritative_file, root)
    parsed_version: str | None = None
    try:
        parsed_version, raw_entries = _parse_manifest_entries(
            authoritative_file.read_text(encoding="utf-8-sig")
        )
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        return ManifestAuditResult(
            status="failed",
            version=None,
            tracked_count=0,
            findings=(
                Finding(
                    rule_id="L4.MANIFEST.MALFORMED",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=authoritative_rel,
                    line=None,
                    message=f"Failed to parse manifest file {authoritative_rel}: {exc}.",
                    invariant="harness/VERSION MANIFEST.sha256 must be readable and well-formed.",
                    fix_hint=f"Regenerate {authoritative_rel} with valid SHA-256 entries.",
                ),
            ),
        )

    expected_entries, entry_findings = _collect_validated_manifest_entries(
        raw_entries,
        root,
        authoritative_rel,
    )

    findings: list[Finding] = list(entry_findings)

    if version_file.is_file() and companion_file.is_file():
        conflict_reason: str | None = None
        try:
            _, comp_raw = _parse_manifest_entries(companion_file.read_text(encoding="utf-8-sig"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            conflict_reason = f"companion manifest could not be parsed ({exc})"
        else:
            comp_entries, comp_findings = _collect_validated_manifest_entries(
                comp_raw,
                root,
                MANIFEST_COMPANION_REL,
            )
            if comp_findings or comp_entries != expected_entries:
                conflict_reason = (
                    "companion harness/MANIFEST.sha256 disagrees with authoritative harness/VERSION"
                )
        if conflict_reason is not None:
            findings.append(
                Finding(
                    rule_id="L4.MANIFEST.CONFLICT",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=MANIFEST_COMPANION_REL,
                    line=None,
                    message=f"Manifest conflict: {conflict_reason}.",
                    invariant="Unprotected companion harness/MANIFEST.sha256 must never override or diverge from harness/VERSION.",
                    fix_hint=(
                        f"Remove {MANIFEST_COMPANION_REL} or regenerate it to match {VERSION_FILE_REL} exactly."
                    ),
                )
            )

    if not expected_entries and not findings:
        return ManifestAuditResult(
            status="failed",
            version=parsed_version,
            tracked_count=0,
            findings=(
                Finding(
                    rule_id="L4.MANIFEST.MALFORMED",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=authoritative_rel,
                    line=None,
                    message=f"{authoritative_rel} exists but declares 0 SHA-256 manifest entries.",
                    invariant="harness/VERSION must contain cryptographic SHA-256 entries for core files.",
                    fix_hint=f"Populate {authoritative_rel} with sorted '<sha256>  <path>' lines for harness core files.",
                ),
            ),
        )
    for rel_path, expected_digest in sorted(expected_entries.items()):
        full = root / rel_path
        if not full.is_file():
            findings.append(
                Finding(
                    rule_id="L4.MANIFEST.MISSING_FILE",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_path,
                    line=None,
                    message=f"Manifest-tracked core file '{rel_path}' is missing on disk.",
                    invariant="Every file pinned in harness/VERSION MANIFEST.sha256 must exist intact.",
                    fix_hint=f"Restore '{rel_path}' or obtain maintainer approval to regenerate harness/VERSION.",
                )
            )
            continue
        actual_digest = _sha256_file(full)
        if actual_digest != expected_digest:
            findings.append(
                Finding(
                    rule_id="L4.MANIFEST.TAMPERED",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_path,
                    line=None,
                    message=(
                        f"SHA-256 mismatch for '{rel_path}': expected {expected_digest[:12]}..., "
                        f"got {actual_digest[:12]}... (possible core tampering)."
                    ),
                    invariant="Files under harness/core/, harness/profiles/, and harness/cli.py must match MANIFEST.sha256.",
                    fix_hint=(
                        f"Revert unauthorized edits to '{rel_path}', or regenerate harness/VERSION "
                        "through a human-reviewed maintainer PR."
                    ),
                )
            )

    current_core = collect_core_manifest(root)
    for rel_path in sorted(current_core):
        if rel_path not in expected_entries:
            findings.append(
                Finding(
                    rule_id="L4.MANIFEST.UNTRACKED_CORE_FILE",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_path,
                    line=None,
                    message=f"Core file '{rel_path}' is present on disk but absent from MANIFEST.sha256.",
                    invariant="No untracked files may be added under harness/core/ or harness/profiles/ without updating harness/VERSION.",
                    fix_hint=(
                        f"Remove unexpected file '{rel_path}' or update harness/VERSION with maintainer approval."
                    ),
                )
            )

    return ManifestAuditResult(
        status="failed" if findings else "verified",
        version=parsed_version,
        tracked_count=len(expected_entries),
        findings=tuple(findings),
    )


def _normalize_optional_findings(
    raw: Any,
    *,
    default_rule_id: str,
    default_path: str,
    default_fix: str,
) -> list[Finding]:
    if raw is None:
        return []
    if hasattr(raw, "findings"):
        raw = getattr(raw, "findings")
    elif hasattr(raw, "issues"):
        raw = getattr(raw, "issues")
    if isinstance(raw, Finding):
        return [raw]
    if isinstance(raw, Sequence) and not isinstance(raw, (str, bytes)):
        out: list[Finding] = []
        for item in raw:
            if isinstance(item, Finding):
                out.append(item)
            elif hasattr(item, "to_finding") and callable(getattr(item, "to_finding")):
                converted = item.to_finding()
                if isinstance(converted, Finding):
                    out.append(converted)
            elif isinstance(item, str) and item.strip():
                out.append(
                    Finding(
                        rule_id=default_rule_id,
                        layer="L4_PROSE",
                        scope="harness",
                        severity="error",
                        path=default_path,
                        line=None,
                        message=item.strip(),
                        invariant=f"Optional governance check {default_rule_id} must pass with zero drift.",
                        fix_hint=default_fix,
                    )
                )
        return out
    return []


def _invoke_optional_hook(
    fn: Any,
    repo_root: Path,
    config: HarnessConfig,
    *,
    strict: bool,
    target_path: Path | None = None,
    known_contracts: Collection[str] | None = None,
    force_stdlib_yaml: bool = False,
) -> Any:
    sig = inspect.signature(fn)
    params = sig.parameters
    kwargs: dict[str, Any] = {}
    if "strict" in params:
        kwargs["strict"] = strict
    if "check" in params:
        kwargs["check"] = True
    if "check_only" in params:
        kwargs["check_only"] = True
    if "known_contracts" in params and known_contracts is not None:
        kwargs["known_contracts"] = known_contracts
    if "force_stdlib_yaml" in params:
        kwargs["force_stdlib_yaml"] = force_stdlib_yaml

    positional_args: list[Any] = []
    for param in params.values():
        if param.kind not in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        ):
            continue
        if param.name in kwargs:
            continue
        pname = param.name.lower()
        if "config" in pname or pname in ("cfg", "_cfg"):
            positional_args.append(config)
        elif target_path is not None and ("path" in pname or "file" in pname):
            positional_args.append(target_path)
        elif "repo" in pname or "root" in pname:
            positional_args.append(repo_root)
        elif param.default is inspect.Parameter.empty:
            positional_args.append(repo_root if not positional_args else config)
        else:
            break
    return fn(*positional_args, **kwargs)


def _collect_optional_exception_types(module: Any, *attr_names: str) -> tuple[type[BaseException], ...]:
    exc_types: list[type[BaseException]] = [
        ConfigError,
        SchemaValidationError,
        ValueError,
        OSError,
        UnicodeDecodeError,
    ]
    for name in attr_names:
        candidate = getattr(module, name, None)
        if isinstance(candidate, type) and issubclass(candidate, Exception):
            exc_types.append(candidate)
    return tuple(exc_types)


def _resolve_known_contracts(
    repo_root: Path,
    config: HarnessConfig,
    *,
    force_stdlib_yaml: bool,
) -> tuple[Collection[str] | None, Finding | None]:
    mod_name = "harness.core.layer3_verify.contract"
    try:
        contract_mod = importlib.import_module(mod_name)
    except ModuleNotFoundError as exc:
        if exc.name == mod_name or mod_name.startswith(f"{exc.name}."):
            return None, None
        raise
    load_contracts_fn = getattr(contract_mod, "load_contracts", None)
    if not callable(load_contracts_fn):
        return None, None

    raw_dir = config.layer3_verify.get("contracts_dir", "harness/project/verify_contracts")
    rel_dir = normalize_posix_path(str(raw_dir)) if isinstance(raw_dir, str) else "harness/project/verify_contracts"
    contracts_path = (repo_root / rel_dir).resolve()
    if not contracts_path.is_dir():
        return (), None
    has_contract_files = any(
        p.is_file() and p.suffix.lower() in (".yaml", ".yml", ".json")
        for p in contracts_path.iterdir()
    )
    if not has_contract_files:
        return (), None

    exc_types = _collect_optional_exception_types(contract_mod, "ContractError")
    try:
        contracts = load_contracts_fn(
            repo_root,
            config=config,
            force_stdlib_yaml=force_stdlib_yaml,
        )
    except exc_types as exc:
        return None, Finding(
            rule_id="L4.FEATURE_MAP.CONTRACT_LOAD_ERROR",
            layer="L4_PROSE",
            scope="harness",
            severity="error",
            path=rel_dir,
            line=None,
            message=f"Failed to load Layer 3 verification contracts from {rel_dir}: {exc}",
            invariant="Verification contract definitions must be valid UTF-8 YAML conforming to Layer 3 schema.",
            fix_hint=f"Fix malformed contract definitions under {rel_dir}.",
        )
    if isinstance(contracts, Mapping):
        return tuple(sorted(str(k) for k in contracts.keys())), None
    return None, None


def _check_optional_sync_drift(
    repo_root: Path,
    config: HarnessConfig,
    *,
    strict: bool,
    force_stdlib_yaml: bool = False,
) -> tuple[bool, list[Finding]]:
    module = None
    for mod_name in ("harness.core.sync.shimmer", "harness.core.sync"):
        try:
            module = importlib.import_module(mod_name)
            break
        except ModuleNotFoundError as exc:
            if exc.name == mod_name or mod_name.startswith(f"{exc.name}."):
                continue
            raise
    if module is None:
        return False, []

    exc_types = _collect_optional_exception_types(module, "SyncError", "ShimmerError")
    for attr_name in ("check_shims", "audit_shims", "verify_shims", "check_sync"):
        fn = getattr(module, attr_name, None)
        if callable(fn):
            try:
                raw = _invoke_optional_hook(
                    fn,
                    repo_root,
                    config,
                    strict=strict,
                    force_stdlib_yaml=force_stdlib_yaml,
                )
            except exc_types as exc:
                return True, [
                    Finding(
                        rule_id="L4.SYNC.SHIM_DRIFT",
                        layer="L4_PROSE",
                        scope="harness",
                        severity="error",
                        path="harness.yaml",
                        line=None,
                        message=f"Optional hook sync check failed: {exc}",
                        invariant="Optional hook sync check must run cleanly with valid UTF-8 config and shim files.",
                        fix_hint="Inspect hook shim files and run `python harness/cli.py sync-hooks`.",
                    )
                ]
            return True, _normalize_optional_findings(
                raw,
                default_rule_id="L4.SYNC.SHIM_DRIFT",
                default_path="harness.yaml",
                default_fix="Run `python harness/cli.py sync-hooks` to resynchronize hook shims.",
            )
    return False, []


def _check_optional_feature_map(
    repo_root: Path,
    config: HarnessConfig,
    *,
    strict: bool,
    force_stdlib_yaml: bool = False,
) -> tuple[bool, list[Finding]]:
    mod_name = "harness.core.layer3_verify.feature_map"
    try:
        module = importlib.import_module(mod_name)
    except ModuleNotFoundError as exc:
        if exc.name == mod_name or mod_name.startswith(f"{exc.name}."):
            return False, []
        raise

    raw_fm_path = config.layer3_verify.get("feature_map", "harness/project/feature_map.yaml")
    fm_rel = normalize_posix_path(str(raw_fm_path)) if isinstance(raw_fm_path, str) else "harness/project/feature_map.yaml"
    fm_full = repo_root / fm_rel
    if not fm_full.is_file():
        return False, []

    known_contracts, contract_err = _resolve_known_contracts(
        repo_root,
        config,
        force_stdlib_yaml=force_stdlib_yaml,
    )
    extra_findings: list[Finding] = [contract_err] if contract_err is not None else []
    exc_types = _collect_optional_exception_types(module, "FeatureMapError")

    for attr_name in ("validate_feature_map", "audit_feature_map", "check_feature_map"):
        fn = getattr(module, attr_name, None)
        if callable(fn):
            try:
                raw = _invoke_optional_hook(
                    fn,
                    repo_root,
                    config,
                    strict=strict,
                    target_path=fm_full,
                    known_contracts=known_contracts,
                    force_stdlib_yaml=force_stdlib_yaml,
                )
            except exc_types as exc:
                return True, [
                    *extra_findings,
                    Finding(
                        rule_id="L4.FEATURE_MAP.INVALID_SCHEMA",
                        layer="L4_PROSE",
                        scope="harness",
                        severity="error",
                        path=fm_rel,
                        line=None,
                        message=f"Failed to validate {fm_rel}: {exc}",
                        invariant="feature_map.yaml must be valid UTF-8 YAML conforming to the Layer 3 feature map schema.",
                        fix_hint=f"Fix YAML syntax or schema errors in {fm_rel}.",
                    ),
                ]
            return True, [
                *extra_findings,
                *_normalize_optional_findings(
                    raw,
                    default_rule_id="L4.FEATURE_MAP.STALE",
                    default_path=fm_rel,
                    default_fix=f"Update stale paths or references in {fm_rel}.",
                ),
            ]
    return False, []


def _merge_config_tree(
    path: Path,
    root: Path,
    visited: set[Path],
    loaded_files: list[Path],
    *,
    force_stdlib_yaml: bool,
) -> dict[str, Any]:
    resolved = path.resolve()
    if resolved in visited:
        raise ConfigError(f"Cyclic extends reference detected at {resolved}")
    visited.add(resolved)
    current = load_structured_file(resolved, force_stdlib_yaml=force_stdlib_yaml)
    loaded_files.append(resolved)
    extends_raw = current.get("extends") or []
    if not isinstance(extends_raw, list) or not all(isinstance(x, str) for x in extends_raw):
        raise ConfigError(f"Invalid extends list in {resolved}")
    merged_acc: dict[str, Any] = {}
    for rel_profile in extends_raw:
        profile_path = (root / rel_profile).resolve()
        if not profile_path.is_file():
            raise ConfigError(f"Extended profile not found: {rel_profile}")
        merged_acc = deep_merge_config(
            merged_acc,
            _merge_config_tree(
                profile_path,
                root,
                visited,
                loaded_files,
                force_stdlib_yaml=force_stdlib_yaml,
            ),
        )
    merged_acc = deep_merge_config(merged_acc, current)
    visited.remove(resolved)
    return merged_acc


def _dict_or_empty(mapping: Mapping[str, Any], key: str) -> dict[str, Any]:
    val = mapping.get(key)
    return val if isinstance(val, dict) else {}


def _str_tuple_or_empty(mapping: Mapping[str, Any], key: str) -> tuple[str, ...]:
    val = mapping.get(key)
    if isinstance(val, (list, tuple)):
        return tuple(str(item) for item in val)
    return ()


def _load_config_tolerant_of_exceptions(
    repo_root: Path,
    config_path: Path | None = None,
    *,
    force_stdlib_yaml: bool = False,
) -> HarnessConfig:
    """Load HarnessConfig, falling back past broken exceptions.yaml so audit reports L4.EXC.* findings."""
    try:
        return load_config(repo_root, config_path=config_path, force_stdlib_yaml=force_stdlib_yaml)
    except (ConfigError, UnicodeDecodeError, OSError) as primary_exc:
        root = Path(repo_root).resolve()
        main_path = resolve_config_path(root, config_path)
        loaded_files: list[Path] = []
        try:
            merged = _merge_config_tree(
                main_path,
                root,
                set(),
                loaded_files,
                force_stdlib_yaml=force_stdlib_yaml,
            )
        except (ConfigError, UnicodeDecodeError, OSError):
            raise primary_exc from None

        layer4_dict = _dict_or_empty(merged, "layer4_prose")
        exc_rel = layer4_dict.get("exceptions_file", "harness/project/exceptions.yaml")
        if not isinstance(exc_rel, str) or not (root / exc_rel).is_file():
            raise primary_exc

        schema_version = merged.get("schema_version")
        project_raw = _dict_or_empty(merged, "project")
        if (
            isinstance(schema_version, bool)
            or not isinstance(schema_version, int)
            or not isinstance(project_raw.get("name"), str)
        ):
            raise primary_exc

        anti_raw = _dict_or_empty(merged, "anti_tamper")
        tiers_raw = _dict_or_empty(merged, "risk_tiers")
        hooks_raw = _dict_or_empty(merged, "hooks")

        try:
            return HarnessConfig(
                schema_version=schema_version,
                project=ProjectConfig(
                    name=str(project_raw["name"]),
                    description="" if project_raw.get("description") is None else str(project_raw["description"]),
                    default_base_branch=(
                        "main"
                        if project_raw.get("default_base_branch") is None
                        else str(project_raw["default_base_branch"])
                    ),
                ),
                extends=_str_tuple_or_empty(merged, "extends"),
                layer1_arch=_dict_or_empty(merged, "layer1_arch"),
                layer2_static=_dict_or_empty(merged, "layer2_static"),
                layer3_verify=_dict_or_empty(merged, "layer3_verify"),
                layer4_prose=layer4_dict,
                anti_tamper=AntiTamperConfig(
                    immutable_paths=_str_tuple_or_empty(anti_raw, "immutable_paths"),
                    protected_baseline_paths=_str_tuple_or_empty(anti_raw, "protected_baseline_paths"),
                    confirm_bash_patterns=_str_tuple_or_empty(anti_raw, "confirm_bash_patterns"),
                    deny_bash_patterns=_str_tuple_or_empty(anti_raw, "deny_bash_patterns"),
                ),
                risk_tiers=RiskTiersConfig(
                    tier1_globs=_str_tuple_or_empty(tiers_raw, "tier1_globs"),
                    tier2_globs=_str_tuple_or_empty(tiers_raw, "tier2_globs"),
                    tier3_globs=_str_tuple_or_empty(tiers_raw, "tier3_globs"),
                ),
                hooks=HooksConfig(
                    targets=_str_tuple_or_empty(hooks_raw, "targets"),
                    ci_provider=str(hooks_raw.get("ci_provider", "github")),
                ),
                exceptions=(),
                source_path=normalize_posix_path(main_path, root),
                source_sha256=compute_config_hash(loaded_files, root),
                raw=merged,
            )
        except SchemaValidationError:
            raise primary_exc from None


def run_audit(
    repo_root: Path,
    config: HarnessConfig | None = None,
    *,
    config_path: Path | None = None,
    strict: bool = False,
    today: date | None = None,
    force_stdlib_yaml: bool = False,
) -> AuditReport:
    """Execute all Layer 4 gardening health checks and return an AuditReport."""
    started = time.perf_counter()
    root = Path(repo_root).resolve()
    resolved_config = (
        config
        if config is not None
        else _load_config_tolerant_of_exceptions(
            root,
            config_path=config_path,
            force_stdlib_yaml=force_stdlib_yaml,
        )
    )

    checks_run: list[str] = []
    checks_skipped: list[str] = []
    findings: list[Finding] = []

    checks_run.append("L4.AUDIT.MANIFEST")
    manifest_res = verify_version_manifest(root, resolved_config, strict=strict)
    findings.extend(manifest_res.findings)

    checks_run.append("L4.AUDIT.EXCEPTIONS")
    exc_res = validate_exceptions(
        root,
        resolved_config,
        today=today,
        strict=strict,
        force_stdlib_yaml=force_stdlib_yaml,
    )
    findings.extend(exc_res.findings)

    checks_run.append("L4.AUDIT.AGENTS_MD")
    agents_res = check_agents_md(root, resolved_config, strict=strict)
    findings.extend(agents_res.findings)

    checks_run.append("L4.AUDIT.INCIDENTS")
    inc_res = audit_incidents(root, resolved_config, strict=strict)
    findings.extend(inc_res.findings)

    sync_ran, sync_findings = _check_optional_sync_drift(
        root,
        resolved_config,
        strict=strict,
        force_stdlib_yaml=force_stdlib_yaml,
    )
    if sync_ran:
        checks_run.append("L4.AUDIT.SYNC_HOOKS")
        findings.extend(sync_findings)
    else:
        checks_skipped.append("L4.AUDIT.SYNC_HOOKS")

    fm_ran, fm_findings = _check_optional_feature_map(
        root,
        resolved_config,
        strict=strict,
        force_stdlib_yaml=force_stdlib_yaml,
    )
    if fm_ran:
        checks_run.append("L4.AUDIT.FEATURE_MAP")
        findings.extend(fm_findings)
    else:
        checks_skipped.append("L4.AUDIT.FEATURE_MAP")

    duration_ms = (time.perf_counter() - started) * 1000.0
    check_result = CheckResult.from_findings(
        findings=findings,
        checks_run=checks_run,
        checks_skipped=checks_skipped,
        risk_tier=3,
        mode="fast",
        scope="harness",
        duration_ms=duration_ms,
        strict=strict,
    )
    return AuditReport(
        result=check_result,
        manifest=manifest_res,
        exceptions=exc_res,
        agents=agents_res,
        incidents=inc_res,
    )


def render_audit_text(report: AuditReport, *, max_per_rule: int | None = 10) -> str:
    """Render AuditReport as compact 4-part findings plus governance summary."""
    blocks: list[str] = []
    shown_per_rule: dict[str, int] = {}
    suppressed_per_rule: dict[str, int] = {}

    for finding in report.result.findings:
        count = shown_per_rule.get(finding.rule_id, 0)
        if max_per_rule is not None and max_per_rule > 0 and count >= max_per_rule:
            suppressed_per_rule[finding.rule_id] = suppressed_per_rule.get(finding.rule_id, 0) + 1
            continue
        shown_per_rule[finding.rule_id] = count + 1
        blocks.append(finding.format_4part())

    for rule_id, extra in suppressed_per_rule.items():
        blocks.append(
            f"...and {extra} more finding(s) for [{rule_id}] "
            "(re-run with --format json for the complete list)."
        )

    res = report.result
    status = "PASS" if res.passed else "FAIL"
    meta_line = (
        f"Governance: manifest={report.manifest.status} ({report.manifest.tracked_count} tracked), "
        f"exceptions={len(report.exceptions.records)} valid (max {report.exceptions.max_ttl_days}d), "
        f"AGENTS.md={report.agents.line_count}/{report.agents.max_lines} lines, "
        f"incidents={len(report.incidents.records)} ({len(report.incidents.repeat_groups)} repeat)"
    )
    summary_line = (
        f"harness audit (strict={str(res.strict).lower()}): {status} - "
        f"{res.errors_count} error(s), {res.warnings_count} warning(s), {res.info_count} info "
        f"({len(res.checks_run)} check(s) run, {len(res.checks_skipped)} skipped in {res.duration_ms:.1f}ms)"
    )
    blocks.append(f"{meta_line}\n{summary_line}")
    return "\n\n".join(blocks)


def render_audit_json(report: AuditReport) -> str:
    """Render AuditReport as deterministic JSON."""
    return json.dumps(report.to_dict(), indent=2, ensure_ascii=False)


class AuditSubcommand:
    """CLI SubcommandPlugin for `harness audit`."""

    name: str = "audit"
    help: str = "Run Layer 4 governance, waiver, manifest, and hygiene audit."

    def configure_parser(self, parser: argparse.ArgumentParser) -> None:
        parser.add_argument(
            "--strict",
            action="store_true",
            help="Treat warnings (orphaned waivers, missing matrix, repeat incidents) as failures.",
        )
        parser.add_argument(
            "--format",
            choices=("text", "json"),
            default="text",
            dest="output_format",
            help="Output format (default: text).",
        )
        parser.add_argument(
            "--config",
            default=None,
            help="Explicit path to harness.yaml or harness.json.",
        )
        parser.add_argument(
            "--repo-root",
            default=None,
            dest="audit_repo_root",
            help="Repository root directory override.",
        )
        parser.add_argument(
            "--today",
            default=None,
            help="Override UTC date (YYYY-MM-DD) for deterministic waiver checks.",
        )
        parser.add_argument(
            "--max-per-rule",
            type=int,
            default=10,
            help="Maximum findings rendered per rule in text format (0 = unlimited, default: 10).",
        )

    def run(self, args: argparse.Namespace, repo_root: Path) -> int:
        effective_root = (
            Path(args.audit_repo_root).resolve() if args.audit_repo_root else repo_root.resolve()
        )
        config_path = Path(args.config) if args.config else None

        today_override: date | None = None
        if args.today:
            raw_today = str(args.today).strip()
            if not _ISO_DATE_RE.match(raw_today):
                print(f"audit error: --today must be ISO YYYY-MM-DD, got {raw_today!r}", file=sys.stderr)
                return 2
            try:
                today_override = date.fromisoformat(raw_today)
            except ValueError as exc:
                print(f"audit error: invalid --today date {raw_today!r}: {exc}", file=sys.stderr)
                return 2

        report = run_audit(
            effective_root,
            config_path=config_path,
            strict=bool(args.strict),
            today=today_override,
        )

        if args.output_format == "json":
            print(render_audit_json(report))
        else:
            max_per_rule = None if args.max_per_rule <= 0 else args.max_per_rule
            print(render_audit_text(report, max_per_rule=max_per_rule))
        return report.result.exit_code


CLI_COMMAND = AuditSubcommand()
