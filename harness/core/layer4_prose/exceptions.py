"""Layer 4 time-bounded, human-owned exception waiver validator."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timezone
import os
from pathlib import Path
import re
from typing import Any, Mapping, Sequence

from harness.core.config import ConfigError, load_structured_file
from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    ExceptionRecord,
    Finding,
    HarnessConfig,
    SchemaValidationError,
    match_glob,
    normalize_posix_path,
)

DEFAULT_EXCEPTIONS_REL = "harness/project/exceptions.yaml"
DEFAULT_MAX_TTL_DAYS = 90

DISALLOWED_OWNER_HANDLES: frozenset[str] = frozenset(
    {
        "ai",
        "agent",
        "ai-agent",
        "antigravity",
        "anthropic",
        "assistant",
        "bot",
        "claude",
        "codex",
        "copilot",
        "cursor",
        "gemini",
        "gpt",
        "llm",
        "openai",
    }
)

_DISALLOWED_OWNER_PREFIXES: tuple[str, ...] = (
    "agent-",
    "agent_",
    "ai-",
    "ai_",
    "antigravity-",
    "antigravity_",
    "bot-",
    "bot_",
    "claude-",
    "claude_",
    "codex-",
    "codex_",
    "copilot-",
    "copilot_",
    "cursor-",
    "cursor_",
    "gemini-",
    "gemini_",
    "gpt-",
    "gpt_",
    "llm-",
    "llm_",
)
_DISALLOWED_OWNER_SUFFIXES: tuple[str, ...] = (
    "[bot]",
    "-bot",
    "_bot",
    "-agent",
    "_agent",
)

_REQUIRED_FIELDS: tuple[str, ...] = (
    "id",
    "rule_id",
    "path_glob",
    "owner",
    "reason",
    "ticket",
    "expires_on",
)
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")
_GLOB_META_CHARS = frozenset("*?[")


@dataclass(frozen=True)
class ExceptionAuditResult:
    """Validated exception records and Layer 4 governance findings."""

    path: str
    max_ttl_days: int
    records: tuple[ExceptionRecord, ...]
    findings: tuple[Finding, ...]


def utc_today() -> date:
    """Return the current UTC calendar date."""
    return datetime.now(timezone.utc).date()


def is_disallowed_owner(owner: str) -> bool:
    """Return True when an owner handle represents an AI assistant or bot."""
    normalized = owner.strip().lstrip("@").strip().lower()
    if not normalized:
        return True
    if normalized in DISALLOWED_OWNER_HANDLES:
        return True
    if normalized.startswith(_DISALLOWED_OWNER_PREFIXES):
        return True
    if normalized.endswith(_DISALLOWED_OWNER_SUFFIXES):
        return True
    return False


def _coerce_iso_date(raw: Any) -> tuple[str, date] | None:
    if isinstance(raw, datetime):
        return None
    if isinstance(raw, date):
        return raw.isoformat(), raw
    if isinstance(raw, str):
        text = raw.strip()
        if not _ISO_DATE_RE.match(text):
            return None
        try:
            parsed = date.fromisoformat(text)
        except ValueError:
            return None
        return text, parsed
    return None


def _resolve_positive_int(raw: Any) -> int | None:
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1:
        return None
    return raw


def _static_glob_prefix(pattern: str) -> str:
    norm = pattern.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    parts = [p for p in norm.split("/") if p]
    static: list[str] = []
    for part in parts:
        if any(ch in _GLOB_META_CHARS for ch in part):
            break
        static.append(part)
    return "/".join(static)


def _is_valid_repo_glob(pattern: str, repo_root: Path) -> bool:
    raw = pattern.strip().replace("\\", "/")
    if not raw or raw.startswith("/") or _DRIVE_PREFIX_RE.match(raw) or Path(pattern.strip()).is_absolute():
        return False
    if ".." in raw.split("/"):
        return False
    norm = normalize_posix_path(raw)
    if not norm or norm.startswith("/") or _DRIVE_PREFIX_RE.match(norm) or ".." in norm.split("/"):
        return False
    resolved_root = repo_root.resolve()
    prefix = _static_glob_prefix(raw)
    if prefix:
        try:
            if not (resolved_root / prefix).resolve().is_relative_to(resolved_root):
                return False
        except OSError:
            return False
    return True


def _glob_matches_any_repo_file(
    repo_root: Path,
    pattern: str,
    repo_files_cache: list[str] | None,
) -> tuple[bool, list[str] | None]:
    has_wildcard = any(ch in _GLOB_META_CHARS for ch in pattern)
    norm_pat = normalize_posix_path(pattern)
    if not norm_pat:
        return False, repo_files_cache

    if not has_wildcard:
        candidate = repo_root / norm_pat
        if candidate.is_file():
            return True, repo_files_cache
        return False, repo_files_cache

    prefix = _static_glob_prefix(pattern)
    if prefix:
        search_root = repo_root / prefix
        if not search_root.exists():
            return False, repo_files_cache
        if search_root.is_file():
            rel = normalize_posix_path(search_root, repo_root)
            return match_glob(rel, pattern), repo_files_cache
        for dirpath, dirnames, filenames in os.walk(search_root):
            dirnames[:] = sorted(d for d in dirnames if d not in DEFAULT_IGNORED_DIRS)
            base = Path(dirpath)
            for fname in filenames:
                rel = normalize_posix_path(base / fname, repo_root)
                if match_glob(rel, pattern):
                    return True, repo_files_cache
        return False, repo_files_cache

    if repo_files_cache is None:
        collected: list[str] = []
        for dirpath, dirnames, filenames in os.walk(repo_root):
            dirnames[:] = sorted(d for d in dirnames if d not in DEFAULT_IGNORED_DIRS)
            base = Path(dirpath)
            for fname in filenames:
                collected.append(normalize_posix_path(base / fname, repo_root))
        repo_files_cache = collected

    return any(match_glob(rel, pattern) for rel in repo_files_cache), repo_files_cache


def _resolve_exceptions_path(
    repo_root: Path,
    config: HarnessConfig | None,
    exceptions_path: Path | None,
) -> Path:
    if exceptions_path is not None:
        return exceptions_path if exceptions_path.is_absolute() else (repo_root / exceptions_path)
    rel = DEFAULT_EXCEPTIONS_REL
    if config is not None:
        raw_rel = config.layer4_prose.get("exceptions_file")
        if isinstance(raw_rel, str) and raw_rel.strip():
            rel = raw_rel.strip()
    return repo_root / rel


def _resolve_config_max_ttl(config: HarnessConfig | None, override: int | None) -> int:
    if override is not None:
        return override
    if config is not None:
        configured = _resolve_positive_int(config.layer4_prose.get("max_exception_days"))
        if configured is not None:
            return configured
    return DEFAULT_MAX_TTL_DAYS


def _validate_raw_entry(
    raw: Any,
    index: int,
    rel_file: str,
    *,
    repo_root: Path,
    effective_max_ttl: int,
    ref_today: date,
    seen_ids: set[str],
) -> tuple[ExceptionRecord | None, list[Finding]]:
    findings: list[Finding] = []
    if not isinstance(raw, Mapping):
        findings.append(
            Finding(
                rule_id="L4.EXC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=None,
                message=f"Exception entry exceptions[{index}] must be a YAML mapping, got {type(raw).__name__}.",
                invariant="Every waiver entry in exceptions.yaml must be a mapping with all required fields.",
                fix_hint=(
                    f"Replace exceptions[{index}] in {rel_file} with a mapping containing "
                    "id, rule_id, path_glob, owner, reason, ticket, and expires_on."
                ),
            )
        )
        return None, findings

    entry_label = str(raw.get("id") or f"exceptions[{index}]")
    missing: list[str] = []
    cleaned_strings: dict[str, str] = {}
    for field_name in _REQUIRED_FIELDS:
        if field_name not in raw or raw[field_name] is None:
            missing.append(field_name)
            continue
        if field_name == "expires_on":
            continue
        val = raw[field_name]
        if not isinstance(val, str) or not val.strip():
            missing.append(field_name)
        else:
            cleaned_strings[field_name] = val.strip()

    if missing:
        findings.append(
            Finding(
                rule_id="L4.EXC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=None,
                message=f"Waiver '{entry_label}' is missing or has empty required field(s): {', '.join(missing)}.",
                invariant="Every waiver must declare non-empty id, rule_id, path_glob, owner, reason, ticket, and expires_on.",
                fix_hint=f"Populate {', '.join(missing)} on waiver '{entry_label}' in {rel_file} or remove the waiver.",
            )
        )

    entry_id = cleaned_strings.get("id")
    if entry_id is not None:
        if entry_id in seen_ids:
            findings.append(
                Finding(
                    rule_id="L4.EXC.INVALID_SCHEMA",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_file,
                    line=None,
                    message=f"Duplicate waiver id '{entry_id}' found in {rel_file}.",
                    invariant="Every waiver id in exceptions.yaml must be unique.",
                    fix_hint=f"Assign a unique id to the duplicate '{entry_id}' entry in {rel_file}.",
                )
            )
        else:
            seen_ids.add(entry_id)

    owner = cleaned_strings.get("owner")
    if owner is not None and is_disallowed_owner(owner):
        findings.append(
            Finding(
                rule_id="L4.EXC.NON_HUMAN_OWNER",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=None,
                message=f"Waiver '{entry_label}' uses non-human owner '{owner}'.",
                invariant="Waivers must be approved and owned by an accountable human handle, never an AI or bot.",
                fix_hint=f"Replace owner '{owner}' on waiver '{entry_label}' with a human reviewer handle or remove the waiver.",
            )
        )

    path_glob = cleaned_strings.get("path_glob")
    if path_glob is not None and not _is_valid_repo_glob(path_glob, repo_root):
        findings.append(
            Finding(
                rule_id="L4.EXC.INVALID_PATH",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=None,
                message=(
                    f"Waiver '{entry_label}' path_glob '{path_glob}' must be a repository-relative "
                    "path without '..' or absolute prefixes."
                ),
                invariant="Waiver path_glob must stay strictly within repository root.",
                fix_hint=f"Replace path_glob '{path_glob}' on waiver '{entry_label}' with a repo-relative glob.",
            )
        )

    expires_parsed = _coerce_iso_date(raw.get("expires_on")) if "expires_on" in raw else None
    if "expires_on" in raw and raw.get("expires_on") is not None and expires_parsed is None:
        findings.append(
            Finding(
                rule_id="L4.EXC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=None,
                message=f"Waiver '{entry_label}' has invalid expires_on date: {raw.get('expires_on')!r}.",
                invariant="Waiver expires_on must be a valid ISO calendar date (YYYY-MM-DD).",
                fix_hint=f"Set expires_on on waiver '{entry_label}' to a valid YYYY-MM-DD date within {effective_max_ttl} days.",
            )
        )

    created_parsed: tuple[str, date] | None = None
    if "created_on" in raw and raw.get("created_on") is not None:
        created_parsed = _coerce_iso_date(raw.get("created_on"))
        if created_parsed is None:
            findings.append(
                Finding(
                    rule_id="L4.EXC.INVALID_SCHEMA",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_file,
                    line=None,
                    message=f"Waiver '{entry_label}' has invalid created_on date: {raw.get('created_on')!r}.",
                    invariant="Optional created_on must be a valid ISO calendar date (YYYY-MM-DD).",
                    fix_hint=f"Fix or remove created_on on waiver '{entry_label}' in {rel_file}.",
                )
            )

    if expires_parsed is not None:
        expires_str, expires_dt = expires_parsed
        if ref_today > expires_dt:
            days_overdue = (ref_today - expires_dt).days
            findings.append(
                Finding(
                    rule_id="L4.EXC.EXPIRED",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_file,
                    line=None,
                    message=(
                        f"Waiver '{entry_label}' expired on {expires_str} "
                        f"({days_overdue} day(s) past UTC {ref_today.isoformat()})."
                    ),
                    invariant="Expired waivers must fail hard once UTC today exceeds expires_on.",
                    fix_hint=(
                        f"Fix the underlying violation for '{entry_label}' and delete the waiver, "
                        f"or obtain fresh human approval with a new ticket and expires_on <= {effective_max_ttl} days."
                    ),
                )
            )

        if created_parsed is not None:
            created_str, created_dt = created_parsed
            if expires_dt < created_dt:
                findings.append(
                    Finding(
                        rule_id="L4.EXC.INVALID_SCHEMA",
                        layer="L4_PROSE",
                        scope="harness",
                        severity="error",
                        path=rel_file,
                        line=None,
                        message=(
                            f"Waiver '{entry_label}' expires_on ({expires_str}) precedes "
                            f"created_on ({created_str})."
                        ),
                        invariant="Waiver expires_on must be on or after created_on.",
                        fix_hint=f"Correct created_on/expires_on on waiver '{entry_label}' in {rel_file}.",
                    )
                )
            else:
                span_days = (expires_dt - created_dt).days
                horizon_days = (expires_dt - ref_today).days
                if span_days > effective_max_ttl:
                    findings.append(
                        Finding(
                            rule_id="L4.EXC.TTL_EXCEEDED",
                            layer="L4_PROSE",
                            scope="harness",
                            severity="error",
                            path=rel_file,
                            line=None,
                            message=(
                                f"Waiver '{entry_label}' TTL is {span_days} days "
                                f"({created_str} to {expires_str}), exceeding max {effective_max_ttl} days."
                            ),
                            invariant=f"Waiver TTL must not exceed {effective_max_ttl} days.",
                            fix_hint=(
                                f"Shorten expires_on on waiver '{entry_label}' to within "
                                f"{effective_max_ttl} days of created_on ({created_str})."
                            ),
                        )
                    )
                elif horizon_days > effective_max_ttl:
                    findings.append(
                        Finding(
                            rule_id="L4.EXC.TTL_EXCEEDED",
                            layer="L4_PROSE",
                            scope="harness",
                            severity="error",
                            path=rel_file,
                            line=None,
                            message=(
                                f"Waiver '{entry_label}' expires {horizon_days} days from UTC "
                                f"{ref_today.isoformat()}, exceeding max {effective_max_ttl} days."
                            ),
                            invariant=f"Waiver expiry horizon must not exceed {effective_max_ttl} days.",
                            fix_hint=(
                                f"Set expires_on on waiver '{entry_label}' within {effective_max_ttl} days "
                                f"of {ref_today.isoformat()}."
                            ),
                        )
                    )
        else:
            ttl_days = (expires_dt - ref_today).days
            if ttl_days > effective_max_ttl:
                findings.append(
                    Finding(
                        rule_id="L4.EXC.TTL_EXCEEDED",
                        layer="L4_PROSE",
                        scope="harness",
                        severity="error",
                        path=rel_file,
                        line=None,
                        message=(
                            f"Waiver '{entry_label}' TTL is {ttl_days} days from UTC "
                            f"{ref_today.isoformat()} to {expires_str}, exceeding max {effective_max_ttl} days."
                        ),
                        invariant=f"Waiver TTL must not exceed {effective_max_ttl} days.",
                        fix_hint=(
                            f"Shorten expires_on on waiver '{entry_label}' to within "
                            f"{effective_max_ttl} days of {ref_today.isoformat()}."
                        ),
                    )
                )

    if findings or expires_parsed is None:
        return None, findings

    try:
        record = ExceptionRecord(
            id=cleaned_strings["id"],
            rule_id=cleaned_strings["rule_id"],
            path_glob=cleaned_strings["path_glob"],
            owner=cleaned_strings["owner"],
            reason=cleaned_strings["reason"],
            ticket=cleaned_strings["ticket"],
            expires_on=expires_parsed[0],
        )
    except SchemaValidationError as exc:
        findings.append(
            Finding(
                rule_id="L4.EXC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=None,
                message=f"Waiver '{entry_label}' failed core schema validation: {exc}.",
                invariant="Every waiver must satisfy ExceptionRecord core schema constraints.",
                fix_hint=f"Fix waiver '{entry_label}' in {rel_file}: {exc}.",
            )
        )
        return None, findings

    return record, findings


def validate_exceptions(
    repo_root: Path,
    config: HarnessConfig | None = None,
    *,
    exceptions_path: Path | None = None,
    max_ttl_days: int | None = None,
    today: date | None = None,
    strict: bool = False,
    force_stdlib_yaml: bool = False,
) -> ExceptionAuditResult:
    """Validate harness/project/exceptions.yaml schema, owners, TTL, expiry, and orphaned globs."""
    root = Path(repo_root).resolve()
    target = _resolve_exceptions_path(root, config, exceptions_path)
    rel_file = normalize_posix_path(target, root)
    policy_max_ttl = _resolve_config_max_ttl(config, max_ttl_days)
    ref_today = today if today is not None else utc_today()

    if not target.is_file():
        return ExceptionAuditResult(
            path=rel_file,
            max_ttl_days=policy_max_ttl,
            records=(),
            findings=(),
        )

    try:
        raw_doc = load_structured_file(target, force_stdlib_yaml=force_stdlib_yaml)
    except (ConfigError, UnicodeDecodeError, OSError) as exc:
        return ExceptionAuditResult(
            path=rel_file,
            max_ttl_days=policy_max_ttl,
            records=(),
            findings=(
                Finding(
                    rule_id="L4.EXC.INVALID_SCHEMA",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_file,
                    line=None,
                    message=f"Failed to parse {rel_file}: {exc}",
                    invariant="exceptions.yaml must be valid UTF-8 YAML with a top-level mapping.",
                    fix_hint=f"Fix YAML syntax in {rel_file} so it parses cleanly with stdlib YAML.",
                ),
            ),
        )

    findings: list[Finding] = []
    if "schema_version" in raw_doc:
        sv = _resolve_positive_int(raw_doc.get("schema_version"))
        if sv is None:
            findings.append(
                Finding(
                    rule_id="L4.EXC.INVALID_SCHEMA",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_file,
                    line=None,
                    message=f"Invalid schema_version in {rel_file}: {raw_doc.get('schema_version')!r}.",
                    invariant="exceptions.yaml schema_version must be an integer >= 1.",
                    fix_hint=f"Set 'schema_version: 1' in {rel_file}.",
                )
            )

    effective_max_ttl = policy_max_ttl
    if "max_ttl_days" in raw_doc and raw_doc["max_ttl_days"] is not None:
        file_ttl = _resolve_positive_int(raw_doc["max_ttl_days"])
        if file_ttl is None:
            findings.append(
                Finding(
                    rule_id="L4.EXC.INVALID_SCHEMA",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_file,
                    line=None,
                    message=f"Invalid max_ttl_days in {rel_file}: {raw_doc['max_ttl_days']!r}.",
                    invariant="exceptions.yaml max_ttl_days must be a positive integer.",
                    fix_hint=f"Set max_ttl_days to an integer between 1 and {policy_max_ttl} in {rel_file}.",
                )
            )
        elif file_ttl > policy_max_ttl:
            findings.append(
                Finding(
                    rule_id="L4.EXC.TTL_EXCEEDED",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_file,
                    line=None,
                    message=(
                        f"{rel_file} declares max_ttl_days={file_ttl}, which exceeds policy limit "
                        f"{policy_max_ttl} days."
                    ),
                    invariant=f"Project exceptions.yaml may tighten max_ttl_days but never exceed {policy_max_ttl} days.",
                    fix_hint=f"Lower max_ttl_days in {rel_file} to <= {policy_max_ttl}.",
                )
            )
        else:
            effective_max_ttl = file_ttl

    raw_items = raw_doc.get("exceptions", [])
    if raw_items is None:
        raw_items = []
    if not isinstance(raw_items, list):
        findings.append(
            Finding(
                rule_id="L4.EXC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=None,
                message=f"Expected 'exceptions' in {rel_file} to be a list, got {type(raw_items).__name__}.",
                invariant="exceptions.yaml must define 'exceptions' as a list of waiver records.",
                fix_hint=f"Change 'exceptions' in {rel_file} to a YAML list (or 'exceptions: []').",
            )
        )
        return ExceptionAuditResult(
            path=rel_file,
            max_ttl_days=effective_max_ttl,
            records=(),
            findings=tuple(findings),
        )

    records: list[ExceptionRecord] = []
    seen_ids: set[str] = set()
    repo_files_cache: list[str] | None = None

    for idx, entry in enumerate(raw_items):
        record, entry_findings = _validate_raw_entry(
            entry,
            idx,
            rel_file,
            repo_root=root,
            effective_max_ttl=effective_max_ttl,
            ref_today=ref_today,
            seen_ids=seen_ids,
        )
        findings.extend(entry_findings)
        if record is not None:
            records.append(record)
            matched, repo_files_cache = _glob_matches_any_repo_file(
                root, record.path_glob, repo_files_cache
            )
            if not matched:
                findings.append(
                    Finding(
                        rule_id="L4.EXC.ORPHANED",
                        layer="L4_PROSE",
                        scope="harness",
                        severity="error" if strict else "warn",
                        path=rel_file,
                        line=None,
                        message=(
                            f"Waiver '{record.id}' path_glob '{record.path_glob}' matches 0 files in repository."
                        ),
                        invariant="Every waiver path_glob must match at least one existing repository file.",
                        fix_hint=(
                            f"Delete unused waiver '{record.id}' from {rel_file} or update its path_glob."
                        ),
                    )
                )

    return ExceptionAuditResult(
        path=rel_file,
        max_ttl_days=effective_max_ttl,
        records=tuple(records),
        findings=tuple(findings),
    )


def active_waivers(
    records: Sequence[ExceptionRecord],
    *,
    today: date | None = None,
) -> tuple[ExceptionRecord, ...]:
    """Return only non-expired waivers relative to UTC today."""
    ref_today = today if today is not None else utc_today()
    return tuple(rec for rec in records if not rec.is_expired(today=ref_today))
