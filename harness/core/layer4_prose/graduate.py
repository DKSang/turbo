"""Layer 4 incident logger, repeat-class detector, and rule-graduation scaffolder."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import date, datetime, timezone
import json
import keyword
import os
from pathlib import Path
import re
import sys
import tempfile
from typing import Any, Mapping, Sequence

from harness.core.config import ConfigError, load_config
from harness.core.layer4_prose.agents_gen import (
    DEFAULT_AGENTS_PATH,
    RULES_END_MARKER,
    RULES_START_MARKER,
    resolve_agents_settings,
)
from harness.core.schema import (
    Finding,
    HarnessConfig,
    Layer,
    Scope,
    normalize_posix_path,
)

DEFAULT_INCIDENTS_REL = "harness/project/incidents.jsonl"
DEFAULT_RULES_DIR_REL = "harness/project/rules"
DEFAULT_TESTS_DIR_REL = "tests/unit/harness"
DEFAULT_REPEAT_THRESHOLD = 2

VALID_INCIDENT_STATUSES: frozenset[str] = frozenset({"open", "graduated", "wontfix"})
VALID_PROPOSED_LAYERS: frozenset[int] = frozenset({1, 2, 3})

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_WORD_RE = re.compile(r"[A-Za-z0-9_.-]{4,}")
_STOPWORDS: frozenset[str] = frozenset(
    {
        "about",
        "after",
        "again",
        "against",
        "always",
        "before",
        "being",
        "between",
        "caused",
        "check",
        "checks",
        "could",
        "during",
        "every",
        "failed",
        "fails",
        "files",
        "from",
        "have",
        "into",
        "line",
        "lines",
        "missing",
        "more",
        "must",
        "never",
        "only",
        "other",
        "passed",
        "path",
        "rule",
        "rules",
        "should",
        "since",
        "some",
        "that",
        "their",
        "them",
        "then",
        "there",
        "these",
        "this",
        "those",
        "through",
        "under",
        "until",
        "using",
        "were",
        "what",
        "when",
        "where",
        "which",
        "while",
        "with",
        "without",
        "would",
    }
)

_LAYER_ENUM_MAP: dict[int, Layer] = {
    1: "L1_ARCH",
    2: "L2_STATIC",
    3: "L3_VERIFY",
}


class GraduationError(ValueError):
    """Raised when incident logging or rule scaffolding cannot proceed."""


@dataclass(frozen=True)
class IncidentRecord:
    """Single structured incident row stored in harness/project/incidents.jsonl."""

    id: str
    date: str
    incident_class: str
    symptom: str
    root_cause: str
    proposed_layer: int
    file_hint: str = ""
    status: str = "open"
    graduated_to: str = ""
    keywords: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "id": self.id,
            "date": self.date,
            "incident_class": self.incident_class,
            "symptom": self.symptom,
            "root_cause": self.root_cause,
            "proposed_layer": self.proposed_layer,
            "file_hint": self.file_hint,
            "status": self.status,
        }
        if self.graduated_to:
            payload["graduated_to"] = self.graduated_to
        if self.keywords:
            payload["keywords"] = list(self.keywords)
        return payload


@dataclass(frozen=True)
class RepeatIncidentGroup:
    """Un-graduated incident class that occurred at least `threshold` times."""

    incident_class: str
    count: int
    incident_ids: tuple[str, ...]
    proposed_layer: int
    latest_date: str


@dataclass(frozen=True)
class IncidentAuditResult:
    """Audit outcome for harness/project/incidents.jsonl."""

    path: str
    records: tuple[IncidentRecord, ...]
    repeat_groups: tuple[RepeatIncidentGroup, ...]
    findings: tuple[Finding, ...]


@dataclass(frozen=True)
class ProseDeletionCandidate:
    """Line in AGENTS.md matching a graduated incident's keywords for deletion review."""

    path: str
    line: int
    text: str
    matched_keywords: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "path": self.path,
            "line": self.line,
            "text": self.text,
            "matched_keywords": list(self.matched_keywords),
        }


@dataclass(frozen=True)
class GraduationScaffoldResult:
    """Artifacts created and prose deletion candidates identified during graduation."""

    incident_id: str
    slug: str
    rule_id: str
    layer: int
    rule_path: str
    test_path: str
    prose_candidates: tuple[ProseDeletionCandidate, ...]
    marked_graduated: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "incident_id": self.incident_id,
            "slug": self.slug,
            "rule_id": self.rule_id,
            "layer": self.layer,
            "rule_path": self.rule_path,
            "test_path": self.test_path,
            "prose_candidates": [cand.to_dict() for cand in self.prose_candidates],
            "marked_graduated": self.marked_graduated,
        }


def _utc_today() -> date:
    return datetime.now(timezone.utc).date()


def slugify_identifier(raw: str) -> str:
    """Convert arbitrary text into a safe snake_case Python module identifier."""
    lowered = raw.strip().lower()
    collapsed = re.sub(r"[^a-z0-9]+", "_", lowered).strip("_")
    if not collapsed:
        collapsed = "custom_rule"
    if collapsed[0].isdigit():
        collapsed = f"rule_{collapsed}"
    if keyword.iskeyword(collapsed):
        collapsed = f"{collapsed}_rule"
    return collapsed[:48].rstrip("_") or "custom_rule"


def _slug_to_pascal(slug: str) -> str:
    parts = [part for part in slug.split("_") if part]
    base = "".join(part.capitalize() for part in parts) or "Custom"
    return base if base.endswith("Check") else f"{base}Check"


def _normalize_class_key(incident_class: str, root_cause: str) -> str:
    source = incident_class.strip() if incident_class.strip() else root_cause.strip()
    return re.sub(r"\s+", "-", source.lower()).strip("-")


def _resolve_incidents_path(
    repo_root: Path,
    config: HarnessConfig | None,
    incidents_path: Path | None,
) -> Path:
    if incidents_path is not None:
        return incidents_path if incidents_path.is_absolute() else (repo_root / incidents_path)
    rel = DEFAULT_INCIDENTS_REL
    if config is not None:
        raw_rel = config.layer4_prose.get("incidents_file")
        if isinstance(raw_rel, str) and raw_rel.strip():
            rel = raw_rel.strip()
    return repo_root / rel


def _resolve_threshold(config: HarnessConfig | None, threshold: int | None) -> int:
    if threshold is not None:
        return max(1, threshold)
    if config is not None:
        raw = config.layer4_prose.get("repeat_incident_threshold")
        if not isinstance(raw, bool) and isinstance(raw, int) and raw >= 1:
            return raw
    return DEFAULT_REPEAT_THRESHOLD


def _parse_incident_dict(
    raw: Any,
    line_no: int,
    rel_file: str,
    seen_ids: set[str],
) -> tuple[IncidentRecord | None, list[Finding]]:
    findings: list[Finding] = []
    if not isinstance(raw, Mapping):
        findings.append(
            Finding(
                rule_id="L4.INC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=line_no,
                message=f"Incident line {line_no} must be a JSON object, got {type(raw).__name__}.",
                invariant="Each non-empty line in incidents.jsonl must be a valid JSON object.",
                fix_hint=f"Fix or remove malformed JSON object at {rel_file}:{line_no}.",
            )
        )
        return None, findings

    required_strings = ("id", "date", "symptom", "root_cause")
    missing = [
        key
        for key in required_strings
        if not isinstance(raw.get(key), str) or not str(raw.get(key)).strip()
    ]
    if missing:
        findings.append(
            Finding(
                rule_id="L4.INC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=line_no,
                message=f"Incident at line {line_no} is missing required string field(s): {', '.join(missing)}.",
                invariant="Every incident record must include id, date, symptom, root_cause, and proposed_layer.",
                fix_hint=f"Populate {', '.join(missing)} at {rel_file}:{line_no}.",
            )
        )
        return None, findings

    inc_id = str(raw["id"]).strip()
    if inc_id in seen_ids:
        findings.append(
            Finding(
                rule_id="L4.INC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=line_no,
                message=f"Duplicate incident id '{inc_id}' at line {line_no}.",
                invariant="Incident IDs in incidents.jsonl must be unique.",
                fix_hint=f"Assign a unique id to the duplicate record '{inc_id}' at {rel_file}:{line_no}.",
            )
        )
        return None, findings
    seen_ids.add(inc_id)

    date_str = str(raw["date"]).strip()
    if not _ISO_DATE_RE.match(date_str):
        findings.append(
            Finding(
                rule_id="L4.INC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=line_no,
                message=f"Incident '{inc_id}' has invalid date '{date_str}' (expected YYYY-MM-DD).",
                invariant="Incident date must be ISO YYYY-MM-DD.",
                fix_hint=f"Set date on '{inc_id}' to ISO YYYY-MM-DD at {rel_file}:{line_no}.",
            )
        )
        return None, findings
    try:
        date.fromisoformat(date_str)
    except ValueError:
        findings.append(
            Finding(
                rule_id="L4.INC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=line_no,
                message=f"Incident '{inc_id}' date '{date_str}' is not a real calendar date.",
                invariant="Incident date must be a valid calendar date.",
                fix_hint=f"Fix calendar date on '{inc_id}' at {rel_file}:{line_no}.",
            )
        )
        return None, findings

    raw_layer = raw.get("proposed_layer")
    if isinstance(raw_layer, bool) or not isinstance(raw_layer, int) or raw_layer not in VALID_PROPOSED_LAYERS:
        findings.append(
            Finding(
                rule_id="L4.INC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=line_no,
                message=f"Incident '{inc_id}' proposed_layer must be 1, 2, or 3, got {raw_layer!r}.",
                invariant="Incident proposed_layer must target Layer 1, 2, or 3.",
                fix_hint=f"Set proposed_layer to 1, 2, or 3 on '{inc_id}' at {rel_file}:{line_no}.",
            )
        )
        return None, findings

    raw_status = raw.get("status", "open")
    status = str(raw_status).strip().lower() if isinstance(raw_status, str) else ""
    if status not in VALID_INCIDENT_STATUSES:
        findings.append(
            Finding(
                rule_id="L4.INC.INVALID_SCHEMA",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=line_no,
                message=(
                    f"Incident '{inc_id}' has invalid status {raw_status!r} "
                    f"(expected one of {sorted(VALID_INCIDENT_STATUSES)})."
                ),
                invariant="Incident status must be 'open', 'graduated', or 'wontfix'.",
                fix_hint=f"Set status on '{inc_id}' at {rel_file}:{line_no} to open, graduated, or wontfix.",
            )
        )
        return None, findings

    raw_class = raw.get("incident_class", "")
    incident_class = (
        raw_class.strip()
        if isinstance(raw_class, str) and raw_class.strip()
        else _normalize_class_key("", str(raw["root_cause"]))
    )

    raw_hint = raw.get("file_hint", "")
    file_hint = normalize_posix_path(raw_hint) if isinstance(raw_hint, str) and raw_hint.strip() else ""

    raw_grad_to = raw.get("graduated_to", "")
    graduated_to = raw_grad_to.strip() if isinstance(raw_grad_to, str) else ""

    raw_keywords = raw.get("keywords", ())
    parsed_keywords: tuple[str, ...] = ()
    if isinstance(raw_keywords, list):
        parsed_keywords = tuple(
            item.strip() for item in raw_keywords if isinstance(item, str) and item.strip()
        )

    return (
        IncidentRecord(
            id=inc_id,
            date=date_str,
            incident_class=incident_class,
            symptom=str(raw["symptom"]).strip(),
            root_cause=str(raw["root_cause"]).strip(),
            proposed_layer=raw_layer,
            file_hint=file_hint,
            status=status,
            graduated_to=graduated_to,
            keywords=parsed_keywords,
        ),
        findings,
    )


def load_incidents(
    repo_root: Path,
    config: HarnessConfig | None = None,
    *,
    incidents_path: Path | None = None,
) -> tuple[tuple[IncidentRecord, ...], tuple[Finding, ...]]:
    """Parse and validate all records in harness/project/incidents.jsonl."""
    root = Path(repo_root).resolve()
    target = _resolve_incidents_path(root, config, incidents_path)
    rel_file = normalize_posix_path(target, root)
    if not target.is_file():
        return (), ()

    records: list[IncidentRecord] = []
    findings: list[Finding] = []
    seen_ids: set[str] = set()

    text = target.read_text(encoding="utf-8-sig")
    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        stripped = raw_line.strip()
        if not stripped:
            continue
        try:
            parsed = json.loads(stripped)
        except json.JSONDecodeError as exc:
            findings.append(
                Finding(
                    rule_id="L4.INC.INVALID_SCHEMA",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=rel_file,
                    line=line_no,
                    message=f"Invalid JSON on line {line_no} of {rel_file}: {exc}.",
                    invariant="Every non-empty line in incidents.jsonl must be valid JSON.",
                    fix_hint=f"Fix JSON syntax at {rel_file}:{line_no}.",
                )
            )
            continue

        record, line_findings = _parse_incident_dict(parsed, line_no, rel_file, seen_ids)
        findings.extend(line_findings)
        if record is not None:
            records.append(record)

    return tuple(records), tuple(findings)


def detect_repeat_incidents(
    records: Sequence[IncidentRecord],
    *,
    threshold: int = DEFAULT_REPEAT_THRESHOLD,
) -> tuple[RepeatIncidentGroup, ...]:
    """Identify open incident classes whose occurrence count reached `threshold`."""
    grouped: dict[str, list[IncidentRecord]] = {}
    for rec in records:
        if rec.status != "open":
            continue
        key = _normalize_class_key(rec.incident_class, rec.root_cause)
        grouped.setdefault(key, []).append(rec)

    repeats: list[RepeatIncidentGroup] = []
    for class_key in sorted(grouped):
        items = grouped[class_key]
        if len(items) < threshold:
            continue
        repeats.append(
            RepeatIncidentGroup(
                incident_class=items[0].incident_class,
                count=len(items),
                incident_ids=tuple(item.id for item in items),
                proposed_layer=items[-1].proposed_layer,
                latest_date=max(item.date for item in items),
            )
        )
    return tuple(repeats)


def audit_incidents(
    repo_root: Path,
    config: HarnessConfig | None = None,
    *,
    incidents_path: Path | None = None,
    threshold: int | None = None,
    strict: bool = False,
) -> IncidentAuditResult:
    """Validate incidents.jsonl schema and flag un-graduated repeat incident classes."""
    root = Path(repo_root).resolve()
    target = _resolve_incidents_path(root, config, incidents_path)
    rel_file = normalize_posix_path(target, root)
    resolved_threshold = _resolve_threshold(config, threshold)

    records, parse_findings = load_incidents(root, config, incidents_path=target)
    repeat_groups = detect_repeat_incidents(records, threshold=resolved_threshold)
    findings: list[Finding] = list(parse_findings)

    for group in repeat_groups:
        latest_id = group.incident_ids[-1]
        ids_csv = ", ".join(group.incident_ids)
        findings.append(
            Finding(
                rule_id="L4.INC.UNGRADUATED_REPEAT",
                layer="L4_PROSE",
                scope="harness",
                severity="error" if strict else "warn",
                path=rel_file,
                line=None,
                message=(
                    f"Incident class '{group.incident_class}' occurred {group.count} open times "
                    f"({ids_csv}) without graduating to a structural check."
                ),
                invariant=(
                    f"Recurring mistake classes (>= {resolved_threshold} open incidents) must "
                    "graduate from prose into a Layer 1/2/3 deterministic check."
                ),
                fix_hint=(
                    f"Run `python harness/cli.py graduate --from-incident {latest_id} "
                    f"--layer {group.proposed_layer}` to scaffold a deterministic check and test, "
                    "then mark the incident class graduated."
                ),
            )
        )

    return IncidentAuditResult(
        path=rel_file,
        records=records,
        repeat_groups=repeat_groups,
        findings=tuple(findings),
    )


def _next_incident_id(existing: Sequence[IncidentRecord], ref_date: date) -> str:
    prefix = f"INC-{ref_date.year}-"
    highest = 0
    for rec in existing:
        if rec.id.startswith(prefix):
            suffix = rec.id[len(prefix) :]
            if suffix.isdigit():
                highest = max(highest, int(suffix))
    return f"{prefix}{highest + 1:03d}"


def _atomic_write_text(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target.name}.",
        suffix=".tmp",
        dir=str(target.parent),
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
        os.replace(tmp_path, target)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def log_incident(
    repo_root: Path,
    *,
    symptom: str,
    root_cause: str,
    proposed_layer: int = 2,
    incident_id: str | None = None,
    incident_class: str | None = None,
    file_hint: str = "",
    status: str = "open",
    incident_date: date | str | None = None,
    keywords: Sequence[str] = (),
    config: HarnessConfig | None = None,
    incidents_path: Path | None = None,
) -> tuple[IncidentRecord, int]:
    """Append a structured incident JSON line to incidents.jsonl and return (record, open_class_count)."""
    if not symptom or not symptom.strip():
        raise GraduationError("symptom must be a non-empty string.")
    if not root_cause or not root_cause.strip():
        raise GraduationError("root_cause must be a non-empty string.")
    if isinstance(proposed_layer, bool) or proposed_layer not in VALID_PROPOSED_LAYERS:
        raise GraduationError(f"proposed_layer must be 1, 2, or 3, got {proposed_layer!r}.")
    clean_status = status.strip().lower()
    if clean_status not in VALID_INCIDENT_STATUSES:
        raise GraduationError(
            f"status must be one of {sorted(VALID_INCIDENT_STATUSES)}, got {status!r}."
        )

    if incident_date is None:
        ref_date = _utc_today()
        date_str = ref_date.isoformat()
    elif isinstance(incident_date, date):
        ref_date = incident_date
        date_str = ref_date.isoformat()
    else:
        date_str = incident_date.strip()
        if not _ISO_DATE_RE.match(date_str):
            raise GraduationError(f"date must be ISO YYYY-MM-DD, got {incident_date!r}.")
        try:
            ref_date = date.fromisoformat(date_str)
        except ValueError as exc:
            raise GraduationError(f"Invalid calendar date {incident_date!r}: {exc}") from exc

    root = Path(repo_root).resolve()
    target = _resolve_incidents_path(root, config, incidents_path)
    existing, _ = load_incidents(root, config, incidents_path=target)

    resolved_id = incident_id.strip() if incident_id and incident_id.strip() else _next_incident_id(existing, ref_date)
    if any(rec.id == resolved_id for rec in existing):
        raise GraduationError(f"Incident id '{resolved_id}' already exists in {target}.")

    resolved_class = (
        incident_class.strip()
        if incident_class and incident_class.strip()
        else slugify_identifier(root_cause).replace("_", "-")
    )
    clean_hint = normalize_posix_path(file_hint) if file_hint.strip() else ""
    clean_keywords = tuple(kw.strip() for kw in keywords if kw.strip())

    record = IncidentRecord(
        id=resolved_id,
        date=date_str,
        incident_class=resolved_class,
        symptom=symptom.strip(),
        root_cause=root_cause.strip(),
        proposed_layer=proposed_layer,
        file_hint=clean_hint,
        status=clean_status,
        keywords=clean_keywords,
    )

    line = json.dumps(record.to_dict(), ensure_ascii=False) + "\n"
    target.parent.mkdir(parents=True, exist_ok=True)
    needs_leading_newline = False
    if target.is_file() and target.stat().st_size > 0:
        with target.open("rb") as fh:
            fh.seek(-1, os.SEEK_END)
            needs_leading_newline = fh.read(1) != b"\n"
    with target.open("a", encoding="utf-8", newline="\n") as handle:
        if needs_leading_newline:
            handle.write("\n")
        handle.write(line)

    key = _normalize_class_key(record.incident_class, record.root_cause)
    open_count = sum(
        1
        for rec in (*existing, record)
        if rec.status == "open" and _normalize_class_key(rec.incident_class, rec.root_cause) == key
    )
    return record, open_count


def _extract_incident_keywords(incident: IncidentRecord) -> tuple[str, ...]:
    tokens: list[str] = []
    seen: set[str] = set()

    def _add(raw_token: str) -> None:
        cleaned = raw_token.strip().strip(".,:;()[]`'\"/").lower()
        if len(cleaned) < 4 or cleaned in _STOPWORDS or cleaned in seen:
            return
        seen.add(cleaned)
        tokens.append(cleaned)

    for kw in incident.keywords:
        _add(kw)
    for segment in re.split(r"[-_/\s]+", incident.incident_class):
        _add(segment)
    if incident.file_hint:
        hint_path = Path(incident.file_hint)
        _add(hint_path.stem)
        _add(hint_path.name)
    for text in (incident.symptom, incident.root_cause):
        for match in _WORD_RE.finditer(text):
            _add(match.group(0))
    return tuple(tokens)


def find_prose_deletion_candidates(
    agents_path: Path,
    incident: IncidentRecord,
    *,
    repo_root: Path | None = None,
) -> tuple[ProseDeletionCandidate, ...]:
    """Find user-authored lines in AGENTS.md matching incident keywords for deletion review."""
    if not agents_path.is_file():
        return ()

    keywords = _extract_incident_keywords(incident)
    if not keywords:
        return ()

    rel_agents = (
        normalize_posix_path(agents_path, repo_root)
        if repo_root is not None
        else normalize_posix_path(agents_path)
    )
    content = agents_path.read_text(encoding="utf-8-sig").replace("\r\n", "\n")

    candidates: list[ProseDeletionCandidate] = []
    in_generated = False
    for line_no, raw_line in enumerate(content.splitlines(), start=1):
        if RULES_START_MARKER in raw_line:
            in_generated = True
            continue
        if RULES_END_MARKER in raw_line:
            in_generated = False
            continue
        if in_generated:
            continue
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        lowered = stripped.lower()
        matched = tuple(kw for kw in keywords if kw in lowered)
        if matched:
            candidates.append(
                ProseDeletionCandidate(
                    path=rel_agents,
                    line=line_no,
                    text=stripped,
                    matched_keywords=matched,
                )
            )
    return tuple(candidates)


def _sanitize_docstring_fragment(text: str) -> str:
    cleaned = text.replace("\r", " ").replace("\n", " ")
    return cleaned.replace("\\", "\\\\").replace('"""', '\\"\\"\\"')


def _render_rule_template(
    incident: IncidentRecord,
    *,
    slug: str,
    rule_id: str,
    layer_num: int,
    scope: Scope,
) -> str:
    class_name = _slug_to_pascal(slug)
    layer_enum = _LAYER_ENUM_MAP[layer_num]
    fast_flag = "True" if layer_num in (1, 2) else "False"
    target_glob = incident.file_hint or "**/*"
    symptom_repr = json.dumps(incident.symptom, ensure_ascii=False)
    root_cause_repr = json.dumps(incident.root_cause, ensure_ascii=False)
    rule_id_repr = json.dumps(rule_id, ensure_ascii=False)
    glob_repr = json.dumps(target_glob, ensure_ascii=False)
    safe_id = _sanitize_docstring_fragment(incident.id)
    safe_class = _sanitize_docstring_fragment(incident.incident_class)

    return "\n".join(
        [
            f'"""Project rule graduated from incident {safe_id} ({safe_class})."""',
            "",
            "from __future__ import annotations",
            "",
            "from harness.core.schema import CheckContext, CheckPlugin, FileScope, Finding, Layer, Scope",
            "",
            f"RULE_ID = {rule_id_repr}",
            f"TARGET_GLOB = {glob_repr}",
            f"INCIDENT_SYMPTOM = {symptom_repr}",
            f"INCIDENT_ROOT_CAUSE = {root_cause_repr}",
            "",
            "",
            f"class {class_name}:",
            f'    """Deterministic guardrail check graduated from incident {safe_id}."""',
            "",
            "    id: str = RULE_ID",
            f'    layer: Layer = "{layer_enum}"',
            f'    scope: Scope = "{scope}"',
            f"    fast: bool = {fast_flag}",
            '    file_scope: FileScope = "repo_wide"',
            "",
            "    def run(self, ctx: CheckContext) -> list[Finding]:",
            '        """Inspect matching files and emit Findings for violating patterns."""',
            "        findings: list[Finding] = []",
            "        for path in ctx.iter_files(include_globs=(TARGET_GLOB,)):",
            "            _rel = ctx.rel_path(path)",
            "            _ = _rel",
            "        return findings",
            "",
            "",
            f"CHECKS: tuple[CheckPlugin, ...] = ({class_name}(),)",
            "",
        ]
    )


def _render_test_template(
    incident: IncidentRecord,
    *,
    slug: str,
    rule_id: str,
    layer_num: int,
    rel_rule_path: str,
) -> str:
    layer_enum = _LAYER_ENUM_MAP[layer_num]
    class_name = f"Test{_slug_to_pascal(slug)}"
    rel_rule_repr = json.dumps(rel_rule_path, ensure_ascii=False)
    rule_id_repr = json.dumps(rule_id, ensure_ascii=False)
    layer_repr = json.dumps(layer_enum, ensure_ascii=False)
    safe_id = _sanitize_docstring_fragment(incident.id)
    safe_rule_id = _sanitize_docstring_fragment(rule_id)

    return "\n".join(
        [
            f'"""Unit test scaffold for graduated rule {safe_rule_id} (from incident {safe_id})."""',
            "",
            "from __future__ import annotations",
            "",
            "import importlib.util",
            "from pathlib import Path",
            "import tempfile",
            "import unittest",
            "",
            "from harness.core.schema import (",
            "    CheckContext,",
            "    CheckPlugin,",
            "    HarnessConfig,",
            "    ProjectConfig,",
            ")",
            "",
            "REPO_ROOT = Path(__file__).resolve().parents[3]",
            f"RULE_FILE = REPO_ROOT / {rel_rule_repr}",
            "",
            "",
            "def _load_rule_checks() -> tuple[CheckPlugin, ...]:",
            f'    spec = importlib.util.spec_from_file_location("graduated_{slug}", RULE_FILE)',
            "    assert spec is not None and spec.loader is not None",
            "    module = importlib.util.module_from_spec(spec)",
            "    spec.loader.exec_module(module)",
            "    checks = getattr(module, 'CHECKS')",
            "    return tuple(checks)",
            "",
            "",
            f"class {class_name}(unittest.TestCase):",
            f'    """Verify graduated check {safe_rule_id} implements CheckPlugin and runs cleanly."""',
            "",
            "    def test_plugin_contract_and_empty_repo_pass(self) -> None:",
            "        checks = _load_rule_checks()",
            "        self.assertEqual(len(checks), 1)",
            "        plugin = checks[0]",
            "        self.assertIsInstance(plugin, CheckPlugin)",
            f"        self.assertEqual(plugin.id, {rule_id_repr})",
            f"        self.assertEqual(plugin.layer, {layer_repr})",
            "",
            "        with tempfile.TemporaryDirectory() as tmp:",
            "            cfg = HarnessConfig(",
            "                schema_version=1,",
            '                project=ProjectConfig(name="rule-regression-fixture"),',
            "            )",
            "            ctx = CheckContext(repo_root=Path(tmp), config=cfg)",
            "            findings = plugin.run(ctx)",
            "            self.assertIsInstance(findings, list)",
            "            self.assertEqual(findings, [])",
            "",
            "",
            'if __name__ == "__main__":',
            "    unittest.main()",
            "",
        ]
    )


def _mark_incident_graduated(
    incidents_file: Path,
    incident_id: str,
    graduated_to: str,
) -> None:
    if not incidents_file.is_file():
        return
    updated_lines: list[str] = []
    for raw_line in incidents_file.read_text(encoding="utf-8-sig").splitlines():
        stripped = raw_line.strip()
        if not stripped:
            continue
        try:
            parsed = json.loads(stripped)
        except json.JSONDecodeError:
            updated_lines.append(raw_line)
            continue
        if isinstance(parsed, dict) and parsed.get("id") == incident_id:
            parsed["status"] = "graduated"
            parsed["graduated_to"] = graduated_to
            updated_lines.append(json.dumps(parsed, ensure_ascii=False))
        else:
            updated_lines.append(raw_line)
    _atomic_write_text(incidents_file, "\n".join(updated_lines) + "\n")


def scaffold_from_incident(
    repo_root: Path,
    incident_id: str,
    *,
    layer: int | None = None,
    rule_id: str | None = None,
    slug: str | None = None,
    scope: Scope = "code",
    force: bool = False,
    mark_graduated: bool = False,
    config: HarnessConfig | None = None,
    incidents_path: Path | None = None,
    agents_path: Path | None = None,
) -> GraduationScaffoldResult:
    """Scaffold a CheckPlugin rule + unit test from an incident and surface AGENTS.md prose to prune."""
    root = Path(repo_root).resolve()
    inc_file = _resolve_incidents_path(root, config, incidents_path)
    records, _ = load_incidents(root, config, incidents_path=inc_file)
    match = next((rec for rec in records if rec.id == incident_id), None)
    if match is None:
        raise GraduationError(
            f"Incident '{incident_id}' not found in {normalize_posix_path(inc_file, root)}."
        )

    layer_num = layer if layer is not None else match.proposed_layer
    if isinstance(layer_num, bool) or layer_num not in VALID_PROPOSED_LAYERS:
        raise GraduationError(f"layer must be 1, 2, or 3, got {layer_num!r}.")

    resolved_slug = slugify_identifier(slug if slug and slug.strip() else match.incident_class or match.id)
    resolved_rule_id = (
        rule_id.strip()
        if rule_id and rule_id.strip()
        else f"PROJ.L{layer_num}.{resolved_slug.upper()}"
    )

    rule_target = root / DEFAULT_RULES_DIR_REL / f"{resolved_slug}.py"
    test_target = root / DEFAULT_TESTS_DIR_REL / f"test_rule_{resolved_slug}.py"
    rel_rule_path = normalize_posix_path(rule_target, root)
    rel_test_path = normalize_posix_path(test_target, root)

    if not force:
        existing_targets = [p for p in (rule_target, test_target) if p.exists()]
        if existing_targets:
            rels = ", ".join(normalize_posix_path(p, root) for p in existing_targets)
            raise GraduationError(
                f"Refusing to overwrite existing scaffold file(s): {rels} (pass --force to overwrite)."
            )

    rule_source = _render_rule_template(
        match,
        slug=resolved_slug,
        rule_id=resolved_rule_id,
        layer_num=layer_num,
        scope=scope,
    )
    test_source = _render_test_template(
        match,
        slug=resolved_slug,
        rule_id=resolved_rule_id,
        layer_num=layer_num,
        rel_rule_path=rel_rule_path,
    )

    _atomic_write_text(rule_target, rule_source)
    _atomic_write_text(test_target, test_source)

    resolved_agents: Path
    if agents_path is not None:
        resolved_agents = agents_path if agents_path.is_absolute() else (root / agents_path)
    elif config is not None:
        resolved_agents = root / resolve_agents_settings(config).rel_path
    else:
        resolved_agents = root / DEFAULT_AGENTS_PATH

    prose_candidates = find_prose_deletion_candidates(resolved_agents, match, repo_root=root)

    if mark_graduated:
        _mark_incident_graduated(inc_file, match.id, rel_rule_path)

    return GraduationScaffoldResult(
        incident_id=match.id,
        slug=resolved_slug,
        rule_id=resolved_rule_id,
        layer=layer_num,
        rule_path=rel_rule_path,
        test_path=rel_test_path,
        prose_candidates=prose_candidates,
        marked_graduated=mark_graduated,
    )


def _try_load_config(repo_root: Path, explicit_config: str | None) -> HarnessConfig | None:
    cfg_path = Path(explicit_config) if explicit_config else None
    try:
        return load_config(repo_root, config_path=cfg_path)
    except ConfigError:
        if cfg_path is not None:
            raise
        return None


class GraduateSubcommand:
    """CLI SubcommandPlugin for `harness graduate`."""

    name: str = "graduate"
    help: str = "Log incidents and promote recurring failures into structural checks."

    def configure_parser(self, parser: argparse.ArgumentParser) -> None:
        mode_group = parser.add_mutually_exclusive_group(required=True)
        mode_group.add_argument(
            "--log-incident",
            action="store_true",
            help="Append a structured incident record to harness/project/incidents.jsonl.",
        )
        mode_group.add_argument(
            "--from-incident",
            metavar="INCIDENT_ID",
            default=None,
            help="Scaffold a CheckPlugin rule and unit test from an existing incident ID.",
        )
        mode_group.add_argument(
            "--list",
            action="store_true",
            dest="list_incidents",
            help="List logged incidents and un-graduated repeat incident classes.",
        )

        parser.add_argument("--id", dest="incident_id", default=None, help="Explicit incident ID.")
        parser.add_argument(
            "--incident-class",
            default=None,
            help="Normalized mistake class slug for grouping repeat incidents.",
        )
        parser.add_argument("--symptom", default=None, help="Observed failure symptom (--log-incident).")
        parser.add_argument("--root-cause", default=None, help="Underlying root cause (--log-incident).")
        parser.add_argument(
            "--layer",
            "--proposed-layer",
            dest="layer",
            type=int,
            choices=(1, 2, 3),
            default=None,
            help="Target guardrail layer (1=arch, 2=static, 3=verify).",
        )
        parser.add_argument("--file-hint", default="", help="Representative repo path for the incident.")
        parser.add_argument(
            "--date",
            dest="incident_date",
            default=None,
            help="ISO date YYYY-MM-DD (defaults to UTC today).",
        )
        parser.add_argument(
            "--status",
            choices=("open", "graduated", "wontfix"),
            default="open",
            help="Initial incident status (default: open).",
        )
        parser.add_argument(
            "--keyword",
            action="append",
            dest="keywords",
            default=[],
            help="Keyword for matching AGENTS.md prose lines to prune (repeatable).",
        )
        parser.add_argument("--rule-id", default=None, help="Override generated CheckPlugin rule ID.")
        parser.add_argument("--slug", default=None, help="Override generated rule file slug.")
        parser.add_argument(
            "--scope",
            choices=("code", "docs", "harness"),
            default="code",
            help="CheckPlugin scope for scaffolded rule (default: code).",
        )
        parser.add_argument(
            "--force",
            action="store_true",
            help="Allow overwriting existing scaffolded rule/test files.",
        )
        parser.add_argument(
            "--mark-graduated",
            action="store_true",
            help="Mark the incident as graduated in incidents.jsonl after scaffolding.",
        )
        parser.add_argument(
            "--format",
            choices=("text", "json"),
            default="text",
            dest="output_format",
            help="Output format (default: text).",
        )
        parser.add_argument("--config", default=None, help="Explicit path to harness.yaml.")
        parser.add_argument(
            "--repo-root",
            default=None,
            dest="graduate_repo_root",
            help="Repository root directory override.",
        )

    def run(self, args: argparse.Namespace, repo_root: Path) -> int:
        effective_root = (
            Path(args.graduate_repo_root).resolve() if args.graduate_repo_root else repo_root.resolve()
        )
        config = _try_load_config(effective_root, args.config)

        try:
            if args.log_incident:
                if not args.symptom or not args.root_cause:
                    print(
                        "graduate --log-incident requires --symptom and --root-cause.",
                        file=sys.stderr,
                    )
                    return 2
                layer_val = args.layer if args.layer is not None else 2
                repeat_threshold = _resolve_threshold(config, None)
                record, open_count = log_incident(
                    effective_root,
                    symptom=args.symptom,
                    root_cause=args.root_cause,
                    proposed_layer=layer_val,
                    incident_id=args.incident_id,
                    incident_class=args.incident_class,
                    file_hint=args.file_hint,
                    status=args.status,
                    incident_date=args.incident_date,
                    keywords=tuple(args.keywords or ()),
                    config=config,
                )
                if args.output_format == "json":
                    print(
                        json.dumps(
                            {
                                "action": "log_incident",
                                "record": record.to_dict(),
                                "open_class_count": open_count,
                                "ready_to_graduate": open_count >= repeat_threshold,
                            },
                            indent=2,
                            ensure_ascii=False,
                        )
                    )
                else:
                    print(
                        f"Logged incident {record.id} (class={record.incident_class}, "
                        f"layer={record.proposed_layer}, open_count={open_count})."
                    )
                    if open_count >= repeat_threshold:
                        print(
                            f"Repeat class threshold reached ({open_count} >= {repeat_threshold}). "
                            f"Run: python harness/cli.py graduate --from-incident {record.id} "
                            f"--layer {record.proposed_layer}"
                        )
                return 0

            if args.from_incident:
                scaffold = scaffold_from_incident(
                    effective_root,
                    args.from_incident,
                    layer=args.layer,
                    rule_id=args.rule_id,
                    slug=args.slug,
                    scope=args.scope,
                    force=bool(args.force),
                    mark_graduated=bool(args.mark_graduated),
                    config=config,
                )
                if args.output_format == "json":
                    print(
                        json.dumps(
                            {"action": "scaffold_from_incident", **scaffold.to_dict()},
                            indent=2,
                            ensure_ascii=False,
                        )
                    )
                else:
                    print(f"Graduated incident {scaffold.incident_id} -> {scaffold.rule_id} (Layer {scaffold.layer})")
                    print(f"  Rule scaffold: {scaffold.rule_path}")
                    print(f"  Test scaffold: {scaffold.test_path}")
                    if scaffold.prose_candidates:
                        print("  AGENTS.md prose lines matching keywords (review for deletion):")
                        for cand in scaffold.prose_candidates:
                            kws = ", ".join(cand.matched_keywords)
                            print(f"    {cand.path}:{cand.line} [{kws}] {cand.text}")
                    else:
                        print("  AGENTS.md prose lines matching keywords: none found.")
                return 0

            audit_res = audit_incidents(effective_root, config)
            if args.output_format == "json":
                print(
                    json.dumps(
                        {
                            "action": "list_incidents",
                            "path": audit_res.path,
                            "total": len(audit_res.records),
                            "incidents": [rec.to_dict() for rec in audit_res.records],
                            "repeat_groups": [
                                {
                                    "incident_class": grp.incident_class,
                                    "count": grp.count,
                                    "incident_ids": list(grp.incident_ids),
                                    "proposed_layer": grp.proposed_layer,
                                    "latest_date": grp.latest_date,
                                }
                                for grp in audit_res.repeat_groups
                            ],
                        },
                        indent=2,
                        ensure_ascii=False,
                    )
                )
            else:
                print(
                    f"Incidents in {audit_res.path}: {len(audit_res.records)} total, "
                    f"{len(audit_res.repeat_groups)} un-graduated repeat class(es)."
                )
                for grp in audit_res.repeat_groups:
                    ids_str = ", ".join(grp.incident_ids)
                    print(
                        f"  REPEAT [{grp.incident_class}] count={grp.count} ids=[{ids_str}] "
                        f"-> python harness/cli.py graduate --from-incident {grp.incident_ids[-1]} "
                        f"--layer {grp.proposed_layer}"
                    )
            return 0
        except GraduationError as exc:
            print(f"graduate error: {exc}", file=sys.stderr)
            return 1


CLI_COMMAND = GraduateSubcommand()
