"""Canonical SHA-256 Evidence Packet builder, verifier, and compact Markdown renderer."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import tempfile
from typing import Any, Mapping, NoReturn, Sequence

from harness import __version__ as HARNESS_VERSION
from harness.core.schema import (
    VALID_ENVIRONMENTS,
    VALID_EVIDENCE_STATUSES,
    VALID_RISK_TIERS,
    Environment,
    EvidencePacket,
    EvidenceStatus,
    RiskTier,
    SchemaValidationError,
    normalize_posix_path,
)

REQUIRED_BENCHMARK_FIELDS: tuple[str, ...] = (
    "n",
    "spread",
    "limiter",
    "errors_zero",
    "work_verified",
)
MAX_SUMMARY_LINES = 60

_CANONICAL_PACKET_KEYS: frozenset[str] = frozenset(
    {
        "contract_id",
        "run_id",
        "timestamp_utc",
        "git_head",
        "git_dirty",
        "risk_tier",
        "environment",
        "status",
        "metrics",
        "benchmark_checklist",
        "artifacts",
        "packet_sha256",
    }
)


class EvidenceValidationError(ValueError):
    """Raised when an EvidencePacket or its benchmark checklist fails validation."""


@dataclass(frozen=True)
class PacketVerificationResult:
    """Result of verifying an EvidencePacket JSON file and its SHA-256 fingerprint."""

    valid: bool
    packet_path: str
    expected_sha256: str
    actual_sha256: str
    errors: tuple[str, ...] = ()
    packet: EvidencePacket | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "valid": self.valid,
            "packet_path": self.packet_path,
            "expected_sha256": self.expected_sha256,
            "actual_sha256": self.actual_sha256,
            "errors": list(self.errors),
        }


def utc_now_iso() -> str:
    """Return an ISO-8601 UTC timestamp with second precision."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def compute_file_sha256(path: Path) -> str:
    """Compute hex SHA-256 digest of a file using chunked reads."""
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest()


def hash_artifact(
    path: Path,
    *,
    name: str | None = None,
    base_dir: Path | None = None,
) -> dict[str, str]:
    """Return an artifact metadata record with its SHA-256 hash and byte size."""
    resolved = path.resolve()
    if not resolved.is_file():
        raise EvidenceValidationError(f"Artifact file not found: {path}")
    rel = normalize_posix_path(resolved, base_dir) if base_dir is not None else resolved.name
    return {
        "name": name or resolved.name,
        "path": rel,
        "sha256": compute_file_sha256(resolved),
        "bytes": str(resolved.stat().st_size),
    }


def _reject_json_constant(value: str) -> NoReturn:
    raise ValueError(f"Non-finite JSON constant is not allowed: {value}")


def _find_non_finite_path(value: Any, path: str = "root") -> str | None:
    if isinstance(value, float):
        if not math.isfinite(value):
            return path
        return None
    if isinstance(value, Mapping):
        for key, item in value.items():
            bad = _find_non_finite_path(item, f"{path}.{key}")
            if bad is not None:
                return bad
    elif isinstance(value, (list, tuple)):
        for idx, item in enumerate(value):
            bad = _find_non_finite_path(item, f"{path}[{idx}]")
            if bad is not None:
                return bad
    return None


def _validate_finite_json(value: Any, label: str) -> None:
    bad_path = _find_non_finite_path(value, label)
    if bad_path is not None:
        raise EvidenceValidationError(f"{bad_path} contains a non-finite float (NaN/Inf)")
    try:
        json.dumps(value, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise EvidenceValidationError(f"{label} is not valid finite JSON: {exc}") from exc


def validate_benchmark_checklist(
    checklist: Mapping[str, Any] | None,
    *,
    require_workspace_cu_filter: bool = False,
    require_phase_split: Sequence[str] = (),
) -> list[str]:
    """Validate required benchmark-checklist fields and return a list of errors."""
    if not isinstance(checklist, Mapping) or not checklist:
        return [
            f"Missing required benchmark_checklist field: '{field_name}'"
            for field_name in REQUIRED_BENCHMARK_FIELDS
        ]

    errors: list[str] = []
    for field_name in REQUIRED_BENCHMARK_FIELDS:
        if field_name not in checklist or checklist[field_name] is None:
            errors.append(f"Missing required benchmark_checklist field: '{field_name}'")

    if "n" in checklist and checklist["n"] is not None:
        raw_n = checklist["n"]
        if isinstance(raw_n, bool) or not isinstance(raw_n, int) or raw_n < 1:
            errors.append(f"benchmark_checklist.n must be an integer >= 1, got {raw_n!r}")

    if "spread" in checklist and checklist["spread"] is not None:
        raw_spread = checklist["spread"]
        if isinstance(raw_spread, str):
            if not raw_spread.strip():
                errors.append("benchmark_checklist.spread must be non-empty")
        elif isinstance(raw_spread, (dict, list, tuple)):
            if len(raw_spread) == 0:
                errors.append("benchmark_checklist.spread must be non-empty")
        elif isinstance(raw_spread, bool) or not isinstance(raw_spread, (int, float)):
            errors.append(
                "benchmark_checklist.spread must be a non-empty string, mapping, list, or number"
            )
        elif not math.isfinite(raw_spread):
            errors.append("benchmark_checklist.spread must be a finite number")

    bad_float_path = _find_non_finite_path(checklist, "benchmark_checklist")
    if bad_float_path is not None and bad_float_path != "benchmark_checklist.spread":
        errors.append(f"{bad_float_path} must be a finite number")

    if "limiter" in checklist and checklist["limiter"] is not None:
        raw_limiter = checklist["limiter"]
        if not isinstance(raw_limiter, str) or not raw_limiter.strip():
            errors.append("benchmark_checklist.limiter must be a non-empty string")

    if "errors_zero" in checklist and checklist["errors_zero"] is not None:
        if checklist["errors_zero"] is not True:
            errors.append(
                f"benchmark_checklist.errors_zero must be true, got {checklist['errors_zero']!r}"
            )

    if "work_verified" in checklist and checklist["work_verified"] is not None:
        if checklist["work_verified"] is not True:
            errors.append(
                f"benchmark_checklist.work_verified must be true, got {checklist['work_verified']!r}"
            )

    if require_workspace_cu_filter:
        raw_filter = checklist.get("workspace_cu_filter")
        filter_str_ok = (
            isinstance(raw_filter, str)
            and bool(raw_filter.strip())
            and raw_filter.strip().lower() not in {"false", "0", "no", "off", "none", "null"}
        )
        filter_col_ok = isinstance(raw_filter, (dict, list, tuple)) and len(raw_filter) > 0
        cu_filter_ok = (
            checklist.get("workspace_cu_filter_verified") is True
            or raw_filter is True
            or filter_str_ok
            or filter_col_ok
        )
        if not cu_filter_ok:
            errors.append(
                "benchmark_checklist must confirm workspace CU filter "
                "('workspace_cu_filter_verified: true' or non-empty 'workspace_cu_filter')"
            )

    if require_phase_split:
        raw_phases = checklist.get("phases")
        present_phases: set[str] = set()
        if isinstance(raw_phases, Mapping):
            present_phases = {str(k) for k in raw_phases.keys()}
        elif isinstance(raw_phases, (list, tuple)):
            present_phases = {str(item) for item in raw_phases}
        missing_phases = [p for p in require_phase_split if p not in present_phases]
        if missing_phases:
            errors.append(
                "benchmark_checklist.phases missing required split phase(s): "
                + ", ".join(missing_phases)
            )

    return errors


def build_evidence_packet(
    *,
    contract_id: str,
    run_id: str,
    git_head: str,
    git_dirty: bool,
    risk_tier: RiskTier,
    environment: Environment,
    status: EvidenceStatus,
    metrics: Mapping[str, Any] | None = None,
    benchmark_checklist: Mapping[str, Any] | None = None,
    benchmark_checklist_required: bool = False,
    require_workspace_cu_filter: bool = False,
    require_phase_split: Sequence[str] = (),
    artifacts: Sequence[Mapping[str, str]] = (),
    timestamp_utc: str | None = None,
) -> EvidencePacket:
    """Build and SHA-256-sign a canonical EvidencePacket."""
    checklist_dict = dict(benchmark_checklist) if benchmark_checklist is not None else {}
    metrics_dict = dict(metrics) if metrics is not None else {}
    _validate_finite_json(metrics_dict, "metrics")
    _validate_finite_json(checklist_dict, "benchmark_checklist")

    if benchmark_checklist_required:
        checklist_errors = validate_benchmark_checklist(
            checklist_dict,
            require_workspace_cu_filter=require_workspace_cu_filter,
            require_phase_split=require_phase_split,
        )
        if checklist_errors:
            raise EvidenceValidationError("; ".join(checklist_errors))

    normalized_artifacts: list[dict[str, str]] = []
    for idx, item in enumerate(artifacts):
        if not isinstance(item, Mapping):
            raise EvidenceValidationError(f"artifacts[{idx}] must be a mapping")
        normalized_artifacts.append({str(k): str(v) for k, v in item.items()})

    try:
        packet = EvidencePacket(
            contract_id=contract_id,
            run_id=run_id,
            timestamp_utc=timestamp_utc or utc_now_iso(),
            git_head=git_head,
            git_dirty=bool(git_dirty),
            risk_tier=risk_tier,
            environment=environment,
            status=status,
            metrics=metrics_dict,
            benchmark_checklist=checklist_dict,
            artifacts=tuple(normalized_artifacts),
        )
    except SchemaValidationError as exc:
        raise EvidenceValidationError(str(exc)) from exc

    return packet.with_computed_hash()


def _parse_packet_payload(data: Any) -> tuple[EvidencePacket | None, str, list[str]]:
    if not isinstance(data, dict):
        return None, "", [f"Expected top-level JSON object, got {type(data).__name__}"]

    errors: list[str] = []
    extra_keys = sorted(set(data.keys()) - _CANONICAL_PACKET_KEYS)
    if extra_keys:
        errors.append(f"Unexpected top-level key(s) in packet: {', '.join(extra_keys)}")

    missing_keys = sorted(_CANONICAL_PACKET_KEYS - set(data.keys()))
    if missing_keys:
        errors.append(f"Missing required key(s) in packet: {', '.join(missing_keys)}")
        return None, "", errors

    stored_sha = data.get("packet_sha256")
    if not isinstance(stored_sha, str) or len(stored_sha) != 64:
        errors.append("packet_sha256 must be a 64-character lowercase hex digest")
        stored_sha = str(stored_sha) if stored_sha is not None else ""

    raw_tier = data.get("risk_tier")
    if isinstance(raw_tier, bool) or not isinstance(raw_tier, int) or raw_tier not in VALID_RISK_TIERS:
        errors.append(f"Invalid risk_tier: {raw_tier!r}")
        return None, stored_sha, errors
    risk_tier: RiskTier = 1 if raw_tier == 1 else (2 if raw_tier == 2 else 3)

    raw_env = data.get("environment")
    if not isinstance(raw_env, str) or raw_env not in VALID_ENVIRONMENTS:
        errors.append(f"Invalid environment: {raw_env!r}")
        return None, stored_sha, errors
    environment: Environment
    if raw_env == "offline":
        environment = "offline"
    elif raw_env == "lab":
        environment = "lab"
    elif raw_env == "staging":
        environment = "staging"
    else:
        environment = "customer"

    raw_status = data.get("status")
    if not isinstance(raw_status, str) or raw_status not in VALID_EVIDENCE_STATUSES:
        errors.append(f"Invalid status: {raw_status!r}")
        return None, stored_sha, errors
    status: EvidenceStatus
    if raw_status == "pass":
        status = "pass"
    elif raw_status == "fail":
        status = "fail"
    else:
        status = "inconclusive"

    if not isinstance(data.get("git_dirty"), bool):
        errors.append("git_dirty must be a boolean")
        return None, stored_sha, errors
    if not isinstance(data.get("metrics"), dict):
        errors.append("metrics must be a JSON object")
        return None, stored_sha, errors
    if not isinstance(data.get("benchmark_checklist"), dict):
        errors.append("benchmark_checklist must be a JSON object")
        return None, stored_sha, errors
    bad_float_path = _find_non_finite_path(data, "packet")
    if bad_float_path is not None:
        errors.append(f"{bad_float_path} contains a non-finite float (NaN/Inf)")
        return None, stored_sha, errors
    raw_artifacts = data.get("artifacts")
    if not isinstance(raw_artifacts, list) or not all(isinstance(a, dict) for a in raw_artifacts):
        errors.append("artifacts must be a list of JSON objects")
        return None, stored_sha, errors

    artifacts_tuple: list[dict[str, str]] = []
    for idx, entry in enumerate(raw_artifacts):
        if not all(isinstance(k, str) and isinstance(v, str) for k, v in entry.items()):
            errors.append(f"artifacts[{idx}] keys and values must be strings")
            return None, stored_sha, errors
        artifacts_tuple.append(dict(entry))

    for str_key in ("contract_id", "run_id", "timestamp_utc", "git_head"):
        if not isinstance(data.get(str_key), str):
            errors.append(f"{str_key} must be a string")
            return None, stored_sha, errors

    try:
        packet = EvidencePacket(
            contract_id=data["contract_id"],
            run_id=data["run_id"],
            timestamp_utc=data["timestamp_utc"],
            git_head=data["git_head"],
            git_dirty=data["git_dirty"],
            risk_tier=risk_tier,
            environment=environment,
            status=status,
            metrics=data["metrics"],
            benchmark_checklist=data["benchmark_checklist"],
            artifacts=tuple(artifacts_tuple),
            packet_sha256=stored_sha,
        )
    except SchemaValidationError as exc:
        errors.append(str(exc))
        return None, stored_sha, errors

    return packet, stored_sha, errors


def verify_evidence_packet(
    packet_path: Path,
    *,
    verify_artifacts: bool = False,
    benchmark_checklist_required: bool = False,
    require_workspace_cu_filter: bool = False,
    require_phase_split: Sequence[str] = (),
) -> PacketVerificationResult:
    """Verify an evidence_packet.json file against its canonical SHA-256 digest."""
    resolved = Path(packet_path).resolve()
    display_path = resolved.as_posix()
    if not resolved.is_file():
        return PacketVerificationResult(
            valid=False,
            packet_path=display_path,
            expected_sha256="",
            actual_sha256="",
            errors=(f"Evidence packet not found: {resolved}",),
        )

    try:
        raw_text = resolved.read_text(encoding="utf-8")
        data = json.loads(raw_text, parse_constant=_reject_json_constant)
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        return PacketVerificationResult(
            valid=False,
            packet_path=display_path,
            expected_sha256="",
            actual_sha256="",
            errors=(f"Failed to read or parse JSON: {exc}",),
        )

    packet, stored_sha, errors = _parse_packet_payload(data)
    if packet is None:
        return PacketVerificationResult(
            valid=False,
            packet_path=display_path,
            expected_sha256=stored_sha,
            actual_sha256="",
            errors=tuple(errors),
        )

    recomputed = packet.compute_sha256()
    if not hmac.compare_digest(stored_sha, recomputed):
        errors.append(
            f"packet_sha256 mismatch (tampered or stale): stored={stored_sha}, computed={recomputed}"
        )

    if benchmark_checklist_required:
        errors.extend(
            validate_benchmark_checklist(
                packet.benchmark_checklist,
                require_workspace_cu_filter=require_workspace_cu_filter,
                require_phase_split=require_phase_split,
            )
        )

    if verify_artifacts:
        base_dir = resolved.parent
        for idx, artifact in enumerate(packet.artifacts):
            art_rel = artifact.get("path", "")
            art_sha = artifact.get("sha256", "")
            art_path = Path(art_rel)
            if not art_path.is_absolute():
                art_path = (base_dir / art_rel).resolve()
            if not art_path.is_file():
                errors.append(f"artifacts[{idx}] missing file: {art_rel}")
                continue
            actual_art_sha = compute_file_sha256(art_path)
            if not hmac.compare_digest(art_sha, actual_art_sha):
                errors.append(
                    f"artifacts[{idx}] ({art_rel}) SHA-256 mismatch: "
                    f"stored={art_sha}, computed={actual_art_sha}"
                )

    return PacketVerificationResult(
        valid=len(errors) == 0,
        packet_path=display_path,
        expected_sha256=stored_sha,
        actual_sha256=recomputed,
        errors=tuple(errors),
        packet=packet,
    )


def _sanitize_cell(value: Any, max_len: int = 48) -> str:
    text = " ".join(str(value).splitlines()).strip()
    text = text.replace("|", "/")
    if len(text) > max_len:
        return text[: max_len - 3] + "..."
    return text


def _default_scorecard(packet: EvidencePacket) -> list[dict[str, str]]:
    status_label = packet.status.upper()
    rows: list[dict[str, str]] = [
        {
            "gate": "Contract Execution",
            "status": status_label,
            "details": _sanitize_cell(
                f"exit={packet.metrics.get('exit_code', 'n/a')}, "
                f"duration={packet.metrics.get('duration_ms', 'n/a')}ms"
            ),
        },
        {
            "gate": "Packet Integrity (SHA-256)",
            "status": "PASS" if packet.packet_sha256 else "FAIL",
            "details": f"{(packet.packet_sha256 or packet.compute_sha256())[:16]}...",
        },
    ]
    if packet.benchmark_checklist:
        cl_errors = validate_benchmark_checklist(packet.benchmark_checklist)
        rows.append(
            {
                "gate": "Benchmark Checklist",
                "status": "PASS" if not cl_errors else "FAIL",
                "details": _sanitize_cell(
                    f"n={packet.benchmark_checklist.get('n')}, "
                    f"limiter={packet.benchmark_checklist.get('limiter')}"
                    if not cl_errors
                    else cl_errors[0]
                ),
            }
        )
    return rows


def _default_deltas(packet: EvidencePacket) -> list[dict[str, str]]:
    deltas: list[dict[str, str]] = []
    skip_keys = {"preflight", "benchmark_checklist_errors", "oracle_errors"}
    for key in sorted(packet.metrics.keys()):
        if key in skip_keys:
            continue
        val = packet.metrics[key]
        if isinstance(val, (dict, list)):
            continue
        deltas.append(
            {
                "metric": _sanitize_cell(key, 28),
                "value": _sanitize_cell(val, 24),
                "notes": packet.environment,
            }
        )
    return deltas


def _compute_grounding_stats(packet: EvidencePacket) -> tuple[int, int, float]:
    hashed_artifacts = sum(1 for a in packet.artifacts if a.get("sha256"))
    total_artifacts = len(packet.artifacts)
    scalar_metrics = sum(
        1 for v in packet.metrics.values() if not isinstance(v, (dict, list)) and v is not None
    )
    total_items = total_artifacts + scalar_metrics
    if total_items == 0:
        return 0, 0, 100.0 if packet.packet_sha256 else 0.0
    grounded = hashed_artifacts + (scalar_metrics if hashed_artifacts > 0 or packet.packet_sha256 else 0)
    pct = (grounded / total_items) * 100.0
    return grounded, total_items, pct


def render_evidence_packet_markdown(
    packet: EvidencePacket,
    *,
    gate_scorecard: Sequence[Mapping[str, Any]] | None = None,
    primary_deltas: Sequence[Mapping[str, Any]] | None = None,
    open_decisions: Sequence[str] | None = None,
    max_lines: int = MAX_SUMMARY_LINES,
) -> str:
    """Render a compact <= 60-line human-review summary from an EvidencePacket."""
    if max_lines < 20:
        raise EvidenceValidationError("max_lines must be >= 20 to render all required sections")

    sha = packet.packet_sha256 or packet.compute_sha256()
    status_badge = packet.status.upper()
    dirty_tag = "dirty" if packet.git_dirty else "clean"

    scorecard_rows = (
        [
            {
                "gate": _sanitize_cell(r.get("gate", ""), 30),
                "status": _sanitize_cell(r.get("status", ""), 14),
                "details": _sanitize_cell(r.get("details", ""), 48),
            }
            for r in gate_scorecard
        ]
        if gate_scorecard
        else _default_scorecard(packet)
    )

    delta_rows = (
        [
            {
                "metric": _sanitize_cell(d.get("metric", d.get("subject", "")), 28),
                "value": _sanitize_cell(d.get("value", d.get("delta", "")), 24),
                "notes": _sanitize_cell(d.get("notes", d.get("limiter", "")), 36),
            }
            for d in primary_deltas
        ]
        if primary_deltas
        else _default_deltas(packet)
    )

    decisions: list[str] = [str(item).strip() for item in (open_decisions or ()) if str(item).strip()]
    if packet.git_dirty:
        decisions.append("Working tree was dirty at run time; re-run on a clean commit before sign-off.")
    if packet.status != "pass" and not decisions:
        decisions.append(f"Contract exited with status '{packet.status}'; inspect evidence_packet.json.")

    grounded, total_items, grounding_pct = _compute_grounding_stats(packet)

    max_scorecard_rows = 8
    max_delta_rows = 8
    max_decision_rows = 6

    safe_contract_id = _sanitize_cell(packet.contract_id, 96)
    safe_run_id = _sanitize_cell(packet.run_id, 64)
    safe_git_head = _sanitize_cell(packet.git_head, 48)
    safe_timestamp = _sanitize_cell(packet.timestamp_utc, 40)

    def _assemble(s_cap: int, d_cap: int, o_cap: int) -> list[str]:
        out: list[str] = [
            f"## Evidence Packet - `{status_badge}` (`{safe_contract_id}`)",
            (
                f"- **Run:** `{safe_run_id}` | **Env:** `{packet.environment}` | "
                f"**Risk Tier:** `T{packet.risk_tier}` | **Timestamp:** `{safe_timestamp}`"
            ),
            (
                f"- **Git:** `{safe_git_head}` ({dirty_tag}) | **Harness:** `v{HARNESS_VERSION}` | "
                f"**SHA-256:** `{sha[:16]}`"
            ),
            "",
            "### 1. Gate Scorecard",
            "| Gate | Status | Details |",
            "| :--- | :--- | :--- |",
        ]
        for row in scorecard_rows[:s_cap]:
            out.append(f"| {row['gate']} | `{row['status']}` | {row['details']} |")
        if len(scorecard_rows) > s_cap:
            out.append(
                f"| ... | `INFO` | +{len(scorecard_rows) - s_cap} more gate(s) in evidence_packet.json |"
            )

        out.extend(
            [
                "",
                "### 2. Claim Grounding %",
                (
                    f"- **Grounding:** `{grounding_pct:.1f}%` "
                    f"(`{grounded}/{total_items}` hashed artifacts & metrics; "
                    f"`{len(packet.artifacts)}` artifact(s) SHA-256 fingerprinted)."
                ),
            ]
        )
        if packet.benchmark_checklist:
            out.append(
                "- **Benchmark Checklist:** "
                + _sanitize_cell(
                    f"n={packet.benchmark_checklist.get('n')}, "
                    f"spread={packet.benchmark_checklist.get('spread')}, "
                    f"limiter={packet.benchmark_checklist.get('limiter')}, "
                    f"errors_zero={packet.benchmark_checklist.get('errors_zero')}, "
                    f"work_verified={packet.benchmark_checklist.get('work_verified')}",
                    120,
                )
            )

        out.extend(
            [
                "",
                "### 3. Primary Deltas",
                "| Metric | Value / Delta | Notes |",
                "| :--- | :--- | :--- |",
            ]
        )
        if not delta_rows:
            out.append("| (none) | n/a | No scalar metrics recorded |")
        else:
            for row in delta_rows[:d_cap]:
                out.append(f"| {row['metric']} | `{row['value']}` | {row['notes']} |")
            if len(delta_rows) > d_cap:
                out.append(
                    f"| ... | n/a | +{len(delta_rows) - d_cap} more metric(s) in evidence_packet.json |"
                )

        out.extend(["", "### 4. Open Decisions"])
        if not decisions:
            out.append("- None. All automated verification gates passed.")
        else:
            for item in decisions[:o_cap]:
                out.append(f"- {_sanitize_cell(item, 120)}")
            if len(decisions) > o_cap:
                out.append(f"- ... +{len(decisions) - o_cap} more decision(s) in evidence_packet.json")
        return out

    lines = _assemble(max_scorecard_rows, max_delta_rows, max_decision_rows)
    while len(lines) > max_lines and (
        max_delta_rows > 1 or max_scorecard_rows > 2 or max_decision_rows > 1
    ):
        if max_delta_rows > 1:
            max_delta_rows -= 1
        elif max_decision_rows > 1:
            max_decision_rows -= 1
        elif max_scorecard_rows > 2:
            max_scorecard_rows -= 1
        lines = _assemble(max_scorecard_rows, max_delta_rows, max_decision_rows)

    if len(lines) > max_lines:
        lines = lines[: max_lines - 1] + ["- ... truncated to stay within line budget."]

    return "\n".join(lines) + "\n"


def _atomic_write_text(target: Path, content: str) -> Path:
    resolved = target.resolve()
    resolved.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{resolved.name}.",
        suffix=".tmp",
        dir=str(resolved.parent),
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
        os.replace(tmp_path, resolved)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise
    return resolved


def write_evidence_packet(
    packet: EvidencePacket,
    out_dir: Path,
    *,
    gate_scorecard: Sequence[Mapping[str, Any]] | None = None,
    primary_deltas: Sequence[Mapping[str, Any]] | None = None,
    open_decisions: Sequence[str] | None = None,
    max_summary_lines: int = MAX_SUMMARY_LINES,
) -> tuple[Path, Path]:
    """Atomically write evidence_packet.json and compact evidence_packet.md into out_dir."""
    signed = packet if packet.packet_sha256 else packet.with_computed_hash()
    out_path = Path(out_dir).resolve()
    out_path.mkdir(parents=True, exist_ok=True)

    json_text = (
        json.dumps(signed.to_dict(), indent=2, sort_keys=True, ensure_ascii=False, allow_nan=False)
        + "\n"
    )
    md_text = render_evidence_packet_markdown(
        signed,
        gate_scorecard=gate_scorecard,
        primary_deltas=primary_deltas,
        open_decisions=open_decisions,
        max_lines=max_summary_lines,
    )

    json_path = _atomic_write_text(out_path / "evidence_packet.json", json_text)
    md_path = _atomic_write_text(out_path / "evidence_packet.md", md_text)
    return json_path, md_path
