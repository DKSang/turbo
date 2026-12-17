"""Core typed schema, plugin protocols, and diagnostic renderers for harness."""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from datetime import date
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import posixpath
import re
from typing import Any, Literal, Mapping, Protocol, Sequence, runtime_checkable

from harness import __version__ as HARNESS_VERSION
from harness.core.scan_cache import CheckScanCache

Severity = Literal["error", "warn", "info"]
Layer = Literal["L1_ARCH", "L2_STATIC", "L3_VERIFY", "L4_PROSE"]
Scope = Literal["code", "docs", "harness"]
ScopeFilter = Literal["code", "docs", "harness", "all"]
FileScope = Literal["file_scoped", "repo_wide"]
CheckMode = Literal["fast", "full"]
RiskTier = Literal[1, 2, 3]
Decision = Literal["allow", "deny", "ask"]
Environment = Literal["offline", "lab", "staging", "customer"]
EvidenceStatus = Literal["pass", "fail", "inconclusive"]

VALID_SEVERITIES: frozenset[str] = frozenset({"error", "warn", "info"})
VALID_LAYERS: frozenset[str] = frozenset({"L1_ARCH", "L2_STATIC", "L3_VERIFY", "L4_PROSE"})
VALID_SCOPES: frozenset[str] = frozenset({"code", "docs", "harness"})
VALID_SCOPE_FILTERS: frozenset[str] = frozenset({"code", "docs", "harness", "all"})
VALID_FILE_SCOPES: frozenset[str] = frozenset({"file_scoped", "repo_wide"})
VALID_MODES: frozenset[str] = frozenset({"fast", "full"})
VALID_RISK_TIERS: frozenset[int] = frozenset({1, 2, 3})
VALID_DECISIONS: frozenset[str] = frozenset({"allow", "deny", "ask"})
VALID_ENVIRONMENTS: frozenset[str] = frozenset({"offline", "lab", "staging", "customer"})
VALID_EVIDENCE_STATUSES: frozenset[str] = frozenset({"pass", "fail", "inconclusive"})

DEFAULT_POLICY_NOTE = (
    "Do NOT add # noqa / @ts-ignore / eslint-disable. "
    "If an external constraint blocks this fix, stop and request human exception approval."
)

DEFAULT_IGNORED_DIRS: frozenset[str] = frozenset(
    {
        ".git",
        "__pycache__",
        ".venv",
        "venv",
        "node_modules",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
    }
)

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_SARIF_SCHEMA = (
    "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json"
)
_SARIF_LEVEL_MAP: dict[str, str] = {
    "error": "error",
    "warn": "warning",
    "info": "note",
}


class SchemaValidationError(ValueError):
    """Raised when external data fails core schema validation at a boundary."""


def _strip_win_extended_prefix(raw: str) -> str:
    """Strip Windows extended-length path prefixes (\\\\?\\ / //?/, including UNC)."""
    if raw.startswith("\\\\?\\") or raw.startswith("//?/"):
        rest = raw[4:]
        if len(rest) >= 4 and rest[:3].upper() == "UNC" and rest[3] in ("\\", "/"):
            return "//" + rest[4:]
        return rest
    return raw


def _strip_extended_path(path: Path) -> Path:
    raw = str(path)
    stripped = _strip_win_extended_prefix(raw)
    return Path(stripped) if stripped != raw else path


def _relativize_under_root(candidate: Path, repo_root: Path) -> str | None:
    candidate = _strip_extended_path(candidate)
    repo_root = _strip_extended_path(repo_root)
    if ".." not in candidate.parts:
        try:
            return candidate.relative_to(repo_root).as_posix()
        except ValueError:
            pass
    resolved_root = _strip_extended_path(repo_root.resolve())
    resolved_cand = _strip_extended_path(candidate.resolve())
    try:
        return resolved_cand.relative_to(resolved_root).as_posix()
    except ValueError:
        if os.name == "nt":
            root_parts = resolved_root.parts
            cand_parts = resolved_cand.parts
            if len(cand_parts) >= len(root_parts) and tuple(
                part.lower() for part in cand_parts[: len(root_parts)]
            ) == tuple(part.lower() for part in root_parts):
                rel_parts = cand_parts[len(root_parts) :]
                return "/".join(rel_parts) if rel_parts else "."
        return None


def normalize_posix_path(path: str | Path, repo_root: Path | None = None) -> str:
    """Convert a filesystem or string path to a repo-relative POSIX path."""
    raw: str | None = None
    if isinstance(path, Path):
        clean_path = _strip_extended_path(path)
        if repo_root is not None:
            if clean_path.is_absolute():
                raw = _relativize_under_root(clean_path, repo_root)
            elif ".." in clean_path.parts:
                raw = _relativize_under_root(repo_root / clean_path, repo_root)
        if raw is None:
            raw = clean_path.as_posix()
    else:
        if not path:
            return ""
        cleaned = _strip_win_extended_prefix(path)
        if repo_root is not None:
            candidate = Path(cleaned)
            if candidate.is_absolute():
                raw = _relativize_under_root(candidate, repo_root)
            elif ".." in candidate.parts:
                raw = _relativize_under_root(repo_root / candidate, repo_root)
        if raw is None:
            raw = cleaned.replace("\\", "/")

    if not raw:
        return ""
    norm = posixpath.normpath(raw)
    if norm == ".":
        return "" if raw == "./" else "."
    while norm.startswith("./"):
        norm = norm[2:]
    return norm.rstrip("/") if norm != "/" else norm


@lru_cache(maxsize=512)
def glob_to_regex(pattern: str, *, case_sensitive: bool = True) -> re.Pattern[str]:
    """Translate a POSIX glob pattern with ** semantics into a compiled regex."""
    norm = pattern.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    norm = re.sub(r"/+", "/", norm)
    if norm != "/":
        norm = norm.rstrip("/")

    out: list[str] = [r"\A"]
    i = 0
    n = len(norm)
    while i < n:
        if i > 0 and norm[i:] == "/**":
            out.append(r"(?:/.*)?")
            i += 3
        elif norm[i : i + 3] == "**/":
            out.append(r"(?:.+/)?")
            i += 3
        elif norm[i : i + 2] == "**":
            out.append(r".*")
            i += 2
        elif norm[i] == "*":
            out.append(r"[^/]*")
            i += 1
        elif norm[i] == "?":
            out.append(r"[^/]")
            i += 1
        elif norm[i] == "[":
            j = i + 1
            if j < n and norm[j] == "!":
                j += 1
            if j < n and norm[j] == "]":
                j += 1
            end = norm.find("]", j)
            if end == -1:
                out.append(re.escape("["))
                i += 1
            else:
                body = norm[i + 1 : end]
                negated = body.startswith("!")
                chars = body[1:] if negated else body
                escaped = (
                    chars.replace("\\", r"\\")
                    .replace("[", r"\[")
                    .replace("]", r"\]")
                )
                if not negated and escaped.startswith("^"):
                    escaped = "\\" + escaped
                class_expr = f"[^/{escaped}]" if negated else f"(?!/)[{escaped}]"
                try:
                    re.compile(class_expr)
                except re.error:
                    out.append(re.escape("["))
                    i += 1
                else:
                    out.append(class_expr)
                    i = end + 1
        else:
            out.append(re.escape(norm[i]))
            i += 1
    out.append(r"\Z")
    flags = 0 if case_sensitive else re.IGNORECASE
    return re.compile("".join(out), flags)


def match_glob(
    path: str,
    pattern: str,
    *,
    case_sensitive: bool | None = None,
) -> bool:
    """Match a repo-relative POSIX path against a glob pattern."""
    effective_case = (os.name != "nt") if case_sensitive is None else case_sensitive
    return (
        glob_to_regex(pattern, case_sensitive=effective_case).match(normalize_posix_path(path))
        is not None
    )


def _ensure_str_tuple(values: Sequence[str] | str) -> tuple[str, ...]:
    if isinstance(values, (str, bytes)) or not isinstance(values, (list, tuple)):
        raise SchemaValidationError(
            f"Expected list or tuple of strings, got {type(values).__name__}: {values!r}"
        )
    out: list[str] = []
    for item in values:
        if not isinstance(item, str):
            raise SchemaValidationError(f"Expected string item, got {type(item).__name__}")
        out.append(item)
    return tuple(out)


@dataclass(frozen=True)
class Finding:
    """Single guardrail violation emitted by any layer check."""

    rule_id: str
    layer: Layer
    scope: Scope
    severity: Severity
    path: str
    line: int | None
    message: str
    fix_hint: str
    invariant: str = ""
    policy_note: str = DEFAULT_POLICY_NOTE
    waived_by: str | None = None

    def __post_init__(self) -> None:
        if not self.rule_id or not isinstance(self.rule_id, str):
            raise SchemaValidationError("Finding.rule_id must be a non-empty string")
        if self.layer not in VALID_LAYERS:
            raise SchemaValidationError(f"Invalid Finding.layer: {self.layer!r}")
        if self.scope not in VALID_SCOPES:
            raise SchemaValidationError(f"Invalid Finding.scope: {self.scope!r}")
        if self.severity not in VALID_SEVERITIES:
            raise SchemaValidationError(f"Invalid Finding.severity: {self.severity!r}")
        if self.line is not None and (
            isinstance(self.line, bool) or not isinstance(self.line, int) or self.line < 1
        ):
            raise SchemaValidationError(f"Finding.line must be None or >= 1, got {self.line!r}")
        if not self.message:
            raise SchemaValidationError("Finding.message must be non-empty")
        if not self.fix_hint:
            raise SchemaValidationError("Finding.fix_hint must be non-empty")
        object.__setattr__(self, "path", normalize_posix_path(self.path))

    @property
    def resolved_invariant(self) -> str:
        if self.invariant:
            return self.invariant
        return f"Rule {self.rule_id} ({self.layer}) must pass without unapproved waivers."

    @property
    def location(self) -> str:
        return f"{self.path}:{self.line}" if self.line is not None else self.path

    def format_4part(self) -> str:
        """Render the 4-part agent-remediating diagnostic block."""
        waiver_tag = f" [WAIVED: {self.waived_by}]" if self.waived_by else ""
        header = f"[{self.rule_id}] {self.location} - {self.message}{waiver_tag}"
        raw_steps = [line.strip() for line in self.fix_hint.splitlines() if line.strip()]
        fix_lines: list[str] = []
        for idx, step in enumerate(raw_steps, start=1):
            if re.match(r"^\d+\.\s+", step):
                fix_lines.append(f"  {step}")
            else:
                fix_lines.append(f"  {idx}. {step}")
        return "\n".join(
            [
                header,
                f"Invariant: {self.resolved_invariant}",
                "Fix:",
                *fix_lines,
                f"Policy: {self.policy_note}",
            ]
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "rule_id": self.rule_id,
            "layer": self.layer,
            "scope": self.scope,
            "severity": self.severity,
            "path": self.path,
            "line": self.line,
            "message": self.message,
            "invariant": self.resolved_invariant,
            "fix_hint": self.fix_hint,
            "policy_note": self.policy_note,
            "waived_by": self.waived_by,
        }


@dataclass(frozen=True)
class PolicyDecision:
    """Decision returned by PreToolUse / PostToolUse hook evaluation."""

    decision: Decision
    rule_id: str | None
    reason: str

    def __post_init__(self) -> None:
        if self.decision not in VALID_DECISIONS:
            raise SchemaValidationError(f"Invalid PolicyDecision.decision: {self.decision!r}")
        if not isinstance(self.reason, str):
            raise SchemaValidationError("PolicyDecision.reason must be a string")

    def to_dict(self) -> dict[str, Any]:
        return {
            "decision": self.decision,
            "rule_id": self.rule_id,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class ExceptionRecord:
    """Time-bounded, human-owned waiver stored in harness/project/exceptions.yaml."""

    id: str
    rule_id: str
    path_glob: str
    owner: str
    reason: str
    ticket: str
    expires_on: str

    def __post_init__(self) -> None:
        for attr in ("id", "rule_id", "path_glob", "owner", "reason", "ticket"):
            val = getattr(self, attr)
            if not isinstance(val, str) or not val.strip():
                raise SchemaValidationError(f"ExceptionRecord.{attr} must be a non-empty string")
        if self.owner.strip().lower() in {"ai", "agent", "ai-agent", "bot"}:
            raise SchemaValidationError(
                f"ExceptionRecord.owner must be a human handle, got {self.owner!r}"
            )
        if not isinstance(self.expires_on, str) or not _ISO_DATE_RE.match(self.expires_on):
            raise SchemaValidationError(
                f"ExceptionRecord.expires_on must be ISO YYYY-MM-DD, got {self.expires_on!r}"
            )
        try:
            date.fromisoformat(self.expires_on)
        except ValueError as exc:
            raise SchemaValidationError(
                f"ExceptionRecord.expires_on is not a valid calendar date: {self.expires_on!r}"
            ) from exc

    def is_expired(self, today: date | None = None) -> bool:
        ref = today or date.today()
        return date.fromisoformat(self.expires_on) < ref

    def matches(self, rule_id: str, rel_path: str) -> bool:
        rule_ok = self.rule_id == "*" or self.rule_id == rule_id
        return rule_ok and match_glob(rel_path, self.path_glob)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "rule_id": self.rule_id,
            "path_glob": self.path_glob,
            "owner": self.owner,
            "reason": self.reason,
            "ticket": self.ticket,
            "expires_on": self.expires_on,
        }


@dataclass(frozen=True)
class EvidencePacket:
    """Canonical SHA-256-fingerprinted Layer 3 verification record."""

    contract_id: str
    run_id: str
    timestamp_utc: str
    git_head: str
    git_dirty: bool
    risk_tier: RiskTier
    environment: Environment
    status: EvidenceStatus
    metrics: dict[str, Any] = field(default_factory=dict)
    benchmark_checklist: dict[str, Any] = field(default_factory=dict)
    artifacts: tuple[dict[str, str], ...] = ()
    packet_sha256: str = ""

    def __post_init__(self) -> None:
        if not self.contract_id or not self.run_id:
            raise SchemaValidationError("EvidencePacket.contract_id and run_id must be non-empty")
        if (
            isinstance(self.risk_tier, bool)
            or not isinstance(self.risk_tier, int)
            or self.risk_tier not in VALID_RISK_TIERS
        ):
            raise SchemaValidationError(f"Invalid EvidencePacket.risk_tier: {self.risk_tier!r}")
        if self.environment not in VALID_ENVIRONMENTS:
            raise SchemaValidationError(f"Invalid EvidencePacket.environment: {self.environment!r}")
        if self.status not in VALID_EVIDENCE_STATUSES:
            raise SchemaValidationError(f"Invalid EvidencePacket.status: {self.status!r}")
        if isinstance(self.artifacts, list):
            object.__setattr__(self, "artifacts", tuple(self.artifacts))

    def _hashable_payload(self) -> dict[str, Any]:
        return {
            "contract_id": self.contract_id,
            "run_id": self.run_id,
            "timestamp_utc": self.timestamp_utc,
            "git_head": self.git_head,
            "git_dirty": self.git_dirty,
            "risk_tier": self.risk_tier,
            "environment": self.environment,
            "status": self.status,
            "metrics": self.metrics,
            "benchmark_checklist": self.benchmark_checklist,
            "artifacts": list(self.artifacts),
        }

    def compute_sha256(self) -> str:
        canonical = json.dumps(
            self._hashable_payload(),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        return hashlib.sha256(canonical).hexdigest()

    def with_computed_hash(self) -> EvidencePacket:
        return EvidencePacket(
            contract_id=self.contract_id,
            run_id=self.run_id,
            timestamp_utc=self.timestamp_utc,
            git_head=self.git_head,
            git_dirty=self.git_dirty,
            risk_tier=self.risk_tier,
            environment=self.environment,
            status=self.status,
            metrics=self.metrics,
            benchmark_checklist=self.benchmark_checklist,
            artifacts=self.artifacts,
            packet_sha256=self.compute_sha256(),
        )

    def to_dict(self) -> dict[str, Any]:
        payload = self._hashable_payload()
        payload["packet_sha256"] = self.packet_sha256 or self.compute_sha256()
        return payload


@dataclass(frozen=True)
class ProjectConfig:
    """Project metadata block in harness.yaml."""

    name: str
    description: str = ""
    default_base_branch: str = "main"

    def __post_init__(self) -> None:
        if not isinstance(self.name, str) or not self.name.strip():
            raise SchemaValidationError("project.name must be a non-empty string")

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "default_base_branch": self.default_base_branch,
        }


@dataclass(frozen=True)
class AntiTamperConfig:
    """Immutable path, baseline protection, and bash policy rules."""

    immutable_paths: tuple[str, ...] = ()
    protected_baseline_paths: tuple[str, ...] = ()
    confirm_bash_patterns: tuple[str, ...] = ()
    deny_bash_patterns: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        object.__setattr__(self, "immutable_paths", _ensure_str_tuple(self.immutable_paths))
        object.__setattr__(
            self,
            "protected_baseline_paths",
            _ensure_str_tuple(self.protected_baseline_paths),
        )
        object.__setattr__(
            self,
            "confirm_bash_patterns",
            _ensure_str_tuple(self.confirm_bash_patterns),
        )
        object.__setattr__(self, "deny_bash_patterns", _ensure_str_tuple(self.deny_bash_patterns))

    def to_dict(self) -> dict[str, Any]:
        return {
            "immutable_paths": list(self.immutable_paths),
            "protected_baseline_paths": list(self.protected_baseline_paths),
            "confirm_bash_patterns": list(self.confirm_bash_patterns),
            "deny_bash_patterns": list(self.deny_bash_patterns),
        }


@dataclass(frozen=True)
class RiskTiersConfig:
    """Glob mappings used to classify changed paths into Risk Tiers 1, 2, or 3."""

    tier1_globs: tuple[str, ...] = ()
    tier2_globs: tuple[str, ...] = ()
    tier3_globs: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        object.__setattr__(self, "tier1_globs", _ensure_str_tuple(self.tier1_globs))
        object.__setattr__(self, "tier2_globs", _ensure_str_tuple(self.tier2_globs))
        object.__setattr__(self, "tier3_globs", _ensure_str_tuple(self.tier3_globs))

    def to_dict(self) -> dict[str, Any]:
        return {
            "tier1_globs": list(self.tier1_globs),
            "tier2_globs": list(self.tier2_globs),
            "tier3_globs": list(self.tier3_globs),
        }


@dataclass(frozen=True)
class HooksConfig:
    """Hook synchronization target configuration."""

    targets: tuple[str, ...] = ()
    ci_provider: str = "github"

    def __post_init__(self) -> None:
        object.__setattr__(self, "targets", _ensure_str_tuple(self.targets))
        if not isinstance(self.ci_provider, str) or not self.ci_provider.strip():
            raise SchemaValidationError("hooks.ci_provider must be a non-empty string")

    def to_dict(self) -> dict[str, Any]:
        return {
            "targets": list(self.targets),
            "ci_provider": self.ci_provider,
        }


@dataclass(frozen=True)
class HarnessConfig:
    """Resolved, merged, validated repository harness configuration."""

    schema_version: int
    project: ProjectConfig
    extends: tuple[str, ...] = ()
    layer1_arch: dict[str, Any] = field(default_factory=dict)
    layer2_static: dict[str, Any] = field(default_factory=dict)
    layer3_verify: dict[str, Any] = field(default_factory=dict)
    layer4_prose: dict[str, Any] = field(default_factory=dict)
    anti_tamper: AntiTamperConfig = field(default_factory=AntiTamperConfig)
    risk_tiers: RiskTiersConfig = field(default_factory=RiskTiersConfig)
    hooks: HooksConfig = field(default_factory=HooksConfig)
    exceptions: tuple[ExceptionRecord, ...] = ()
    source_path: str = ""
    source_sha256: str = ""
    raw: dict[str, Any] = field(default_factory=dict)
    watched_files: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        if (
            isinstance(self.schema_version, bool)
            or not isinstance(self.schema_version, int)
            or self.schema_version < 1
        ):
            raise SchemaValidationError(
                f"schema_version must be an integer >= 1, got {self.schema_version!r}"
            )
        object.__setattr__(self, "extends", _ensure_str_tuple(self.extends))
        if isinstance(self.exceptions, list):
            object.__setattr__(self, "exceptions", tuple(self.exceptions))

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "project": self.project.to_dict(),
            "extends": list(self.extends),
            "layer1_arch": self.layer1_arch,
            "layer2_static": self.layer2_static,
            "layer3_verify": self.layer3_verify,
            "layer4_prose": self.layer4_prose,
            "anti_tamper": self.anti_tamper.to_dict(),
            "risk_tiers": self.risk_tiers.to_dict(),
            "hooks": self.hooks.to_dict(),
            "exceptions": [exc.to_dict() for exc in self.exceptions],
            "source_path": self.source_path,
            "source_sha256": self.source_sha256,
        }


def full_rule_config_payload(
    config: HarnessConfig,
    *,
    risk_tier: RiskTier | None = None,
) -> dict[str, Any]:
    """Return the full rule-governing config payload (excluding waivers and metadata)."""
    payload: dict[str, Any] = {
        "layer1_arch": config.layer1_arch,
        "layer2_static": config.layer2_static,
        "layer3_verify": config.layer3_verify,
        "layer4_prose": config.layer4_prose,
        "anti_tamper": config.anti_tamper.to_dict(),
        "risk_tiers": config.risk_tiers.to_dict(),
        "hooks": config.hooks.to_dict(),
    }
    if risk_tier is not None:
        payload["risk_tier"] = risk_tier
    return payload


def configured_code_roots(config: HarnessConfig) -> tuple[str, ...] | None:
    """Return sorted normalized Python/TypeScript root directories configured in layer2_static."""
    roots: set[str] = set()
    for section in ("python", "typescript"):
        cfg = config.layer2_static.get(section)
        if isinstance(cfg, Mapping):
            paths = cfg.get("paths")
            if isinstance(paths, list):
                for item in paths:
                    norm = normalize_posix_path(str(item))
                    if norm:
                        roots.add(norm)
    return tuple(sorted(roots)) if roots else None


def secrets_globs_config_key(config: HarnessConfig) -> dict[str, Any]:
    """Return the effective deny/allow secret glob lists governing scan exclusions."""
    sec = config.layer2_static.get("secrets_hygiene")
    raw_deny = sec.get("deny_read_write_globs") if isinstance(sec, Mapping) else None
    raw_allow = sec.get("allow_example_globs") if isinstance(sec, Mapping) else None
    return {
        "deny": list(raw_deny) if isinstance(raw_deny, list) and raw_deny else None,
        "allow": list(raw_allow) if isinstance(raw_allow, list) else None,
    }


@dataclass(frozen=True)
class CheckContext:
    """Read-only execution context passed to every CheckPlugin.run(ctx)."""

    repo_root: Path
    config: HarnessConfig
    mode: CheckMode = "fast"
    scope: ScopeFilter = "all"
    risk_tier: RiskTier = 2
    changed_only: bool = False
    strict: bool = False
    changed_files: tuple[str, ...] = ()
    target_files: tuple[str, ...] = ()
    scope_files: tuple[str, ...] | None = None
    diff_files: tuple[str, ...] | None = None
    diff_modified_existing: tuple[str, ...] | None = None
    diff_deleted: tuple[str, ...] | None = None
    _scan_cache: CheckScanCache = field(
        default_factory=lambda: CheckScanCache(
            glob_compiler=glob_to_regex,
            path_normalizer=normalize_posix_path,
            ignored_dirs=DEFAULT_IGNORED_DIRS,
        ),
        init=False,
        repr=False,
        compare=False,
    )

    def __post_init__(self) -> None:
        if self.mode not in VALID_MODES:
            raise SchemaValidationError(f"Invalid CheckContext.mode: {self.mode!r}")
        if self.scope not in VALID_SCOPE_FILTERS:
            raise SchemaValidationError(f"Invalid CheckContext.scope: {self.scope!r}")
        if (
            isinstance(self.risk_tier, bool)
            or not isinstance(self.risk_tier, int)
            or self.risk_tier not in VALID_RISK_TIERS
        ):
            raise SchemaValidationError(f"Invalid CheckContext.risk_tier: {self.risk_tier!r}")
        resolved_root = Path(self.repo_root).resolve()
        object.__setattr__(self, "repo_root", resolved_root)
        object.__setattr__(
            self,
            "changed_files",
            tuple(normalize_posix_path(p, resolved_root) for p in self.changed_files),
        )
        object.__setattr__(
            self,
            "target_files",
            tuple(normalize_posix_path(p, resolved_root) for p in self.target_files),
        )
        if self.scope_files is not None:
            object.__setattr__(
                self,
                "scope_files",
                tuple(normalize_posix_path(p, resolved_root) for p in self.scope_files),
            )
        if self.diff_files is not None:
            object.__setattr__(
                self,
                "diff_files",
                tuple(normalize_posix_path(p, resolved_root) for p in self.diff_files),
            )
        if self.diff_modified_existing is not None:
            object.__setattr__(
                self,
                "diff_modified_existing",
                tuple(normalize_posix_path(p, resolved_root) for p in self.diff_modified_existing),
            )
        if self.diff_deleted is not None:
            object.__setattr__(
                self,
                "diff_deleted",
                tuple(normalize_posix_path(p, resolved_root) for p in self.diff_deleted),
            )

    def rel_path(self, path: str | Path) -> str:
        return normalize_posix_path(path, self.repo_root)

    def match_exception(
        self,
        rule_id: str,
        rel_path: str,
        *,
        today: date | None = None,
    ) -> ExceptionRecord | None:
        norm = normalize_posix_path(rel_path, self.repo_root)
        for exc in self.config.exceptions:
            if not exc.is_expired(today=today) and exc.matches(rule_id, norm):
                return exc
        return None

    def iter_files(
        self,
        *,
        include_globs: Sequence[str] | None = None,
        exclude_globs: Sequence[str] | None = None,
        ignored_dirs: frozenset[str] = DEFAULT_IGNORED_DIRS,
    ) -> list[Path]:
        """Return matching files, honoring --changed-only / scope_files and pruning ignored dirs."""
        matches: list[Path] = []
        if self.changed_only or self.scope_files is not None:
            raw_candidates = self.target_files if self.changed_only else (self.scope_files or ())
            candidates = sorted(set(raw_candidates))
            for rel in candidates:
                if not rel:
                    continue
                if any(part in ignored_dirs for part in rel.split("/")[:-1]):
                    continue
                full = self.repo_root / rel
                if not full.is_file():
                    continue
                if _passes_globs(rel, include_globs, exclude_globs):
                    matches.append(full)
            return matches

        for dirpath, dirnames, filenames in os.walk(self.repo_root):
            dirnames[:] = sorted(d for d in dirnames if d not in ignored_dirs)
            base = Path(dirpath)
            for fname in sorted(filenames):
                full = base / fname
                rel = normalize_posix_path(full, self.repo_root)
                if _passes_globs(rel, include_globs, exclude_globs):
                    matches.append(full)
        return matches

    def begin_check_pass(self, plugin_id: str) -> None:
        """Register a plugin pass on this context and reset cached state if rerun."""
        self._scan_cache.begin_plugin(plugin_id)

    def has_git_dir(self) -> bool:
        """Return whether repo_root contains a .git entry (cached per context pass)."""
        return self._scan_cache.has_git_dir(self.repo_root)

    def is_forbidden_secret_path(self, rel_path: str) -> bool:
        """Return True if rel_path matches deny_read_write_globs and not allow_example_globs."""
        return self._scan_cache.is_forbidden_secret_path(self.config.layer2_static, rel_path)

    def is_excluded_secret_path(self, rel_path: str) -> bool:
        """Return True if rel_path is under .claude/ or matches forbidden secret globs."""
        return self._scan_cache.is_excluded_secret_path(self.config.layer2_static, rel_path)

    def git_repo_paths(self) -> list[str] | None:
        """Return tracked plus untracked non-ignored repo paths (cached per context pass)."""
        return self._scan_cache.git_repo_paths(self.repo_root, self.config.layer2_static)

    def cached_untracked_set(self, *, targets: Sequence[str] | None = None) -> set[str]:
        """Return untracked non-ignored repo paths (filtered to targets when provided)."""
        return self._scan_cache.untracked_set(
            self.repo_root,
            self.config.layer2_static,
            targets=targets,
        )

    def cached_diff_added_lines(
        self,
        *,
        targets: Sequence[str] | None = None,
    ) -> dict[str, list[tuple[int, str]]]:
        """Return added diff lines per file, excluding forbidden paths before invoking git."""
        return self._scan_cache.diff_added_lines(
            self.repo_root,
            self.config.layer2_static,
            targets=targets,
        )

    def cached_diff_removed_lines(
        self,
        *,
        targets: Sequence[str] | None = None,
    ) -> dict[str, list[tuple[int, str]]]:
        """Return removed diff lines per file, excluding forbidden paths before invoking git."""
        return self._scan_cache.diff_removed_lines(
            self.repo_root,
            self.config.layer2_static,
            targets=targets,
        )

    def cached_walk_roots(self, roots: tuple[str, ...]) -> list[tuple[str, Path]]:
        """Return root-level files plus cached walks of configured roots."""
        return self._scan_cache.walk_roots(self.repo_root, roots)

    def cached_code_files(
        self,
        roots: tuple[str, ...] | None,
        exts: frozenset[str],
    ) -> list[tuple[str, Path]]:
        """Return sorted (rel_path, full_path) pairs excluding forbidden secret paths."""
        return self._scan_cache.code_files(
            self.repo_root,
            self.config.layer2_static,
            changed_only=self.changed_only,
            target_files=self.target_files,
            scope_files=self.scope_files,
            iter_full_files=lambda: [
                (self.rel_path(full), full)
                for full in self.iter_files(ignored_dirs=DEFAULT_IGNORED_DIRS)
            ],
            roots=roots,
            exts=exts,
        )

    def read_cached_text(
        self,
        rel_path: str,
        full_path: Path,
        *,
        max_bytes: int | None = None,
    ) -> str | None:
        """Read and cache UTF-8 file text once per CheckContext, refusing forbidden paths."""
        return self._scan_cache.read_text(
            self.config.layer2_static,
            rel_path,
            full_path,
            max_bytes=max_bytes,
        )

    def extract_python_comments(
        self,
        rel_path: str,
        text: str,
        *,
        need_code: bool = False,
    ) -> tuple[list[tuple[int, str, bool]], dict[int, str]]:
        """Return cached Python (line_no, comment, is_standalone) and optional code-only lines."""
        return self._scan_cache.extract_python_comments(rel_path, text, need_code=need_code)

    def extract_jsts_comments_and_code(
        self,
        rel_path: str,
        text: str,
    ) -> tuple[list[tuple[int, str, bool]], dict[int, str]]:
        """Return cached JS/TS (line_no, comment, is_standalone) and stripped code lines."""
        return self._scan_cache.extract_jsts_comments_and_code(rel_path, text)


def _passes_globs(
    rel_path: str,
    include_globs: Sequence[str] | None,
    exclude_globs: Sequence[str] | None,
) -> bool:
    if include_globs and not any(match_glob(rel_path, pat) for pat in include_globs):
        return False
    if exclude_globs and any(match_glob(rel_path, pat) for pat in exclude_globs):
        return False
    return True


@dataclass(frozen=True)
class CheckResult:
    """Aggregated outcome of running discovered check plugins."""

    findings: tuple[Finding, ...]
    checks_run: tuple[str, ...]
    checks_skipped: tuple[str, ...]
    risk_tier: RiskTier
    mode: CheckMode
    scope: ScopeFilter
    duration_ms: float
    strict: bool = False
    errors_count: int = 0
    warnings_count: int = 0
    info_count: int = 0
    waived_count: int = 0
    exit_code: int = 0

    @classmethod
    def from_findings(
        cls,
        findings: Sequence[Finding],
        checks_run: Sequence[str],
        checks_skipped: Sequence[str],
        risk_tier: RiskTier,
        mode: CheckMode,
        scope: ScopeFilter,
        duration_ms: float,
        *,
        strict: bool = False,
    ) -> CheckResult:
        items = tuple(findings)
        waived = sum(1 for f in items if f.waived_by is not None)
        active = [f for f in items if f.waived_by is None]
        errors = sum(1 for f in active if f.severity == "error")
        warnings = sum(1 for f in active if f.severity == "warn")
        infos = sum(1 for f in active if f.severity == "info")
        failed = errors > 0 or (strict and warnings > 0)
        return cls(
            findings=items,
            checks_run=tuple(checks_run),
            checks_skipped=tuple(checks_skipped),
            risk_tier=risk_tier,
            mode=mode,
            scope=scope,
            duration_ms=round(duration_ms, 2),
            strict=strict,
            errors_count=errors,
            warnings_count=warnings,
            info_count=infos,
            waived_count=waived,
            exit_code=1 if failed else 0,
        )

    @property
    def passed(self) -> bool:
        return self.exit_code == 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": 1,
            "status": "pass" if self.passed else "fail",
            "exit_code": self.exit_code,
            "mode": self.mode,
            "scope": self.scope,
            "risk_tier": self.risk_tier,
            "strict": self.strict,
            "duration_ms": self.duration_ms,
            "summary": {
                "errors": self.errors_count,
                "warnings": self.warnings_count,
                "info": self.info_count,
                "waived": self.waived_count,
                "checks_run": len(self.checks_run),
                "checks_skipped": len(self.checks_skipped),
            },
            "checks_run": list(self.checks_run),
            "checks_skipped": list(self.checks_skipped),
            "findings": [f.to_dict() for f in self.findings],
        }


@runtime_checkable
class CheckPlugin(Protocol):
    """Protocol implemented by every Layer 1/2 check module plugin.

    Modules discovered under `harness/core/layer1_arch/`,
    `harness/core/layer2_static/builtins/`, `harness/core/layer2_static/adapters/`,
    or `harness/project/rules/` expose either:
      - `CHECKS: Sequence[CheckPlugin]`
      - `register_checks(config: HarnessConfig) -> Sequence[CheckPlugin]`

    Plugins may also define optional seam hooks honored by the runner:
      - `file_scope: FileScope` (default `"repo_wide"`)
      - `effective_config_key(config: HarnessConfig, risk_tier: RiskTier) -> Any`
      - `project_cached_findings(config, risk_tier, lookup) -> list[Finding] | None`
      - `is_diff_relevant(ctx: CheckContext) -> bool` (default `True`)
    """

    id: str
    layer: Layer
    scope: Scope
    fast: bool

    def run(self, ctx: CheckContext) -> list[Finding]: ...


@runtime_checkable
class SubcommandPlugin(Protocol):
    """Protocol implemented by dynamically discovered CLI subcommand handlers.

    Modules mapped in `harness/cli.py` expose `CLI_COMMAND: SubcommandPlugin`
    or `CLI_COMMANDS: Sequence[SubcommandPlugin]`.
    """

    name: str
    help: str

    def configure_parser(self, parser: argparse.ArgumentParser) -> None: ...

    def run(self, args: argparse.Namespace, repo_root: Path) -> int: ...


def render_text(result: CheckResult, *, max_per_rule: int | None = 5) -> str:
    """Render findings as compact 4-part agent-remediating text blocks."""
    blocks: list[str] = []
    shown_per_rule: dict[str, int] = {}
    suppressed_per_rule: dict[str, int] = {}

    active_findings = [f for f in result.findings if f.waived_by is None]
    for finding in active_findings:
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

    status = "PASS" if result.passed else "FAIL"
    summary = (
        f"harness check ({result.mode}, scope={result.scope}, tier={result.risk_tier}): {status} - "
        f"{result.errors_count} error(s), {result.warnings_count} warning(s), "
        f"{result.info_count} info, {result.waived_count} waived "
        f"({len(result.checks_run)} check(s) run, {len(result.checks_skipped)} skipped "
        f"in {result.duration_ms:.1f}ms)"
    )
    blocks.append(summary)
    return "\n\n".join(blocks)


def render_json(result: CheckResult) -> str:
    """Render CheckResult as deterministic JSON."""
    return json.dumps(result.to_dict(), indent=2, ensure_ascii=False)


def render_sarif(result: CheckResult) -> str:
    """Render CheckResult as SARIF 2.1.0 JSON."""
    rules_by_id: dict[str, dict[str, Any]] = {}
    sarif_results: list[dict[str, Any]] = []

    for finding in result.findings:
        if finding.rule_id not in rules_by_id:
            rules_by_id[finding.rule_id] = {
                "id": finding.rule_id,
                "shortDescription": {"text": finding.resolved_invariant},
                "help": {"text": finding.fix_hint},
                "properties": {"layer": finding.layer, "scope": finding.scope},
            }

        physical_location: dict[str, Any] = {
            "artifactLocation": {"uri": finding.path},
        }
        if finding.line is not None:
            physical_location["region"] = {"startLine": finding.line}

        entry: dict[str, Any] = {
            "ruleId": finding.rule_id,
            "level": _SARIF_LEVEL_MAP[finding.severity],
            "message": {"text": finding.format_4part()},
            "locations": [{"physicalLocation": physical_location}],
        }
        if finding.waived_by is not None:
            entry["suppressions"] = [
                {
                    "kind": "external",
                    "justification": f"Waived by {finding.waived_by}",
                }
            ]
        sarif_results.append(entry)

    sarif_doc = {
        "$schema": _SARIF_SCHEMA,
        "version": "2.1.0",
        "runs": [
            {
                "tool": {
                    "driver": {
                        "name": "harness",
                        "version": HARNESS_VERSION,
                        "rules": list(rules_by_id.values()),
                    }
                },
                "results": sarif_results,
            }
        ],
    }
    return json.dumps(sarif_doc, indent=2, ensure_ascii=False)


def render_result(
    result: CheckResult,
    fmt: Literal["text", "json", "sarif"] = "text",
    *,
    max_per_rule: int | None = 5,
) -> str:
    """Render CheckResult in the requested output format."""
    if fmt == "text":
        return render_text(result, max_per_rule=max_per_rule)
    if fmt == "json":
        return render_json(result)
    if fmt == "sarif":
        return render_sarif(result)
    raise SchemaValidationError(f"Unsupported output format: {fmt!r}")


def win_long_path(path: Path | str, *, force: bool = False) -> str:
    """Return a Windows extended-length path when needed so paths >= 248 chars remain readable."""
    raw = str(path)
    if os.name != "nt" or raw.startswith("\\\\?\\") or (not force and len(raw) < 248):
        return raw
    resolved = os.path.abspath(raw)
    if resolved.startswith("\\\\"):
        return f"\\\\?\\UNC\\{resolved[2:]}"
    return f"\\\\?\\{resolved}"


def strip_win_long_path(path_str: str) -> str:
    """Remove a Windows extended-length prefix so relative path calculations stay portable."""
    if os.name != "nt":
        return path_str
    if path_str.startswith("\\\\?\\UNC\\"):
        return "\\\\" + path_str[8:]
    if path_str.startswith("\\\\?\\"):
        return path_str[4:]
    return path_str


def read_text_safe(path: Path | str, *, encoding: str = "utf-8", errors: str = "replace") -> str:
    """Read UTF-8 text from a file, transparently handling Windows long paths."""
    with open(win_long_path(path), encoding=encoding, errors=errors) as handle:
        return handle.read()


def path_exists_safe(path: Path | str) -> bool:
    """Return True when path exists on disk, transparently handling Windows long paths."""
    return os.path.exists(win_long_path(path))


def path_is_file_safe(path: Path | str) -> bool:
    """Return True when path is an existing regular file, transparently handling Windows long paths."""
    return os.path.isfile(win_long_path(path))
