"""Shared external-tool adapter primitives for Layer 2 static checks."""

from __future__ import annotations

import importlib.util
import json
import os
import shlex
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from harness.core.schema import (
    CheckContext,
    Finding,
    HarnessConfig,
    Layer,
    Scope,
    Severity,
    normalize_posix_path,
)


def enabled_layer2_section(config: HarnessConfig, key: str) -> Any:
    """Return layer2_static[key] when present and not disabled, else None."""
    sec = config.layer2_static.get(key)
    if not isinstance(sec, Mapping) or sec.get("enabled") is False:
        return None
    return sec

DEFAULT_MAX_FINDINGS_PER_RULE = 5
DEFAULT_TIMEOUT_SECONDS = 120.0

_WIN_BIN_SUFFIXES: tuple[str, ...] = ("", ".exe", ".cmd", ".bat")
_NODE_BIN_SUFFIXES: tuple[str, ...] = ("", ".cmd", ".exe", ".bat") if os.name == "nt" else ("",)
_PYTHON_LAUNCHERS: frozenset[str] = frozenset(
    {"python", "python3", "python.exe", "python3.exe", "py", "py.exe"}
)
_NODE_RUNNERS: frozenset[str] = frozenset({"npx", "pnpm", "yarn", "bunx"})
_SEVERITY_RANK: dict[Severity, int] = {"error": 0, "warn": 1, "info": 2}


@dataclass(frozen=True)
class ToolCommand:
    """Resolved executable invocation and discovery source."""

    argv: tuple[str, ...]
    source: str


@dataclass(frozen=True)
class SubprocessOutcome:
    """Normalized subprocess execution result for external tool adapters."""

    argv: tuple[str, ...]
    returncode: int | None
    stdout: str
    stderr: str
    timed_out: bool = False
    os_error: str | None = None


def _candidate_names(binary: str, suffixes: Sequence[str]) -> tuple[str, ...]:
    if "." in Path(binary).name:
        return (binary,)
    return tuple(f"{binary}{suffix}" for suffix in suffixes)


def _find_in_dir(directory: Path, binary: str, suffixes: Sequence[str]) -> Path | None:
    if not directory.is_dir():
        return None
    for name in _candidate_names(binary, suffixes):
        candidate = directory / name
        if candidate.is_file():
            return candidate
    return None


def _python_module_available(module_name: str) -> bool:
    top_level = module_name.split(".", 1)[0]
    try:
        return importlib.util.find_spec(top_level) is not None
    except (ImportError, ValueError):
        return False


def resolve_binary(
    repo_root: Path,
    binary: str,
    *,
    python_module: str | None = None,
    check_node_modules: bool = False,
) -> ToolCommand | None:
    """Resolve a tool via .venv/Scripts -> .venv/bin -> PATH -> python -m fallback."""
    if "/" in binary or "\\" in binary:
        candidate = Path(binary) if Path(binary).is_absolute() else (repo_root / binary)
        if candidate.is_file():
            return ToolCommand((str(candidate),), "explicit")
        return None

    win_suffixes = _WIN_BIN_SUFFIXES if os.name == "nt" else ("",)

    venv_scripts = _find_in_dir(repo_root / ".venv" / "Scripts", binary, win_suffixes)
    if venv_scripts is not None:
        return ToolCommand((str(venv_scripts),), ".venv/Scripts")

    venv_bin = _find_in_dir(repo_root / ".venv" / "bin", binary, win_suffixes)
    if venv_bin is not None:
        return ToolCommand((str(venv_bin),), ".venv/bin")

    if check_node_modules:
        node_bin = _find_in_dir(repo_root / "node_modules" / ".bin", binary, _NODE_BIN_SUFFIXES)
        if node_bin is not None:
            return ToolCommand((str(node_bin),), "node_modules/.bin")

    which_hit = shutil.which(binary)
    if which_hit:
        return ToolCommand((which_hit,), "path")

    if python_module and _python_module_available(python_module):
        return ToolCommand((sys.executable, "-m", python_module), "python-m")

    return None


def _unwrap_win_quotes(token: str) -> str:
    if len(token) >= 2 and token[0] == token[-1] and token[0] in ('"', "'"):
        return token[1:-1]
    return token


def _matches_binary_name(token: str, default_binary: str) -> bool:
    if "/" in token or "\\" in token:
        return False
    tok_lower = token.lower()
    def_lower = default_binary.lower()
    if tok_lower == def_lower:
        return True
    return any(tok_lower == f"{def_lower}{suffix}" for suffix in _WIN_BIN_SUFFIXES if suffix)


def split_command(configured_cmd: str | Sequence[str]) -> list[str]:
    """Normalize a string or sequence command configuration into argv tokens."""
    if isinstance(configured_cmd, str):
        is_windows = os.name == "nt"
        tokens = shlex.split(configured_cmd, posix=not is_windows)
        if is_windows:
            tokens = [_unwrap_win_quotes(tok) for tok in tokens]
        return [tok for tok in tokens if tok]
    return [str(part) for part in configured_cmd if str(part)]


def resolve_configured_command(
    repo_root: Path,
    configured_cmd: str | Sequence[str] | None,
    *,
    default_binary: str,
    default_args: Sequence[str] = (),
    python_module: str | None = None,
    check_node_modules: bool = False,
) -> tuple[ToolCommand | None, tuple[str, ...]]:
    """Resolve an optional configured command string/list plus remaining CLI args."""
    if configured_cmd is None:
        resolved = resolve_binary(
            repo_root,
            default_binary,
            python_module=python_module,
            check_node_modules=check_node_modules,
        )
        return resolved, tuple(default_args)

    tokens = split_command(configured_cmd)
    if not tokens:
        resolved = resolve_binary(
            repo_root,
            default_binary,
            python_module=python_module,
            check_node_modules=check_node_modules,
        )
        return resolved, tuple(default_args)

    exe_name = Path(tokens[0]).name.lower()
    sys_exe_name = Path(sys.executable).name.lower()
    if (
        len(tokens) >= 3
        and tokens[1] == "-m"
        and (exe_name in _PYTHON_LAUNCHERS or exe_name == sys_exe_name)
    ):
        mod_name = tokens[2]
        resolved = resolve_binary(
            repo_root,
            mod_name.split(".", 1)[0],
            python_module=mod_name,
            check_node_modules=False,
        )
        return resolved, tuple(tokens[3:])

    if check_node_modules and exe_name in _NODE_RUNNERS and len(tokens) >= 2:
        tool_token = tokens[1]
        resolved = resolve_binary(
            repo_root,
            tool_token,
            python_module=None,
            check_node_modules=True,
        )
        return resolved, tuple(tokens[2:])

    effective_python_module = (
        python_module if _matches_binary_name(tokens[0], default_binary) else None
    )
    resolved = resolve_binary(
        repo_root,
        tokens[0],
        python_module=effective_python_module,
        check_node_modules=check_node_modules,
    )
    return resolved, tuple(tokens[1:])


def cap_findings(
    findings: Sequence[Finding],
    *,
    max_per_rule: int = DEFAULT_MAX_FINDINGS_PER_RULE,
) -> list[Finding]:
    """Cap repeated findings per rule_id (errors first) and append a summary count Finding."""
    if max_per_rule <= 0:
        return list(findings)

    ordered = sorted(findings, key=lambda item: _SEVERITY_RANK.get(item.severity, 3))
    kept: list[Finding] = []
    counts: dict[str, int] = {}
    suppressed: dict[str, int] = {}
    first_by_rule: dict[str, Finding] = {}

    for finding in ordered:
        seen = counts.get(finding.rule_id, 0)
        if finding.rule_id not in first_by_rule:
            first_by_rule[finding.rule_id] = finding
        if seen < max_per_rule:
            counts[finding.rule_id] = seen + 1
            kept.append(finding)
        else:
            suppressed[finding.rule_id] = suppressed.get(finding.rule_id, 0) + 1

    for rule_id, extra in suppressed.items():
        first = first_by_rule[rule_id]
        kept.append(
            Finding(
                rule_id=rule_id,
                layer=first.layer,
                scope=first.scope,
                severity="info",
                path=first.path,
                line=None,
                message=(
                    f"...and {extra} more finding(s) for [{rule_id}] "
                    f"(capped at {max_per_rule} to keep context bounded)."
                ),
                invariant=first.resolved_invariant,
                fix_hint=(
                    f"Fix the first {max_per_rule} finding(s) for [{rule_id}], then re-run harness check.\n"
                    "Run the underlying tool directly to inspect all suppressed findings "
                    "(CLI --max-per-rule controls text rendering of findings returned by adapters)."
                ),
            )
        )

    return kept


def parse_json_output(raw: str) -> Any | None:
    """Parse JSON from tool stdout, tolerating leading/trailing non-JSON log lines."""
    stripped = raw.strip()
    if not stripped:
        return None
    try:
        return json.loads(stripped)
    except json.JSONDecodeError:
        pass

    decoder = json.JSONDecoder()
    line_starts: list[int] = []
    other_starts: list[int] = []
    for idx, ch in enumerate(stripped):
        if ch in "{[":
            if idx == 0 or stripped[idx - 1] == "\n":
                line_starts.append(idx)
            else:
                other_starts.append(idx)

    for idx in (*line_starts, *other_starts):
        try:
            value, _end = decoder.raw_decode(stripped, idx)
            return value
        except json.JSONDecodeError:
            continue
    return None


def _first_nonempty_line(text: str, max_chars: int = 240) -> str:
    for raw_line in text.splitlines():
        cleaned = raw_line.strip()
        if cleaned:
            return cleaned[:max_chars]
    return ""


def _coerce_text(raw: str | bytes | None) -> str:
    if raw is None:
        return ""
    if isinstance(raw, bytes):
        return raw.decode("utf-8", errors="replace")
    return raw


def execution_error_finding(
    outcome: SubprocessOutcome,
    *,
    rule_id: str,
    tool_name: str,
    invariant: str,
    fix_hint: str,
    path: str = ".",
    layer: Layer = "L2_STATIC",
    scope: Scope = "code",
) -> Finding:
    """Build a fail-closed error Finding when an external tool exits non-zero with no parsed findings."""
    excerpt = _first_nonempty_line(outcome.stderr) or _first_nonempty_line(outcome.stdout)
    detail = f": {excerpt}" if excerpt else ""
    return Finding(
        rule_id=rule_id,
        layer=layer,
        scope=scope,
        severity="error",
        path=path,
        line=None,
        message=f"Tool '{tool_name}' failed with exit code {outcome.returncode}{detail}",
        invariant=invariant,
        fix_hint=fix_hint,
    )


def safe_rel_path(ctx: CheckContext, raw_path: str | Path | None) -> str:
    """Normalize an external tool file path to a repo-relative POSIX path."""
    if raw_path is None:
        return "."
    text = str(raw_path).strip()
    if not text:
        return "."
    candidate = Path(text)
    if candidate.is_absolute():
        return ctx.rel_path(candidate)
    return normalize_posix_path(text, ctx.repo_root) or "."


def ensure_flag(args: Sequence[str], flag: str, value: str | None = None) -> list[str]:
    """Append a CLI flag (and optional value) unless already present in args."""
    out = list(args)
    if value is None:
        if flag in out:
            return out
        out.append(flag)
        return out

    prefix = f"{flag}="
    for token in out:
        if token == flag or token.startswith(prefix):
            return out
    out.extend([flag, value])
    return out


@dataclass(frozen=True)
class ToolAdapter:
    """Reusable subprocess wrapper normalizing discovery, timeouts, missing tools, and caps."""

    rule_id: str
    tool_name: str
    binary: str
    install_hint: str
    invariant: str
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    python_module: str | None = None
    check_node_modules: bool = False
    required: bool = True
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS
    max_per_rule: int = DEFAULT_MAX_FINDINGS_PER_RULE

    def missing_tool_finding(
        self,
        ctx: CheckContext,
        *,
        required: bool | None = None,
    ) -> Finding:
        """Build a graceful Finding with exact install steps when the binary is absent."""
        is_required = self.required if required is None else required
        severity: Severity
        if ctx.strict and is_required:
            severity = "error"
        elif is_required:
            severity = "warn"
        else:
            severity = "info"

        return Finding(
            rule_id=self.rule_id,
            layer=self.layer,
            scope=self.scope,
            severity=severity,
            path=".",
            line=None,
            message=f"Required tool '{self.tool_name}' is not installed or unavailable."
            if is_required
            else f"Optional tool '{self.tool_name}' is not installed.",
            invariant=self.invariant,
            fix_hint=(
                f"{self.install_hint}\n"
                f"Re-run: python harness/cli.py check --scope {self.scope}"
            ),
        )

    def execute(
        self,
        ctx: CheckContext,
        argv: Sequence[str],
        *,
        timeout: float | None = None,
    ) -> SubprocessOutcome:
        """Run the resolved command in ctx.repo_root with timeout and UTF-8 capture."""
        effective_timeout = self.timeout_seconds if timeout is None else timeout
        cmd_tuple = tuple(argv)
        child_env = {
            **os.environ,
            "PYTHONUTF8": "1",
            "PYTHONIOENCODING": "utf-8",
        }
        try:
            proc = subprocess.run(
                list(cmd_tuple),
                cwd=str(ctx.repo_root),
                env=child_env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=effective_timeout,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            stdout = _coerce_text(exc.stdout)
            stderr = _coerce_text(exc.stderr)
            return SubprocessOutcome(
                argv=cmd_tuple,
                returncode=None,
                stdout=stdout,
                stderr=stderr,
                timed_out=True,
            )
        except OSError as exc:
            return SubprocessOutcome(
                argv=cmd_tuple,
                returncode=None,
                stdout="",
                stderr="",
                os_error=str(exc),
            )

        return SubprocessOutcome(
            argv=cmd_tuple,
            returncode=proc.returncode,
            stdout=proc.stdout or "",
            stderr=proc.stderr or "",
        )

    def run_and_parse(
        self,
        ctx: CheckContext,
        *,
        configured_cmd: str | Sequence[str] | None = None,
        default_args: Sequence[str] = (),
        transform_args: Callable[[tuple[str, ...]], Sequence[str]] | None = None,
        parser: Callable[[SubprocessOutcome, CheckContext], list[Finding]],
        required: bool | None = None,
        timeout: float | None = None,
    ) -> list[Finding]:
        """Resolve, execute, parse, and cap findings for a single tool invocation."""
        try:
            resolved, args = resolve_configured_command(
                ctx.repo_root,
                configured_cmd,
                default_binary=self.binary,
                default_args=default_args,
                python_module=self.python_module,
                check_node_modules=self.check_node_modules,
            )
        except ValueError as exc:
            return [
                Finding(
                    rule_id=f"{self.rule_id}.CONFIG",
                    layer=self.layer,
                    scope=self.scope,
                    severity="error",
                    path="harness.yaml" if (ctx.repo_root / "harness.yaml").is_file() else ".",
                    line=None,
                    message=f"Invalid command syntax for '{self.tool_name}': {exc}",
                    invariant=f"Configured command for '{self.tool_name}' must use valid shell-like syntax.",
                    fix_hint=(
                        f"Fix unclosed quotes or malformed command for '{self.tool_name}' in harness.yaml "
                        "(or specify the command as a YAML list of argv tokens)."
                    ),
                )
            ]
        if resolved is None:
            return [self.missing_tool_finding(ctx, required=required)]

        final_args = tuple(transform_args(args) if transform_args is not None else args)
        outcome = self.execute(ctx, (*resolved.argv, *final_args), timeout=timeout)

        if outcome.timed_out:
            limit = self.timeout_seconds if timeout is None else timeout
            return [
                Finding(
                    rule_id=self.rule_id,
                    layer=self.layer,
                    scope=self.scope,
                    severity="error",
                    path=".",
                    line=None,
                    message=f"Tool '{self.tool_name}' timed out after {limit:.0f}s.",
                    invariant=self.invariant,
                    fix_hint=(
                        "Narrow check targets with --changed-only or configure a smaller path list in harness.yaml.\n"
                        f"Re-run: python harness/cli.py check --scope {self.scope} --changed-only"
                    ),
                )
            ]

        if outcome.os_error is not None:
            return [self.missing_tool_finding(ctx, required=required)]

        parsed = parser(outcome, ctx)
        if not parsed and outcome.returncode not in (0, None):
            return [
                execution_error_finding(
                    outcome,
                    rule_id=f"{self.rule_id}.EXEC",
                    tool_name=self.tool_name,
                    invariant=self.invariant,
                    fix_hint=(
                        f"Run '{' '.join(outcome.argv)}' directly to inspect the full error output.\n"
                        "Fix the tool configuration or runtime error before re-running harness check."
                    ),
                    layer=self.layer,
                    scope=self.scope,
                )
            ]
        return cap_findings(parsed, max_per_rule=self.max_per_rule)
