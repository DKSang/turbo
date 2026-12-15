"""Declarative Layer 3 verification contracts, atomic OS lockfiles, and safe runner."""

from __future__ import annotations

import ctypes
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import socket
import subprocess
import sys
import tempfile
import time
from typing import Any, Literal, Mapping, Sequence
import uuid

from harness.core.config import ConfigError, load_structured_file
from harness.core.layer3_verify.evidence_packet import (
    MAX_SUMMARY_LINES,
    build_evidence_packet,
    hash_artifact,
    utc_now_iso,
    validate_benchmark_checklist,
    write_evidence_packet,
)
from harness.core.layer3_verify.feature_map import FeatureMapValidationResult
from harness.core.schema import (
    VALID_EVIDENCE_STATUSES,
    VALID_RISK_TIERS,
    Environment,
    EvidencePacket,
    EvidenceStatus,
    HarnessConfig,
    RiskTier,
    normalize_posix_path,
)

ContractScope = Literal["offline", "live_lab", "staging", "prod"]
PreflightKind = Literal["path_exists", "env_set", "command"]

VALID_CONTRACT_SCOPES: frozenset[str] = frozenset({"offline", "live_lab", "staging", "prod"})
LIVE_SCOPES: frozenset[str] = frozenset({"live_lab", "staging", "prod"})
VALID_PREFLIGHT_KINDS: frozenset[str] = frozenset({"path_exists", "env_set", "command"})

DEFAULT_CONTRACTS_DIR_REL = Path("harness/project/verify_contracts")
DEFAULT_LOCK_DIR_NAME = "harness-locks"

_LOCK_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_STILL_ACTIVE = 259
_ERROR_ACCESS_DENIED = 5


class ContractError(ValueError):
    """Raised when a verification contract definition or dependency graph is invalid."""


class LiveExecutionRefusedError(PermissionError):
    """Raised when attempting to execute a live contract without explicit --allow-live."""


class LockContentionError(RuntimeError):
    """Raised when an exclusive lockfile is already held by another live process."""


class DirtyWorktreeError(RuntimeError):
    """Raised when --require-clean is set and the git working tree has uncommitted changes."""


def scope_to_environment(scope: ContractScope) -> Environment:
    """Map a contract execution scope to an EvidencePacket environment label."""
    if scope == "offline":
        return "offline"
    if scope == "live_lab":
        return "lab"
    if scope == "staging":
        return "staging"
    return "customer"


def default_lock_dir() -> Path:
    """Return the OS temp directory used for exclusive Layer 3 lockfiles."""
    return Path(tempfile.gettempdir()) / DEFAULT_LOCK_DIR_NAME


def is_pid_alive(pid: int) -> bool:
    """Return True if a process with the given PID is currently running."""
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return False
    if pid == os.getpid():
        return True

    if sys.platform == "win32":
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
        kernel32.GetExitCodeProcess.restype = ctypes.c_int
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int

        handle = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        if not handle:
            last_err = ctypes.get_last_error()
            return last_err == _ERROR_ACCESS_DENIED
        try:
            exit_code = ctypes.c_ulong(0)
            ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code))
            return bool(ok and exit_code.value == _STILL_ACTIVE)
        finally:
            kernel32.CloseHandle(handle)

    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _validate_lock_name(lock_name: str) -> str:
    cleaned = lock_name.strip()
    if not _LOCK_NAME_RE.match(cleaned):
        raise ContractError(
            f"Invalid exclusive_lock name {lock_name!r}; expected [A-Za-z0-9._-] without path separators"
        )
    return cleaned


class ExclusiveLock:
    """Atomic OS exclusive lockfile with stale-PID recovery and guaranteed release."""

    def __init__(
        self,
        lock_name: str,
        *,
        contract_id: str = "",
        lock_dir: Path | None = None,
        stale_corrupt_age_seconds: float = 5.0,
    ) -> None:
        self.lock_name = _validate_lock_name(lock_name)
        self.contract_id = contract_id
        self.lock_dir = Path(lock_dir).resolve() if lock_dir is not None else default_lock_dir()
        self.lock_path = self.lock_dir / f"{self.lock_name}.lock"
        self.stale_corrupt_age_seconds = stale_corrupt_age_seconds
        self.owner_pid = os.getpid()
        self.acquired = False
        self.recovered_stale_lock = False

    def _read_lock_metadata(self) -> dict[str, Any] | None:
        try:
            raw = self.lock_path.read_text(encoding="utf-8")
            parsed = json.loads(raw)
        except (OSError, json.JSONDecodeError):
            return None
        return parsed if isinstance(parsed, dict) else None

    def _is_existing_lock_stale(self, metadata: dict[str, Any] | None) -> bool:
        if metadata is not None:
            raw_pid = metadata.get("pid")
            if isinstance(raw_pid, int) and not isinstance(raw_pid, bool):
                return not is_pid_alive(raw_pid)
        try:
            age = time.time() - self.lock_path.stat().st_mtime
        except OSError:
            return True
        return age >= self.stale_corrupt_age_seconds

    def acquire(self) -> ExclusiveLock:
        """Atomically create the exclusive lockfile or raise LockContentionError."""
        self.lock_dir.mkdir(parents=True, exist_ok=True)
        payload = (
            json.dumps(
                {
                    "lock_name": self.lock_name,
                    "contract_id": self.contract_id,
                    "pid": self.owner_pid,
                    "acquired_at_utc": utc_now_iso(),
                    "host": socket.gethostname(),
                },
                sort_keys=True,
                indent=2,
            )
            + "\n"
        ).encode("utf-8")

        for attempt in range(2):
            try:
                fd = os.open(str(self.lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except FileExistsError:
                existing = self._read_lock_metadata()
                if attempt == 0 and self._is_existing_lock_stale(existing):
                    try:
                        self.lock_path.unlink()
                    except FileNotFoundError:
                        pass
                    except OSError as exc:
                        raise LockContentionError(
                            f"Failed to reclaim stale lock '{self.lock_name}' at {self.lock_path}: {exc}"
                        ) from exc
                    self.recovered_stale_lock = True
                    continue

                owner_pid = existing.get("pid", "unknown") if existing else "unknown"
                owner_contract = existing.get("contract_id", "unknown") if existing else "unknown"
                acquired_at = existing.get("acquired_at_utc", "unknown") if existing else "unknown"
                raise LockContentionError(
                    f"Exclusive lock '{self.lock_name}' is held by live PID {owner_pid} "
                    f"(contract='{owner_contract}', acquired={acquired_at}). "
                    f"Lockfile: {self.lock_path}"
                ) from None

            try:
                os.write(fd, payload)
            except Exception:
                os.close(fd)
                self.lock_path.unlink(missing_ok=True)
                raise
            else:
                os.close(fd)
                self.acquired = True
                return self

        raise LockContentionError(
            f"Exclusive lock '{self.lock_name}' could not be acquired after stale-lock retry."
        )

    def release(self) -> None:
        """Release the lockfile if and only if owned by this process."""
        if not self.acquired:
            return
        try:
            existing = self._read_lock_metadata()
            if existing is None or existing.get("pid") == self.owner_pid:
                self.lock_path.unlink(missing_ok=True)
        finally:
            self.acquired = False

    def __enter__(self) -> ExclusiveLock:
        return self.acquire()

    def __exit__(self, _exc_type: object, _exc_val: object, _exc_tb: object) -> None:
        self.release()


@dataclass(frozen=True)
class PreflightCheck:
    """Single preflight check evaluated before running a contract command."""

    kind: PreflightKind
    target: str
    description: str = ""

    def to_dict(self) -> dict[str, str]:
        return {
            "kind": self.kind,
            "target": self.target,
            "description": self.description,
        }


@dataclass(frozen=True)
class OracleSpec:
    """Declarative pass/fail oracle rules for a verification contract."""

    expected_exit_codes: tuple[int, ...] = (0,)
    verdict_values: tuple[str, ...] = ("pass", "fail", "inconclusive")
    stdout_must_contain: tuple[str, ...] = ()
    stdout_must_not_contain: tuple[str, ...] = ()
    metrics_json_path: str | None = None
    max_duration_seconds: float | None = None
    require_workspace_cu_filter: bool = False
    require_phase_split: tuple[str, ...] = ()
    description: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "expected_exit_codes": list(self.expected_exit_codes),
            "verdict_values": list(self.verdict_values),
            "stdout_must_contain": list(self.stdout_must_contain),
            "stdout_must_not_contain": list(self.stdout_must_not_contain),
            "metrics_json_path": self.metrics_json_path,
            "max_duration_seconds": self.max_duration_seconds,
            "require_workspace_cu_filter": self.require_workspace_cu_filter,
            "require_phase_split": list(self.require_phase_split),
            "description": self.description,
        }


@dataclass(frozen=True)
class VerifyContract:
    """Validated declarative Layer 3 verification contract."""

    id: str
    scope: ContractScope
    risk_tier: RiskTier = 2
    description: str = ""
    exclusive_lock: str | None = None
    required_env_scoped: dict[str, str] = field(default_factory=dict)
    preflight: tuple[PreflightCheck, ...] = ()
    command: tuple[str, ...] = ()
    oracle: OracleSpec = field(default_factory=OracleSpec)
    benchmark_checklist_required: bool = False
    required_before: tuple[str, ...] = ()
    spec_ref: str | None = None
    external_skill_ref: str | None = None
    timeout_seconds: float = 300.0
    source_path: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "scope": self.scope,
            "risk_tier": self.risk_tier,
            "description": self.description,
            "exclusive_lock": self.exclusive_lock,
            "required_env_scoped": dict(self.required_env_scoped),
            "preflight": [check.to_dict() for check in self.preflight],
            "command": list(self.command),
            "oracle": self.oracle.to_dict(),
            "benchmark_checklist_required": self.benchmark_checklist_required,
            "required_before": list(self.required_before),
            "spec_ref": self.spec_ref,
            "external_skill_ref": self.external_skill_ref,
            "timeout_seconds": self.timeout_seconds,
            "source_path": self.source_path,
        }


@dataclass(frozen=True)
class ContractExecutionResult:
    """Complete execution outcome and signed EvidencePacket for a single contract run."""

    contract_id: str
    run_id: str
    status: EvidenceStatus
    exit_code: int
    duration_ms: float
    packet: EvidencePacket
    packet_json_path: Path | None = None
    packet_md_path: Path | None = None
    recovered_stale_lock: bool = False
    oracle_errors: tuple[str, ...] = ()
    preflight_errors: tuple[str, ...] = ()
    benchmark_errors: tuple[str, ...] = ()

    @property
    def passed(self) -> bool:
        return self.status == "pass"

    def to_dict(self) -> dict[str, Any]:
        return {
            "contract_id": self.contract_id,
            "run_id": self.run_id,
            "status": self.status,
            "exit_code": self.exit_code,
            "duration_ms": self.duration_ms,
            "packet_sha256": self.packet.packet_sha256,
            "packet_json_path": str(self.packet_json_path) if self.packet_json_path else None,
            "packet_md_path": str(self.packet_md_path) if self.packet_md_path else None,
            "recovered_stale_lock": self.recovered_stale_lock,
            "oracle_errors": list(self.oracle_errors),
            "preflight_errors": list(self.preflight_errors),
            "benchmark_errors": list(self.benchmark_errors),
        }


def _parse_str_tuple(raw: Any, field_name: str, origin: str) -> tuple[str, ...]:
    if raw is None:
        return ()
    if isinstance(raw, str):
        cleaned = raw.strip()
        return (cleaned,) if cleaned else ()
    if not isinstance(raw, (list, tuple)):
        raise ContractError(f"{origin}: field '{field_name}' must be a list of strings")
    out: list[str] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, str) or not item.strip():
            raise ContractError(f"{origin}: field '{field_name}[{idx}]' must be a non-empty string")
        out.append(item.strip())
    return tuple(out)


def _unwrap_win_quotes(token: str) -> str:
    if len(token) >= 2 and token[0] == token[-1] and token[0] in ('"', "'"):
        return token[1:-1]
    return token


def _split_command_str(raw: str, origin: str) -> tuple[str, ...]:
    is_windows = os.name == "nt"
    try:
        parts = shlex.split(raw, posix=not is_windows)
    except ValueError as exc:
        raise ContractError(f"{origin}: invalid command quoting: {exc}") from exc
    if is_windows:
        parts = [_unwrap_win_quotes(tok) for tok in parts]
    return tuple(tok for tok in parts if tok)


def _parse_command(raw: Any, origin: str) -> tuple[str, ...]:
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            raise ContractError(f"{origin}: 'command' must be non-empty")
        parts = _split_command_str(stripped, origin)
        if not parts:
            raise ContractError(f"{origin}: 'command' parsed to empty argv")
        return parts
    if isinstance(raw, (list, tuple)) and raw:
        argv: list[str] = []
        for idx, item in enumerate(raw):
            if not isinstance(item, str) or not item:
                raise ContractError(f"{origin}: command[{idx}] must be a non-empty string")
            argv.append(item)
        return tuple(argv)
    raise ContractError(f"{origin}: 'command' must be a non-empty string or argv list")


def _parse_preflight(raw: Any, origin: str) -> tuple[PreflightCheck, ...]:
    if raw is None:
        return ()
    if not isinstance(raw, list):
        raise ContractError(f"{origin}: 'preflight' must be a list")
    checks: list[PreflightCheck] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            raise ContractError(f"{origin}: preflight[{idx}] must be a mapping")
        desc = str(item.get("description", "")).strip()
        if "kind" in item:
            raw_kind = item["kind"]
            if not isinstance(raw_kind, str) or raw_kind not in VALID_PREFLIGHT_KINDS:
                raise ContractError(
                    f"{origin}: preflight[{idx}].kind must be one of "
                    f"{sorted(VALID_PREFLIGHT_KINDS)}, got {raw_kind!r}"
                )
            raw_target = item.get("target")
            if not isinstance(raw_target, str) or not raw_target.strip():
                raise ContractError(f"{origin}: preflight[{idx}].target must be a non-empty string")
            kind: PreflightKind = (
                "path_exists"
                if raw_kind == "path_exists"
                else ("env_set" if raw_kind == "env_set" else "command")
            )
            checks.append(PreflightCheck(kind=kind, target=raw_target.strip(), description=desc))
            continue

        shorthand_hits = [k for k in ("path_exists", "env_set", "command") if k in item]
        if len(shorthand_hits) != 1:
            raise ContractError(
                f"{origin}: preflight[{idx}] must specify 'kind'+'target' or one of "
                "'path_exists', 'env_set', 'command'"
            )
        sh_key = shorthand_hits[0]
        sh_val = item[sh_key]
        if not isinstance(sh_val, str) or not sh_val.strip():
            raise ContractError(f"{origin}: preflight[{idx}].{sh_key} must be a non-empty string")
        sh_kind: PreflightKind = (
            "path_exists"
            if sh_key == "path_exists"
            else ("env_set" if sh_key == "env_set" else "command")
        )
        checks.append(PreflightCheck(kind=sh_kind, target=sh_val.strip(), description=desc))
    return tuple(checks)


def _parse_oracle(raw: Any, top_level: Mapping[str, Any], origin: str) -> OracleSpec:
    oracle_dict: dict[str, Any] = {}
    if raw is not None:
        if not isinstance(raw, dict):
            raise ContractError(f"{origin}: 'oracle' must be a mapping")
        oracle_dict = dict(raw)

    raw_codes = oracle_dict.get("expected_exit_codes", [0])
    if not isinstance(raw_codes, (list, tuple)) or not raw_codes:
        raise ContractError(f"{origin}: oracle.expected_exit_codes must be a non-empty list of ints")
    codes: list[int] = []
    for idx, code in enumerate(raw_codes):
        if isinstance(code, bool) or not isinstance(code, int):
            raise ContractError(f"{origin}: oracle.expected_exit_codes[{idx}] must be an integer")
        codes.append(code)

    raw_verdicts = oracle_dict.get(
        "verdict_values", top_level.get("verdict_values", ["pass", "fail", "inconclusive"])
    )
    verdicts = _parse_str_tuple(raw_verdicts, "oracle.verdict_values", origin)
    if not verdicts or any(v not in VALID_EVIDENCE_STATUSES for v in verdicts):
        raise ContractError(
            f"{origin}: oracle.verdict_values must be a subset of {sorted(VALID_EVIDENCE_STATUSES)}"
        )

    raw_max_dur = oracle_dict.get("max_duration_seconds")
    max_dur: float | None = None
    if raw_max_dur is not None:
        if isinstance(raw_max_dur, bool) or not isinstance(raw_max_dur, (int, float)) or raw_max_dur <= 0:
            raise ContractError(f"{origin}: oracle.max_duration_seconds must be a positive number")
        max_dur = float(raw_max_dur)

    raw_metrics_path = oracle_dict.get("metrics_json_path")
    if raw_metrics_path is not None and (not isinstance(raw_metrics_path, str) or not raw_metrics_path.strip()):
        raise ContractError(f"{origin}: oracle.metrics_json_path must be a non-empty string")

    req_cu = oracle_dict.get(
        "require_workspace_cu_filter", top_level.get("require_workspace_cu_filter", False)
    )
    if not isinstance(req_cu, bool):
        raise ContractError(f"{origin}: require_workspace_cu_filter must be a boolean")

    req_phases = _parse_str_tuple(
        oracle_dict.get("require_phase_split", top_level.get("require_phase_split")),
        "require_phase_split",
        origin,
    )

    return OracleSpec(
        expected_exit_codes=tuple(codes),
        verdict_values=verdicts,
        stdout_must_contain=_parse_str_tuple(
            oracle_dict.get("stdout_must_contain"), "oracle.stdout_must_contain", origin
        ),
        stdout_must_not_contain=_parse_str_tuple(
            oracle_dict.get("stdout_must_not_contain"), "oracle.stdout_must_not_contain", origin
        ),
        metrics_json_path=raw_metrics_path.strip() if isinstance(raw_metrics_path, str) else None,
        max_duration_seconds=max_dur,
        require_workspace_cu_filter=req_cu,
        require_phase_split=req_phases,
        description=str(oracle_dict.get("description", "")).strip(),
    )


def _normalize_skill_path(raw: str) -> str:
    norm = normalize_posix_path(raw.strip())
    if os.name == "nt":
        norm = norm.lower()
    return norm


def _derive_skill_roots(
    approved_external_skills: Sequence[str],
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    approved_norm = tuple(
        dict.fromkeys(
            norm for item in approved_external_skills if (norm := _normalize_skill_path(item))
        )
    )
    roots: list[str] = []
    for item in approved_norm:
        parent = PurePosixPath(item).parent.as_posix()
        if parent not in ("", ".", "/") and parent not in roots:
            roots.append(parent)
    return approved_norm, tuple(roots)


def _assert_token_allowed_under_skill_roots(
    raw_token: str,
    field_label: str,
    origin: str,
    approved_norm: tuple[str, ...],
    skill_roots: tuple[str, ...],
) -> None:
    if not skill_roots:
        return
    candidates = [raw_token]
    if "=" in raw_token:
        candidates.append(raw_token.split("=", 1)[1])
    for candidate in candidates:
        stripped = _unwrap_win_quotes(candidate.strip())
        norm = _normalize_skill_path(stripped)
        if not norm:
            continue
        for root in skill_roots:
            if norm == root or norm.startswith(f"{root}/"):
                rel = norm
            elif f"/{root}/" in norm:
                rel = norm[norm.find(f"/{root}/") + 1 :]
            elif norm.endswith(f"/{root}"):
                rel = norm[norm.rfind(f"/{root}") + 1 :]
            else:
                continue
            if not any(rel == app or rel.startswith(f"{app}/") for app in approved_norm):
                raise ContractError(
                    f"{origin}: {field_label} references unapproved skill path {raw_token!r}; "
                    f"allowed skill prefixes: {list(approved_norm)}"
                )


def parse_contract_dict(
    data: Mapping[str, Any],
    *,
    origin: str = "<contract>",
    approved_external_skills: Sequence[str] | None = None,
) -> VerifyContract:
    """Validate and parse a raw contract dictionary into a typed VerifyContract."""
    raw_id = data.get("id")
    if not isinstance(raw_id, str) or not raw_id.strip():
        raise ContractError(f"{origin}: missing required non-empty string 'id'")
    contract_id = raw_id.strip()

    raw_scope = data.get("scope")
    if not isinstance(raw_scope, str) or raw_scope not in VALID_CONTRACT_SCOPES:
        raise ContractError(
            f"{origin}: invalid scope {raw_scope!r}; expected one of {sorted(VALID_CONTRACT_SCOPES)}"
        )
    scope: ContractScope
    if raw_scope == "offline":
        scope = "offline"
    elif raw_scope == "live_lab":
        scope = "live_lab"
    elif raw_scope == "staging":
        scope = "staging"
    else:
        scope = "prod"

    raw_tier = data.get("risk_tier", 2)
    if isinstance(raw_tier, bool) or not isinstance(raw_tier, int) or raw_tier not in VALID_RISK_TIERS:
        raise ContractError(f"{origin}: invalid risk_tier {raw_tier!r} (expected 1, 2, or 3)")
    risk_tier: RiskTier = 1 if raw_tier == 1 else (2 if raw_tier == 2 else 3)

    raw_lock = data.get("exclusive_lock")
    exclusive_lock: str | None = None
    if raw_lock is not None:
        if not isinstance(raw_lock, str):
            raise ContractError(f"{origin}: 'exclusive_lock' must be a string or null")
        if raw_lock.strip():
            exclusive_lock = _validate_lock_name(raw_lock)

    raw_env = data.get("required_env_scoped")
    env_scoped: dict[str, str] = {}
    if raw_env is not None:
        if not isinstance(raw_env, dict):
            raise ContractError(f"{origin}: 'required_env_scoped' must be a mapping")
        for key, val in raw_env.items():
            if not isinstance(key, str) or not key.strip():
                raise ContractError(f"{origin}: required_env_scoped keys must be non-empty strings")
            if val is None:
                raise ContractError(f"{origin}: required_env_scoped[{key!r}] must not be null")
            env_scoped[key.strip()] = str(val)

    raw_bench = data.get("benchmark_checklist_required", False)
    if not isinstance(raw_bench, bool):
        raise ContractError(f"{origin}: 'benchmark_checklist_required' must be a boolean")

    raw_timeout = data.get("timeout_seconds", 300.0)
    if isinstance(raw_timeout, bool) or not isinstance(raw_timeout, (int, float)) or raw_timeout <= 0:
        raise ContractError(f"{origin}: 'timeout_seconds' must be a positive number")

    raw_spec_ref = data.get("spec_ref")
    if raw_spec_ref is not None and not isinstance(raw_spec_ref, str):
        raise ContractError(f"{origin}: 'spec_ref' must be a string or null")
    spec_ref = (
        raw_spec_ref.strip() if isinstance(raw_spec_ref, str) and raw_spec_ref.strip() else None
    )

    raw_ext_skill = data.get("external_skill_ref")
    ext_skill: str | None = None
    if raw_ext_skill is not None:
        if not isinstance(raw_ext_skill, str) or not raw_ext_skill.strip():
            raise ContractError(f"{origin}: 'external_skill_ref' must be a non-empty string or null")
        ext_skill = normalize_posix_path(raw_ext_skill.strip())

    preflight = _parse_preflight(data.get("preflight"), origin)
    command = _parse_command(data.get("command"), origin)

    if approved_external_skills is not None:
        approved_norm, skill_roots = _derive_skill_roots(approved_external_skills)
        if ext_skill is not None and _normalize_skill_path(ext_skill) not in approved_norm:
            raise ContractError(
                f"{origin}: external_skill_ref '{ext_skill}' is not in layer3_verify.approved_external_skills"
            )
        if spec_ref is not None:
            _assert_token_allowed_under_skill_roots(
                spec_ref, "spec_ref", origin, approved_norm, skill_roots
            )
        for idx, check in enumerate(preflight):
            if check.kind == "path_exists":
                _assert_token_allowed_under_skill_roots(
                    check.target, f"preflight[{idx}].target", origin, approved_norm, skill_roots
                )
            elif check.kind == "command":
                for tok in _split_command_str(check.target, origin):
                    _assert_token_allowed_under_skill_roots(
                        tok, f"preflight[{idx}].target", origin, approved_norm, skill_roots
                    )
        for idx, tok in enumerate(command):
            _assert_token_allowed_under_skill_roots(
                tok, f"command[{idx}]", origin, approved_norm, skill_roots
            )

    return VerifyContract(
        id=contract_id,
        scope=scope,
        risk_tier=risk_tier,
        description=str(data.get("description", "")).strip(),
        exclusive_lock=exclusive_lock,
        required_env_scoped=env_scoped,
        preflight=preflight,
        command=command,
        oracle=_parse_oracle(data.get("oracle"), data, origin),
        benchmark_checklist_required=raw_bench,
        required_before=_parse_str_tuple(data.get("required_before"), "required_before", origin),
        spec_ref=spec_ref,
        external_skill_ref=ext_skill,
        timeout_seconds=float(raw_timeout),
        source_path=origin,
    )


def load_contract_file(
    path: Path,
    *,
    repo_root: Path | None = None,
    approved_external_skills: Sequence[str] | None = None,
    force_stdlib_yaml: bool = False,
) -> VerifyContract:
    """Load and validate a single verification contract YAML/JSON file."""
    resolved = Path(path).resolve()
    origin = normalize_posix_path(resolved, repo_root) if repo_root is not None else resolved.as_posix()
    try:
        raw = load_structured_file(resolved, force_stdlib_yaml=force_stdlib_yaml)
    except ConfigError as exc:
        raise ContractError(str(exc)) from exc
    return parse_contract_dict(
        raw,
        origin=origin,
        approved_external_skills=approved_external_skills,
    )


def load_contracts(
    repo_root: Path,
    *,
    config: HarnessConfig | None = None,
    contracts_dir: Path | None = None,
    validate_links: bool = True,
    force_stdlib_yaml: bool = False,
) -> dict[str, VerifyContract]:
    """Load all declarative verification contracts from contracts_dir."""
    root = Path(repo_root).resolve()
    layer3_cfg = config.layer3_verify if config is not None else {}

    approved_skills: Sequence[str] | None = None
    if isinstance(layer3_cfg, dict) and "approved_external_skills" in layer3_cfg:
        raw_approved = layer3_cfg["approved_external_skills"]
        if isinstance(raw_approved, (list, tuple)) and all(isinstance(x, str) for x in raw_approved):
            approved_skills = tuple(raw_approved)

    if contracts_dir is not None:
        resolved_dir = (
            contracts_dir if contracts_dir.is_absolute() else root / contracts_dir
        ).resolve()
    else:
        rel_dir = layer3_cfg.get("contracts_dir", DEFAULT_CONTRACTS_DIR_REL.as_posix())
        resolved_dir = (root / str(rel_dir)).resolve()

    if not resolved_dir.is_dir():
        raise ContractError(f"Verification contracts directory not found: {resolved_dir}")

    contract_files = sorted(
        p
        for p in resolved_dir.iterdir()
        if p.is_file() and p.suffix.lower() in (".yaml", ".yml", ".json")
    )
    if not contract_files:
        raise ContractError(f"No verification contract files found in {resolved_dir}")

    contracts: dict[str, VerifyContract] = {}
    for file_path in contract_files:
        contract = load_contract_file(
            file_path,
            repo_root=root,
            approved_external_skills=approved_skills,
            force_stdlib_yaml=force_stdlib_yaml,
        )
        if contract.id in contracts:
            raise ContractError(
                f"Duplicate verification contract id '{contract.id}' in "
                f"{contracts[contract.id].source_path} and {contract.source_path}"
            )
        contracts[contract.id] = contract

    if validate_links:
        for contract in contracts.values():
            for dep_target in contract.required_before:
                if dep_target == contract.id:
                    raise ContractError(
                        f"Contract '{contract.id}' cannot list itself in required_before"
                    )
                if dep_target not in contracts:
                    raise ContractError(
                        f"Contract '{contract.id}' lists unknown contract '{dep_target}' in required_before"
                    )
        order_contracts(contracts)

    return contracts


def order_contracts(
    contracts: Mapping[str, VerifyContract],
    selected_ids: Sequence[str] | None = None,
) -> list[VerifyContract]:
    """Return contracts ordered so every `required_before` prerequisite executes first."""
    subset = (
        list(dict.fromkeys(selected_ids)) if selected_ids is not None else sorted(contracts.keys())
    )
    subset_set = set(subset)
    for cid in subset:
        if cid not in contracts:
            raise ContractError(f"Unknown verification contract id: '{cid}'")

    adjacency: dict[str, list[str]] = {cid: [] for cid in subset}
    indegree: dict[str, int] = {cid: 0 for cid in subset}

    for cid in subset:
        for after_id in contracts[cid].required_before:
            if after_id in subset_set:
                adjacency[cid].append(after_id)
                indegree[after_id] += 1

    ready = sorted(cid for cid, deg in indegree.items() if deg == 0)
    ordered_ids: list[str] = []
    while ready:
        current = ready.pop(0)
        ordered_ids.append(current)
        for nxt in sorted(adjacency[current]):
            indegree[nxt] -= 1
            if indegree[nxt] == 0:
                ready.append(nxt)
        ready.sort()

    if len(ordered_ids) != len(subset):
        raise ContractError("Cyclic 'required_before' relationship detected among verification contracts")

    return [contracts[cid] for cid in ordered_ids]


def collect_git_state(repo_root: Path) -> tuple[str, bool]:
    """Return (short_head_sha, is_dirty) using git, degrading cleanly outside git repos."""
    root = Path(repo_root).resolve()
    try:
        head_proc = subprocess.run(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=str(root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5.0,
            check=False,
        )
    except OSError:
        return "unknown", False

    if head_proc.returncode != 0:
        return "unknown", False
    head_sha = head_proc.stdout.strip() or "unknown"

    try:
        status_proc = subprocess.run(
            ["git", "status", "--porcelain"],
            cwd=str(root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5.0,
            check=False,
        )
    except OSError:
        return head_sha, False
    is_dirty = bool(status_proc.stdout.strip()) if status_proc.returncode == 0 else False
    return head_sha, is_dirty


def _resolve_argv(argv: Sequence[str]) -> list[str]:
    resolved = list(argv)
    if resolved and resolved[0] in ("python", "python3"):
        resolved[0] = sys.executable
    return resolved


def _build_child_env(contract: VerifyContract) -> dict[str, str]:
    child_env = os.environ.copy()
    child_env["PYTHONUTF8"] = "1"
    child_env["PYTHONIOENCODING"] = "utf-8"
    for key, val in contract.required_env_scoped.items():
        child_env[key] = val
    return child_env


def _run_preflight(
    contract: VerifyContract,
    repo_root: Path,
    child_env: Mapping[str, str],
) -> list[str]:
    errors: list[str] = []
    for check in contract.preflight:
        if check.kind == "path_exists":
            candidate = (repo_root / check.target).resolve()
            if not candidate.exists():
                errors.append(f"Preflight path missing: '{check.target}'")
        elif check.kind == "env_set":
            if not child_env.get(check.target):
                errors.append(f"Preflight env var unset or empty: '{check.target}'")
        elif check.kind == "command":
            argv = _resolve_argv(_split_command_str(check.target, contract.source_path or contract.id))
            try:
                proc = subprocess.run(
                    argv,
                    cwd=str(repo_root),
                    env=dict(child_env),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=min(contract.timeout_seconds, 60.0),
                    check=False,
                )
            except (OSError, subprocess.TimeoutExpired) as exc:
                errors.append(f"Preflight command failed ({check.target}): {exc}")
                continue
            if proc.returncode != 0:
                errors.append(
                    f"Preflight command exited {proc.returncode}: {check.target}"
                )
    return errors


def _load_optional_metrics_payload(
    metrics_json_path: str | None,
    repo_root: Path,
    out_dir: Path | None,
) -> tuple[dict[str, Any] | None, str | None]:
    if not metrics_json_path:
        return None, None
    rendered = metrics_json_path
    if out_dir is not None and "{out_dir}" in rendered:
        rendered = rendered.replace("{out_dir}", str(out_dir))
    candidate = Path(rendered)
    if not candidate.is_absolute():
        if out_dir is not None and (out_dir / candidate).is_file():
            candidate = (out_dir / candidate).resolve()
        else:
            candidate = (repo_root / candidate).resolve()
    if not candidate.is_file():
        return None, f"Expected oracle metrics_json_path not found: '{metrics_json_path}'"
    try:
        payload = json.loads(candidate.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return None, f"Failed to parse oracle metrics JSON '{metrics_json_path}': {exc}"
    if not isinstance(payload, dict):
        return None, f"Oracle metrics JSON '{metrics_json_path}' must contain a top-level object"
    return payload, None


def execute_contract(
    contract: VerifyContract,
    repo_root: Path,
    *,
    allow_live: bool = False,
    require_clean: bool = False,
    out_dir: Path | None = None,
    lock_dir: Path | None = None,
    run_id: str | None = None,
    feature_map_result: FeatureMapValidationResult | None = None,
) -> ContractExecutionResult:
    """Safely execute a single VerifyContract and emit its SHA-256 EvidencePacket."""
    root = Path(repo_root).resolve()

    if contract.scope in LIVE_SCOPES and not allow_live:
        raise LiveExecutionRefusedError(
            f"Refusing to execute '{contract.id}' (scope='{contract.scope}') without --allow-live."
        )

    git_head, git_dirty = collect_git_state(root)
    if require_clean and git_dirty:
        raise DirtyWorktreeError(
            f"Refusing to execute '{contract.id}' with --require-clean on a dirty git working tree."
        )

    effective_run_id = run_id or (
        f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:8]}"
    )

    lock: ExclusiveLock | None = None
    if contract.exclusive_lock:
        lock = ExclusiveLock(
            contract.exclusive_lock,
            contract_id=contract.id,
            lock_dir=lock_dir,
        )
        lock.acquire()

    recovered_stale = lock.recovered_stale_lock if lock is not None else False
    started = time.perf_counter()
    stdout_text = ""
    stderr_text = ""
    child_exit = 0
    preflight_errors: list[str] = []
    oracle_errors: list[str] = []
    benchmark_errors: list[str] = []
    metrics_payload: dict[str, Any] | None = None
    timed_out = False

    try:
        child_env = _build_child_env(contract)
        preflight_errors = _run_preflight(contract, root, child_env)

        if preflight_errors:
            child_exit = 1
        else:
            argv = _resolve_argv(contract.command)
            try:
                proc = subprocess.run(
                    argv,
                    cwd=str(root),
                    env=child_env,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=contract.timeout_seconds,
                    check=False,
                )
                stdout_text = proc.stdout
                stderr_text = proc.stderr
                child_exit = proc.returncode
            except subprocess.TimeoutExpired as exc:
                timed_out = True
                child_exit = 124
                if isinstance(exc.stdout, str):
                    stdout_text = exc.stdout
                elif isinstance(exc.stdout, bytes):
                    stdout_text = exc.stdout.decode("utf-8", errors="replace")
                if isinstance(exc.stderr, str):
                    stderr_text = exc.stderr
                elif isinstance(exc.stderr, bytes):
                    stderr_text = exc.stderr.decode("utf-8", errors="replace")
                oracle_errors.append(
                    f"Command timed out after {contract.timeout_seconds:.1f}s"
                )
            except OSError as exc:
                child_exit = 127
                oracle_errors.append(f"Failed to launch command {argv[0]!r}: {exc}")
    finally:
        if lock is not None:
            lock.release()

    duration_ms = round((time.perf_counter() - started) * 1000.0, 2)

    if not preflight_errors and not timed_out:
        if child_exit not in contract.oracle.expected_exit_codes:
            oracle_errors.append(
                f"Exit code {child_exit} not in expected {list(contract.oracle.expected_exit_codes)}"
            )
        for expected_substr in contract.oracle.stdout_must_contain:
            if expected_substr not in stdout_text:
                oracle_errors.append(f"stdout missing required text: {expected_substr!r}")
        for forbidden_substr in contract.oracle.stdout_must_not_contain:
            if forbidden_substr in stdout_text:
                oracle_errors.append(f"stdout contained forbidden text: {forbidden_substr!r}")
        if (
            contract.oracle.max_duration_seconds is not None
            and (duration_ms / 1000.0) > contract.oracle.max_duration_seconds
        ):
            oracle_errors.append(
                f"Duration {duration_ms / 1000.0:.2f}s exceeded max_duration_seconds="
                f"{contract.oracle.max_duration_seconds:.2f}s"
            )

        metrics_payload, metrics_err = _load_optional_metrics_payload(
            contract.oracle.metrics_json_path,
            root,
            out_dir,
        )
        if metrics_err is not None:
            oracle_errors.append(metrics_err)

    checklist: dict[str, Any] = {}
    extra_metrics: dict[str, Any] = {}
    declared_verdict: str | None = None
    primary_deltas: list[Mapping[str, Any]] = []
    open_decisions: list[str] = []

    if metrics_payload is not None:
        if isinstance(metrics_payload.get("metrics"), dict):
            extra_metrics.update(metrics_payload["metrics"])
        if isinstance(metrics_payload.get("benchmark_checklist"), dict):
            checklist.update(metrics_payload["benchmark_checklist"])
        if isinstance(metrics_payload.get("verdict"), str):
            declared_verdict = metrics_payload["verdict"].strip().lower()
        elif isinstance(metrics_payload.get("status"), str):
            declared_verdict = metrics_payload["status"].strip().lower()
        raw_deltas = metrics_payload.get("primary_deltas")
        if isinstance(raw_deltas, list):
            primary_deltas = [d for d in raw_deltas if isinstance(d, dict)]
        raw_decisions = metrics_payload.get("open_decisions")
        if isinstance(raw_decisions, list):
            open_decisions = [str(item) for item in raw_decisions if str(item).strip()]

    if contract.benchmark_checklist_required:
        benchmark_errors = validate_benchmark_checklist(
            checklist,
            require_workspace_cu_filter=contract.oracle.require_workspace_cu_filter,
            require_phase_split=contract.oracle.require_phase_split,
        )

    status: EvidenceStatus
    if preflight_errors or oracle_errors or benchmark_errors:
        status = "fail"
    elif declared_verdict is not None:
        if declared_verdict not in contract.oracle.verdict_values:
            oracle_errors.append(
                f"Declared verdict {declared_verdict!r} not in allowed {list(contract.oracle.verdict_values)}"
            )
            status = "fail"
        elif declared_verdict == "pass":
            status = "pass"
        elif declared_verdict == "inconclusive":
            status = "inconclusive"
        else:
            status = "fail"
    else:
        status = "pass"

    metrics: dict[str, Any] = {
        "exit_code": child_exit,
        "duration_ms": duration_ms,
        "scope": contract.scope,
        "preflight_passed": len(preflight_errors) == 0,
        **extra_metrics,
    }
    if recovered_stale:
        metrics["recovered_stale_lock"] = True
    if preflight_errors:
        metrics["preflight_errors"] = preflight_errors
    if oracle_errors:
        metrics["oracle_errors"] = oracle_errors
    if benchmark_errors:
        metrics["benchmark_checklist_errors"] = benchmark_errors

    artifacts: list[dict[str, str]] = []
    resolved_out: Path | None = Path(out_dir).resolve() if out_dir is not None else None
    if resolved_out is not None:
        resolved_out.mkdir(parents=True, exist_ok=True)
        stdout_log = resolved_out / "stdout.log"
        stderr_log = resolved_out / "stderr.log"
        stdout_log.write_text(stdout_text, encoding="utf-8", newline="\n")
        stderr_log.write_text(stderr_text, encoding="utf-8", newline="\n")
        artifacts.append(hash_artifact(stdout_log, name="stdout.log", base_dir=resolved_out))
        artifacts.append(hash_artifact(stderr_log, name="stderr.log", base_dir=resolved_out))

    packet = build_evidence_packet(
        contract_id=contract.id,
        run_id=effective_run_id,
        git_head=git_head,
        git_dirty=git_dirty,
        risk_tier=contract.risk_tier,
        environment=scope_to_environment(contract.scope),
        status=status,
        metrics=metrics,
        benchmark_checklist=checklist,
        benchmark_checklist_required=False,
        artifacts=artifacts,
    )

    scorecard: list[dict[str, str]] = [
        {
            "gate": "Preflight",
            "status": "PASS" if not preflight_errors else "FAIL",
            "details": (
                f"{len(contract.preflight)} check(s) passed"
                if not preflight_errors
                else preflight_errors[0]
            ),
        },
        {
            "gate": "Command & Oracle",
            "status": "PASS" if (not preflight_errors and not oracle_errors) else "FAIL",
            "details": (
                f"exit={child_exit}, duration={duration_ms:.1f}ms"
                if not oracle_errors
                else oracle_errors[0]
            ),
        },
    ]
    if contract.benchmark_checklist_required or checklist:
        scorecard.append(
            {
                "gate": "Benchmark Checklist",
                "status": "PASS" if not benchmark_errors else "FAIL",
                "details": (
                    f"n={checklist.get('n')}, limiter={checklist.get('limiter')}"
                    if not benchmark_errors
                    else benchmark_errors[0]
                ),
            }
        )
    if feature_map_result is not None:
        scorecard.append(
            {
                "gate": "Feature Map Audit",
                "status": "PASS" if feature_map_result.valid else "FAIL",
                "details": (
                    f"{feature_map_result.feature_count} features, 0 broken paths"
                    if feature_map_result.valid
                    else f"{len(feature_map_result.issues)} issue(s)"
                ),
            }
        )
    scorecard.append(
        {
            "gate": "Evidence SHA-256",
            "status": "PASS",
            "details": f"{packet.packet_sha256[:16]}... ({len(artifacts)} artifact(s))",
        }
    )

    if preflight_errors:
        open_decisions.extend(preflight_errors)
    if oracle_errors:
        open_decisions.extend(oracle_errors)
    if benchmark_errors:
        open_decisions.extend(benchmark_errors)

    packet_json_path: Path | None = None
    packet_md_path: Path | None = None
    if resolved_out is not None:
        packet_json_path, packet_md_path = write_evidence_packet(
            packet,
            resolved_out,
            gate_scorecard=scorecard,
            primary_deltas=primary_deltas or None,
            open_decisions=open_decisions or None,
            max_summary_lines=MAX_SUMMARY_LINES,
        )

    return ContractExecutionResult(
        contract_id=contract.id,
        run_id=effective_run_id,
        status=status,
        exit_code=child_exit,
        duration_ms=duration_ms,
        packet=packet,
        packet_json_path=packet_json_path,
        packet_md_path=packet_md_path,
        recovered_stale_lock=recovered_stale,
        oracle_errors=tuple(oracle_errors),
        preflight_errors=tuple(preflight_errors),
        benchmark_errors=tuple(benchmark_errors),
    )


def record_blocked_contract(
    contract: VerifyContract,
    repo_root: Path,
    *,
    blocked_by: Sequence[str],
    out_dir: Path | None = None,
    run_id: str | None = None,
    feature_map_result: FeatureMapValidationResult | None = None,
) -> ContractExecutionResult:
    """Record a failed EvidencePacket for a contract skipped due to a failed prerequisite."""
    root = Path(repo_root).resolve()
    git_head, git_dirty = collect_git_state(root)
    effective_run_id = run_id or (
        f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:8]}"
    )
    block_msg = f"Blocked by failed prerequisite contract(s): {', '.join(blocked_by)}"
    metrics: dict[str, Any] = {
        "exit_code": 1,
        "duration_ms": 0.0,
        "scope": contract.scope,
        "preflight_passed": False,
        "blocked_by": list(blocked_by),
        "preflight_errors": [block_msg],
    }

    packet = build_evidence_packet(
        contract_id=contract.id,
        run_id=effective_run_id,
        git_head=git_head,
        git_dirty=git_dirty,
        risk_tier=contract.risk_tier,
        environment=scope_to_environment(contract.scope),
        status="fail",
        metrics=metrics,
    )

    scorecard: list[dict[str, str]] = [
        {
            "gate": "Prerequisite Contract",
            "status": "FAIL",
            "details": block_msg,
        },
        {
            "gate": "Command & Oracle",
            "status": "FAIL",
            "details": "Skipped (prerequisite contract failed)",
        },
    ]
    if feature_map_result is not None:
        scorecard.append(
            {
                "gate": "Feature Map Audit",
                "status": "PASS" if feature_map_result.valid else "FAIL",
                "details": (
                    f"{feature_map_result.feature_count} features, 0 broken paths"
                    if feature_map_result.valid
                    else f"{len(feature_map_result.issues)} issue(s)"
                ),
            }
        )
    scorecard.append(
        {
            "gate": "Evidence SHA-256",
            "status": "PASS",
            "details": f"{packet.packet_sha256[:16]}... (0 artifact(s))",
        }
    )

    packet_json_path: Path | None = None
    packet_md_path: Path | None = None
    if out_dir is not None:
        packet_json_path, packet_md_path = write_evidence_packet(
            packet,
            Path(out_dir).resolve(),
            gate_scorecard=scorecard,
            open_decisions=[block_msg],
            max_summary_lines=MAX_SUMMARY_LINES,
        )

    return ContractExecutionResult(
        contract_id=contract.id,
        run_id=effective_run_id,
        status="fail",
        exit_code=1,
        duration_ms=0.0,
        packet=packet,
        packet_json_path=packet_json_path,
        packet_md_path=packet_md_path,
        preflight_errors=(block_msg,),
    )
