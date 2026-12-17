"""Layer 2 Python external-tool adapters (ruff, ty/basedpyright, tach, mypy, import-linter, pytest)."""

from __future__ import annotations

import re
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Callable, Sequence

from harness.core.layer2_static.adapters.base import (
    SubprocessOutcome,
    ToolAdapter,
    enabled_layer2_section,
    ensure_flag,
    execution_error_finding,
    parse_json_output,
    safe_rel_path,
)
from harness.core.schema import (
    CheckContext,
    CheckPlugin,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    RiskTier,
    Scope,
    normalize_posix_path,
)

_MYPY_LINE_RE = re.compile(
    r"^(?P<path>.+?):(?P<line>\d+)(?::\d+)?:\s*(?P<level>error|warning|note):\s*(?P<msg>.+?)(?:\s+\[(?P<code>[^\]]+)\])?\s*$"
)
_TY_LINE_RE = re.compile(
    r"^(?P<level>error|warning)\[(?P<code>[^\]]+)\]:\s*(?P<msg>.+?)(?:\s+-->\s+(?P<path>.+?):(?P<line>\d+))?$"
)
_TY_COLON_RE = re.compile(
    r"^(?P<path>.+?):(?P<line>\d+)(?::\d+)?:\s*(?P<level>error|warning)\[(?P<code>[^\]]+)\]\s*(?P<msg>.+)$"
)
_TY_ARROW_RE = re.compile(r"^-->\s+(?P<path>.+?):(?P<line>\d+)(?::\d+)?\s*$")
_TACH_CANNOT_USE_RE = re.compile(
    r"Cannot use ['\"](?P<symbol>[^'\"]+)['\"]\.\s*Module ['\"](?P<from_mod>[^'\"]+)['\"] cannot depend on ['\"](?P<to_mod>[^'\"]+)['\"]",
    re.IGNORECASE,
)
_TACH_PATH_LINE_RE = re.compile(
    r"(?:^|[\s'\"])(?P<path>(?:[A-Za-z]:[\\/])?[A-Za-z0-9_./\\-]+\.py):(?P<line>\d+)"
)
_PYTEST_FAIL_RE = re.compile(
    r"^(?:FAILED|ERROR)\s+(?P<nodeid>(?:[^\s\[]|\[[^\]]*\])+)(?:\s+-\s+(?P<detail>.+))?$"
)
_IMPORT_LINTER_CONTRACT_RE = re.compile(r"^(?P<name>.+?)\s+BROKEN\b")

_RUFF_FLAGS_WITH_VALUE: frozenset[str] = frozenset(
    {
        "--config",
        "--output-format",
        "--select",
        "--extend-select",
        "--ignore",
        "--exclude",
        "--extend-exclude",
        "--target-version",
        "--line-length",
        "--cache-dir",
        "--stdin-filename",
    }
)

_MYPY_FLAGS_WITH_VALUE: frozenset[str] = frozenset(
    {
        "--config-file",
        "--python-version",
        "-p",
        "--package",
        "-m",
        "--module",
        "--exclude",
        "--follow-imports",
        "--cache-dir",
        "--platform",
        "--enable-error-code",
        "--disable-error-code",
        "--package-root",
    }
)

_PYTEST_FLAGS_WITH_VALUE: frozenset[str] = frozenset(
    {
        "-k",
        "-m",
        "-c",
        "-o",
        "--override-ini",
        "--maxfail",
        "--rootdir",
        "--tb",
        "--capture",
        "--show-capture",
        "--durations",
        "--durations-min",
        "--junitxml",
        "--junit-xml",
        "--junit-prefix",
        "--log-level",
        "--log-format",
        "--log-date-format",
        "--log-cli-level",
        "--log-file",
        "--log-file-level",
        "--basetemp",
        "--confcutdir",
        "--import-mode",
        "--assert",
        "--ignore",
        "--ignore-glob",
        "--deselect",
        "-W",
        "--pythonwarnings",
        "-n",
        "--dist",
        "--tx",
        "-p",
        "-r",
        "--color",
        "--verbosity",
    }
)


def _python_config(ctx: CheckContext) -> dict[str, Any] | None:
    raw = ctx.config.layer2_static.get("python")
    if not isinstance(raw, dict) or not raw:
        return None
    if raw.get("enabled") is False:
        return None
    return raw


def _str_list(raw: Any) -> list[str]:
    if isinstance(raw, str):
        return [raw]
    if isinstance(raw, (list, tuple)):
        return [str(x) for x in raw if isinstance(x, str) and x.strip()]
    return []


def _changed_candidate_paths(ctx: CheckContext) -> tuple[str, ...]:
    if ctx.diff_files is not None:
        return ctx.diff_files
    if ctx.changed_only:
        return ctx.target_files
    return ()


def _filter_existing_python_files(
    ctx: CheckContext,
    candidates: Sequence[str],
    roots: Sequence[str],
) -> list[str]:
    norm_roots = [normalize_posix_path(r).rstrip("/") for r in roots if r.strip()]
    allow_all = not norm_roots or any(r in {"", "."} for r in norm_roots)
    matched: list[str] = []
    seen: set[str] = set()
    for raw in candidates:
        rel = normalize_posix_path(raw, ctx.repo_root)
        if not rel or rel in seen or not rel.endswith(".py"):
            continue
        if not (ctx.repo_root / rel).is_file():
            continue
        if not allow_all and not any(
            rel == root or rel.startswith(f"{root}/") for root in norm_roots
        ):
            continue
        seen.add(rel)
        matched.append(rel)
    return matched


def _changed_python_files(ctx: CheckContext, roots: Sequence[str]) -> list[str]:
    source_files = ctx.target_files if ctx.changed_only else (ctx.scope_files or ())
    return _filter_existing_python_files(ctx, source_files, roots)


def _dir_has_unit_tests(directory: Path) -> bool:
    if not directory.is_dir():
        return False
    return any(directory.glob("test_*.py")) or any(directory.glob("*_test.py"))


def _map_changed_unit_tests(ctx: CheckContext, candidates: Sequence[str]) -> list[str]:
    dir_targets: set[str] = set()
    file_targets: set[str] = set()

    def _add_file(rel_candidate: str) -> bool:
        if (ctx.repo_root / rel_candidate).is_file():
            file_targets.add(rel_candidate)
            return True
        return False

    def _add_dir(rel_candidate: str) -> bool:
        if (ctx.repo_root / rel_candidate).is_dir():
            dir_targets.add(rel_candidate)
            return True
        return False

    for raw in candidates:
        rel = normalize_posix_path(raw, ctx.repo_root)
        if not rel or not rel.endswith(".py"):
            continue
        parts = rel.split("/")
        name = Path(rel).name
        stem = Path(rel).stem

        if parts[0] in {"tests", "test"}:
            if len(parts) >= 2 and parts[1] == "e2e":
                continue
            if not (ctx.repo_root / rel).is_file():
                continue
            if name.startswith("test_") or name.endswith("_test.py"):
                file_targets.add(rel)
            elif len(parts) >= 2 and parts[1] == "unit":
                parent_rel = Path(rel).parent.as_posix()
                if _dir_has_unit_tests(ctx.repo_root / parent_rel):
                    dir_targets.add(parent_rel)
                else:
                    file_targets.add(rel)
            continue

        inner = parts[1:] if parts[0] == "src" and len(parts) > 1 else parts
        if len(inner) >= 3:
            pkg, subpkg = inner[0], inner[1]
            matched = (
                _add_dir(f"tests/unit/{subpkg}")
                or _add_file(f"tests/unit/test_{subpkg}.py")
                or _add_file(f"tests/unit/{subpkg}_test.py")
                or _add_dir(f"tests/unit/{pkg}/{subpkg}")
                or _add_file(f"tests/unit/{pkg}/test_{subpkg}.py")
            )
            if not matched and subpkg not in {"e2e", "fixtures"}:
                matched = (
                    _add_dir(f"tests/{subpkg}")
                    or _add_file(f"tests/test_{subpkg}.py")
                )
            if not matched and stem != "__init__":
                matched = (
                    _add_file(f"tests/unit/test_{stem}.py")
                    or _add_file(f"tests/unit/{stem}_test.py")
                    or _add_file(f"tests/test_{stem}.py")
                    or _add_file(f"tests/unit/{pkg}/test_{stem}.py")
                )
            if not matched and parts[0] != "src":
                _add_dir(f"tests/unit/{pkg}")
            continue

        if len(inner) == 2:
            pkg = inner[0]
            if stem != "__init__":
                matched = (
                    _add_file(f"tests/unit/test_{stem}.py")
                    or _add_file(f"tests/unit/{stem}_test.py")
                    or _add_file(f"tests/test_{stem}.py")
                    or _add_file(f"tests/{stem}_test.py")
                    or _add_file(f"tests/unit/{pkg}/test_{stem}.py")
                    or _add_file(f"tests/{pkg}/test_{stem}.py")
                )
                if not matched and pkg not in {"e2e", "fixtures"}:
                    _add_dir(f"tests/unit/{pkg}")
            else:
                (
                    _add_dir(f"tests/unit/{pkg}")
                    or _add_file(f"tests/unit/test_{pkg}.py")
                    or _add_file(f"tests/test_{pkg}.py")
                )
            continue

        if stem != "__init__":
            (
                _add_file(f"tests/unit/test_{stem}.py")
                or _add_file(f"tests/unit/{stem}_test.py")
                or _add_file(f"tests/test_{stem}.py")
                or _add_file(f"tests/{stem}_test.py")
            )

    kept_files = {
        f for f in file_targets if not any(f.startswith(f"{d}/") for d in dir_targets)
    }
    return sorted(dir_targets | kept_files)


def _replace_positional_targets(
    args: Sequence[str],
    new_targets: Sequence[str],
    flags_with_value: frozenset[str],
) -> list[str]:
    kept_flags: list[str] = []
    skip_next = False
    for token in args:
        if skip_next:
            kept_flags.append(token)
            skip_next = False
            continue
        if token.startswith("-"):
            kept_flags.append(token)
            if token in flags_with_value and "=" not in token:
                skip_next = True
    return [*kept_flags, *new_targets]


def _split_embedded_4part(message: str) -> tuple[str, str]:
    """Extract headline + fix instructions when a tool message already embeds 4-part lines."""
    lines = [ln.strip() for ln in message.splitlines() if ln.strip()]
    if not lines:
        return message, ""
    headline = lines[0]
    fix_lines: list[str] = []
    in_fix = False
    for ln in lines[1:]:
        if ln.startswith("Fix:"):
            in_fix = True
            rest = ln[4:].strip()
            if rest:
                fix_lines.append(rest)
        elif ln.startswith(("Invariant:", "Policy:")):
            in_fix = False
        elif in_fix:
            fix_lines.append(ln)
    return headline, "\n".join(fix_lines)


def _parse_ruff_json(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    payload = parse_json_output(outcome.stdout)
    findings: list[Finding] = []
    if isinstance(payload, list):
        for item in payload:
            if not isinstance(item, dict):
                continue
            code = str(item.get("code") or "UNKNOWN")
            raw_msg = str(item.get("message") or "Ruff lint violation")
            headline, embedded_fix = _split_embedded_4part(raw_msg)
            rel_path = safe_rel_path(ctx, item.get("filename"))
            loc = item.get("location")
            line_no: int | None = None
            if isinstance(loc, dict) and isinstance(loc.get("row"), int) and loc["row"] >= 1:
                line_no = loc["row"]

            fix_obj = item.get("fix")
            fix_msg = fix_obj.get("message") if isinstance(fix_obj, dict) else None
            fix_parts: list[str] = []
            if embedded_fix:
                fix_parts.append(embedded_fix)
            if isinstance(fix_msg, str) and fix_msg.strip():
                fix_parts.append(fix_msg.strip())
            fix_parts.append(f"Resolve ruff rule {code} in {rel_path} (see pyproject.toml [tool.ruff]).")

            findings.append(
                Finding(
                    rule_id=f"L2.PY.RUFF.{code}",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=rel_path,
                    line=line_no,
                    message=headline,
                    invariant=f"Python code must satisfy ruff rule {code} without unapproved # noqa.",
                    fix_hint="\n".join(fix_parts),
                )
            )

    if not findings and outcome.returncode not in (0, None):
        return [
            execution_error_finding(
                outcome,
                rule_id="L2.PY.RUFF.EXEC",
                tool_name="ruff",
                path="pyproject.toml" if (ctx.repo_root / "pyproject.toml").is_file() else ".",
                invariant="Ruff configuration and invocation must succeed cleanly.",
                fix_hint="Inspect [tool.ruff] in pyproject.toml and run python -m ruff check.",
            )
        ]
    return findings


def _parse_mypy_output(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    findings: list[Finding] = []
    combined = "\n".join(part for part in (outcome.stdout, outcome.stderr) if part)
    for raw_line in combined.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = _MYPY_LINE_RE.match(line)
        if not match:
            continue
        level = match.group("level")
        if level == "note":
            continue
        code = match.group("code") or "GENERAL"
        rel_path = safe_rel_path(ctx, match.group("path"))
        line_no = int(match.group("line"))
        if line_no < 1:
            line_no = 1
        msg = match.group("msg").strip()
        findings.append(
            Finding(
                rule_id=f"L2.PY.MYPY.{code}",
                layer="L2_STATIC",
                scope="code",
                severity="error" if level == "error" else "warn",
                path=rel_path,
                line=line_no,
                message=msg,
                invariant=f"Typed Python modules must pass mypy without [{code}] errors.",
                fix_hint=(
                    f"Fix type error [{code}] at {rel_path}:{line_no}.\n"
                    "Add explicit annotations or handle None/union branches instead of adding # type: ignore."
                ),
            )
        )

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.PY.MYPY.EXEC",
                tool_name="mypy",
                path="pyproject.toml" if (ctx.repo_root / "pyproject.toml").is_file() else ".",
                invariant="mypy must run cleanly against configured paths.",
                fix_hint="Check [tool.mypy] in pyproject.toml and run python -m mypy.",
            )
        )
    return findings


def _parse_ty_output(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    findings: list[Finding] = []
    combined = "\n".join(part for part in (outcome.stdout, outcome.stderr) if part)
    pending_code: str | None = None
    for raw_line in combined.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        m_colon = _TY_COLON_RE.match(line)
        if m_colon:
            code = m_colon.group("code")
            level = m_colon.group("level")
            rel_path = safe_rel_path(ctx, m_colon.group("path"))
            line_no = max(1, int(m_colon.group("line")))
            findings.append(
                Finding(
                    rule_id=f"L2.PY.TY.{code}",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error" if level == "error" else "warn",
                    path=rel_path,
                    line=line_no,
                    message=m_colon.group("msg").strip(),
                    invariant=f"Python code must satisfy ty rule [{code}].",
                    fix_hint=f"Fix type diagnostic [{code}] at {rel_path}:{line_no}.",
                )
            )
            pending_code = None
            continue
        m_plain = _TY_LINE_RE.match(line)
        if m_plain:
            code = m_plain.group("code")
            level = m_plain.group("level")
            raw_path = m_plain.group("path")
            rel_path = safe_rel_path(ctx, raw_path)
            raw_line_no = m_plain.group("line")
            line_no_opt = max(1, int(raw_line_no)) if raw_line_no else None
            findings.append(
                Finding(
                    rule_id=f"L2.PY.TY.{code}",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error" if level == "error" else "warn",
                    path=rel_path,
                    line=line_no_opt,
                    message=m_plain.group("msg").strip(),
                    invariant=f"Python code must satisfy ty rule [{code}].",
                    fix_hint=(
                        f"Fix type diagnostic [{code}] at {rel_path}:{line_no_opt}."
                        if raw_path and line_no_opt is not None
                        else f"Fix type diagnostic [{code}] reported by ty."
                    ),
                )
            )
            pending_code = code if raw_path is None else None
            continue
        if pending_code is not None and findings:
            m_arrow = _TY_ARROW_RE.match(line)
            if m_arrow:
                rel_path = safe_rel_path(ctx, m_arrow.group("path"))
                line_no = max(1, int(m_arrow.group("line")))
                findings[-1] = replace(
                    findings[-1],
                    path=rel_path,
                    line=line_no,
                    fix_hint=f"Fix type diagnostic [{pending_code}] at {rel_path}:{line_no}.",
                )
                pending_code = None

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.PY.TY.EXEC",
                tool_name="ty",
                invariant="Typed Python code must pass ty type checking.",
                fix_hint="Run ty check locally to inspect configuration or CLI errors.",
            )
        )
    return findings


def _parse_basedpyright_json(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    payload = parse_json_output(outcome.stdout)
    findings: list[Finding] = []
    if isinstance(payload, dict) and isinstance(payload.get("generalDiagnostics"), list):
        for item in payload["generalDiagnostics"]:
            if not isinstance(item, dict):
                continue
            diag_sev = str(item.get("severity") or "error").lower()
            if diag_sev == "information":
                continue
            rule = str(item.get("rule") or "GENERAL")
            rel_path = safe_rel_path(ctx, item.get("file"))
            line_no: int | None = None
            rng = item.get("range")
            if isinstance(rng, dict):
                start = rng.get("start")
                if isinstance(start, dict) and isinstance(start.get("line"), int):
                    line_no = max(1, start["line"] + 1)
            findings.append(
                Finding(
                    rule_id=f"L2.PY.BASEDPYRIGHT.{rule}",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error" if diag_sev == "error" else "warn",
                    path=rel_path,
                    line=line_no,
                    message=str(item.get("message") or "basedpyright diagnostic"),
                    invariant=f"Python code must satisfy basedpyright rule {rule}.",
                    fix_hint=f"Fix {rule} diagnostic at {rel_path} instead of adding # type: ignore.",
                )
            )

    if not findings and outcome.returncode not in (0, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.PY.BASEDPYRIGHT.EXEC",
                tool_name="basedpyright",
                invariant="Typed Python code must pass basedpyright diagnostics.",
                fix_hint="Run basedpyright locally to inspect configuration or CLI errors.",
            )
        )
    return findings


def _lookup_tach_remediation(
    remediations: dict[str, Any],
    from_mod: str,
    to_mod: str,
    symbol: str,
) -> str:
    edge_key = f"{from_mod}->{to_mod}"
    for key in (edge_key, to_mod, from_mod):
        val = remediations.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return (
        f"Remove import of '{symbol}' from '{from_mod}' to '{to_mod}', or route through an approved public interface.\n"
        f"If the dependency is intentional, add '{to_mod}' to [[modules]] depends_on for '{from_mod}' in tach.toml and expose '{symbol}' in [[interfaces]]."
    )


def _parse_tach_output(
    outcome: SubprocessOutcome,
    ctx: CheckContext,
    remediations: dict[str, Any],
) -> list[Finding]:
    """Bridge tach Issue #877 by enriching tach errors with 4-part remediation hints."""
    combined = "\n".join(part for part in (outcome.stdout, outcome.stderr) if part)
    if outcome.returncode == 0 and not combined.strip():
        return []

    findings: list[Finding] = []
    last_path: str = "tach.toml"
    last_line: int | None = None

    for raw_line in combined.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        loc_match = _TACH_PATH_LINE_RE.search(line)
        if loc_match:
            last_path = safe_rel_path(ctx, loc_match.group("path"))
            last_line = max(1, int(loc_match.group("line")))

        dep_match = _TACH_CANNOT_USE_RE.search(line)
        if dep_match:
            symbol = dep_match.group("symbol")
            from_mod = dep_match.group("from_mod")
            to_mod = dep_match.group("to_mod")
            findings.append(
                Finding(
                    rule_id="L2.PY.TACH",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=last_path,
                    line=last_line,
                    message=f"Module '{from_mod}' cannot depend on '{to_mod}' (symbol '{symbol}').",
                    invariant=f"Module boundary in tach.toml forbids '{from_mod}' from importing '{to_mod}'.",
                    fix_hint=_lookup_tach_remediation(remediations, from_mod, to_mod, symbol),
                )
            )

    if not findings and outcome.returncode not in (0, None):
        summary = combined.strip().splitlines()[0] if combined.strip() else f"tach exited {outcome.returncode}"
        findings.append(
            Finding(
                rule_id="L2.PY.TACH",
                layer="L2_STATIC",
                scope="code",
                severity="error",
                path=last_path,
                line=last_line,
                message=summary,
                invariant="Module boundaries declared in tach.toml must pass tach check.",
                fix_hint="Run tach check locally and inspect module boundaries in tach.toml.",
            )
        )
    return findings


def _parse_import_linter_output(outcome: SubprocessOutcome, ctx: CheckContext) -> list[Finding]:
    if outcome.returncode == 0:
        return []
    combined = "\n".join(part for part in (outcome.stdout, outcome.stderr) if part)
    findings: list[Finding] = []
    lines = [ln.strip() for ln in combined.splitlines() if ln.strip()]

    for idx, line in enumerate(lines):
        contract_match = _IMPORT_LINTER_CONTRACT_RE.match(line)
        if contract_match:
            contract_name = contract_match.group("name").strip()
            chain_lines = [
                ln for ln in lines[idx + 1 : idx + 8] if "->" in ln or "is not allowed" in ln.lower()
            ]
            chain_detail = f" ({chain_lines[0]})" if chain_lines else ""
            findings.append(
                Finding(
                    rule_id="L2.PY.IMPORT_LINTER",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=".importlinter" if (ctx.repo_root / ".importlinter").is_file() else "pyproject.toml",
                    line=None,
                    message=f"Import-linter contract '{contract_name}' broken{chain_detail}.",
                    invariant=f"Architectural import contract '{contract_name}' must have zero forbidden edges.",
                    fix_hint=(
                        "Break the transitive import chain shown by lint-imports (move shared types/helpers to a lower layer).\n"
                        "Re-run: lint-imports"
                    ),
                )
            )

    if not findings:
        first_line = lines[0] if lines else f"lint-imports exited {outcome.returncode}"
        findings.append(
            Finding(
                rule_id="L2.PY.IMPORT_LINTER",
                layer="L2_STATIC",
                scope="code",
                severity="error",
                path=".",
                line=None,
                message=first_line,
                invariant="Import-linter contracts must pass cleanly.",
                fix_hint="Run lint-imports to inspect broken architectural contracts.",
            )
        )
    return findings


def _parse_pytest_output(outcome: SubprocessOutcome, ctx: CheckContext, label: str) -> list[Finding]:
    if outcome.returncode == 0:
        return []
    combined = "\n".join(part for part in (outcome.stdout, outcome.stderr) if part)
    findings: list[Finding] = []
    for raw_line in combined.splitlines():
        line = raw_line.strip()
        match = _PYTEST_FAIL_RE.match(line)
        if not match:
            continue
        nodeid = match.group("nodeid")
        detail = (match.group("detail") or "").strip()
        file_part = nodeid.split("::", 1)[0]
        rel_path = safe_rel_path(ctx, file_part) if file_part.endswith(".py") else "."
        msg = f"{label}: {nodeid}" + (f" - {detail}" if detail else "")
        findings.append(
            Finding(
                rule_id="L2.PY.PYTEST",
                layer="L2_STATIC",
                scope="code",
                severity="error",
                path=rel_path,
                line=None,
                message=msg,
                invariant=f"All {label} checks must pass offline without collection or assertion errors.",
                fix_hint=(
                    f"Reproduce locally with: python -m pytest -q {nodeid}\n"
                    "Fix the failing test or regression before proceeding."
                ),
            )
        )

    if not findings:
        tail_lines = [ln.strip() for ln in combined.splitlines() if ln.strip()]
        summary = tail_lines[-1] if tail_lines else f"pytest exited with {outcome.returncode}"
        findings.append(
            Finding(
                rule_id="L2.PY.PYTEST",
                layer="L2_STATIC",
                scope="code",
                severity="error",
                path=".",
                line=None,
                message=f"{label} failed (exit {outcome.returncode}): {summary}",
                invariant=f"All {label} checks must pass offline.",
                fix_hint="Run python -m pytest -q tests/unit to inspect the full failure output.",
            )
        )
    return findings


@dataclass
class PythonRuffCheck:
    """Run ruff check --output-format json when layer2_static.python is enabled."""

    id: str = "l2.python.ruff"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "python")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _python_config(ctx)
        if sec is None or sec.get("ruff_enabled") is False:
            return []

        paths = _str_list(sec.get("paths")) or ["src", "tests"]
        scoped = ctx.changed_only or ctx.scope_files is not None
        changed_py: list[str] = []
        if scoped:
            changed_py = _changed_python_files(ctx, paths)
            if not changed_py:
                return []

        adapter = ToolAdapter(
            rule_id="L2.PY.RUFF",
            tool_name="ruff",
            binary="ruff",
            python_module="ruff",
            install_hint="Install ruff: python -m pip install ruff (or uv tool install ruff).",
            invariant="Python code must pass ruff lint and hygiene checks (PGH003, PGH004, RUF100, TID251).",
        )

        def _transform(args: tuple[str, ...]) -> Sequence[str]:
            updated = list(args)
            if not updated:
                updated = ["check", *paths]
            elif updated[0] != "check" and not updated[0].startswith("-"):
                updated = ["check", *updated]
            if scoped:
                updated = _replace_positional_targets(updated, changed_py, _RUFF_FLAGS_WITH_VALUE)
                if not updated or updated[0] != "check":
                    updated = ["check", *updated]
            return ensure_flag(updated, "--output-format", "json")

        return adapter.run_and_parse(
            ctx,
            configured_cmd=sec.get("ruff_cmd"),
            default_args=("check", *paths),
            transform_args=_transform,
            parser=_parse_ruff_json,
            required=sec.get("ruff_required", True) is not False,
        )


@dataclass
class PythonFastTypeCheck:
    """Run ty or basedpyright in fast mode when explicitly configured."""

    id: str = "l2.python.ty"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "python")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _python_config(ctx)
        if sec is None:
            return []

        type_checker = str(sec.get("type_checker") or "").strip().lower()
        ty_cmd = sec.get("ty_cmd")
        bp_cmd = sec.get("basedpyright_cmd")

        if bp_cmd or type_checker == "basedpyright":
            adapter = ToolAdapter(
                rule_id="L2.PY.BASEDPYRIGHT",
                tool_name="basedpyright",
                binary="basedpyright",
                python_module="basedpyright",
                install_hint="Install basedpyright: python -m pip install basedpyright.",
                invariant="Typed Python code must pass basedpyright diagnostics.",
            )
            return adapter.run_and_parse(
                ctx,
                configured_cmd=bp_cmd,
                default_args=tuple(_str_list(sec.get("mypy_strict_paths")) or _str_list(sec.get("paths")) or ["src"]),
                transform_args=lambda args: ensure_flag(args, "--outputjson"),
                parser=_parse_basedpyright_json,
            )

        if ty_cmd or type_checker == "ty":
            adapter = ToolAdapter(
                rule_id="L2.PY.TY",
                tool_name="ty",
                binary="ty",
                python_module="ty",
                install_hint="Install ty: uv tool install ty (or python -m pip install ty).",
                invariant="Typed Python code must pass ty type checking.",
            )
            return adapter.run_and_parse(
                ctx,
                configured_cmd=ty_cmd,
                default_args=("check", *(_str_list(sec.get("paths")) or ["src"])),
                parser=_parse_ty_output,
            )

        return []


@dataclass
class PythonTachCheck:
    """Run tach check with Issue #877 remediation message enrichment."""

    id: str = "l2.python.tach"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "python")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _python_config(ctx)
        if sec is None:
            return []

        tach_cmd = sec.get("tach_cmd")
        tach_enabled = sec.get("tach_enabled")
        has_tach_toml = (ctx.repo_root / "tach.toml").is_file()
        if tach_enabled is False or (not tach_cmd and tach_enabled is not True and not has_tach_toml):
            return []

        remediations = sec.get("tach_remediations")
        remediation_map = remediations if isinstance(remediations, dict) else {}

        adapter = ToolAdapter(
            rule_id="L2.PY.TACH",
            tool_name="tach",
            binary="tach",
            python_module="tach",
            install_hint="Install tach: python -m pip install tach (or uv tool install tach).",
            invariant="Module dependency boundaries declared in tach.toml must be respected.",
        )
        return adapter.run_and_parse(
            ctx,
            configured_cmd=tach_cmd,
            default_args=("check",),
            parser=lambda out, c: _parse_tach_output(out, c, remediation_map),
        )


@dataclass
class PythonMypyCheck:
    """Run mypy (diff-scoped in --fast / changed mode, full repo in --full mode) when configured."""

    id: str = "l2.python.mypy"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "python")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _python_config(ctx)
        if sec is None or sec.get("mypy_enabled") is False:
            return []

        mypy_cmd = sec.get("mypy_cmd")
        strict_paths = _str_list(sec.get("mypy_strict_paths")) or _str_list(sec.get("paths")) or ["src"]
        if not mypy_cmd and not sec.get("mypy_enabled"):
            return []

        scoped = ctx.mode != "full" or ctx.changed_only or ctx.diff_files is not None
        changed_py: list[str] = []
        if scoped:
            candidates = _changed_candidate_paths(ctx)
            if not candidates:
                return []
            changed_py = _filter_existing_python_files(ctx, candidates, strict_paths)
            if not changed_py:
                return []

        adapter = ToolAdapter(
            rule_id="L2.PY.MYPY",
            tool_name="mypy",
            binary="mypy",
            python_module="mypy",
            install_hint="Install mypy: python -m pip install mypy.",
            invariant="Typed Python packages must pass mypy without uncoded ignores.",
        )

        def _transform(args: tuple[str, ...]) -> Sequence[str]:
            updated = list(args)
            if scoped:
                updated = _replace_positional_targets(
                    updated,
                    changed_py,
                    _MYPY_FLAGS_WITH_VALUE,
                )
            updated = ensure_flag(updated, "--show-error-codes")
            updated = ensure_flag(updated, "--no-error-summary")
            return ensure_flag(updated, "--no-pretty")

        return adapter.run_and_parse(
            ctx,
            configured_cmd=mypy_cmd,
            default_args=tuple(strict_paths),
            transform_args=_transform,
            parser=_parse_mypy_output,
        )


@dataclass
class PythonImportLinterCheck:
    """Run import-linter transitive contract checks when configured or .importlinter exists."""

    id: str = "l2.python.import_linter"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = False
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "python")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _python_config(ctx)
        if sec is None:
            return []

        cmd = sec.get("import_linter_cmd")
        enabled = sec.get("import_linter_enabled")
        has_cfg = (ctx.repo_root / ".importlinter").is_file()
        if enabled is False or (not cmd and enabled is not True and not has_cfg):
            return []

        adapter = ToolAdapter(
            rule_id="L2.PY.IMPORT_LINTER",
            tool_name="import-linter",
            binary="lint-imports",
            python_module="importlinter.cli",
            install_hint="Install import-linter: python -m pip install import-linter.",
            invariant="Transitive Python import contracts must remain unbroken.",
        )
        return adapter.run_and_parse(
            ctx,
            configured_cmd=cmd,
            default_args=(),
            parser=_parse_import_linter_output,
        )


@dataclass
class PythonPytestGateCheck:
    """Run targeted unit tests in --fast / changed mode and full unit + e2e collection in --full mode."""

    id: str = "l2.python.pytest"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "python")

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _python_config(ctx)
        if sec is None or sec.get("pytest_enabled") is False:
            return []

        unit_cmd = sec.get("unit_test_cmd")
        e2e_collect_cmd = sec.get("e2e_collect_cmd")
        if not unit_cmd and not e2e_collect_cmd:
            return []

        scoped = ctx.mode != "full" or ctx.changed_only or ctx.diff_files is not None
        mapped_targets: list[str] = []
        if scoped:
            if not unit_cmd:
                return []
            candidates = _changed_candidate_paths(ctx)
            if not candidates:
                return []
            mapped_targets = _map_changed_unit_tests(ctx, candidates)
            if not mapped_targets:
                return []

        adapter = ToolAdapter(
            rule_id="L2.PY.PYTEST",
            tool_name="pytest",
            binary="pytest",
            python_module="pytest",
            install_hint="Install pytest: python -m pip install pytest.",
            invariant="Offline unit tests and test collection must pass without errors.",
            timeout_seconds=180.0,
        )

        cmds: list[
            tuple[
                Any,
                tuple[str, ...],
                str,
                Callable[[tuple[str, ...]], Sequence[str]] | None,
            ]
        ] = []
        if unit_cmd:
            unit_transform: Callable[[tuple[str, ...]], Sequence[str]] | None = (
                (
                    lambda args: _replace_positional_targets(
                        args,
                        mapped_targets,
                        _PYTEST_FLAGS_WITH_VALUE,
                    )
                )
                if scoped
                else None
            )
            cmds.append((unit_cmd, ("-q", "tests/unit"), "Offline unit tests", unit_transform))
        if e2e_collect_cmd and ctx.mode != "fast":
            cmds.append((e2e_collect_cmd, ("-q", "--collect-only", "tests/e2e"), "E2E test collection", None))

        findings: list[Finding] = []
        missing_finding = adapter.missing_tool_finding(ctx)
        saw_missing = False
        for cfg_cmd, default_args, label, transform_args in cmds:
            def _parse_batch(
                out: SubprocessOutcome,
                c: CheckContext,
                lbl: str = label,
            ) -> list[Finding]:
                return _parse_pytest_output(out, c, lbl)

            batch = adapter.run_and_parse(
                ctx,
                configured_cmd=cfg_cmd,
                default_args=default_args,
                transform_args=transform_args,
                parser=_parse_batch,
            )
            if batch == [missing_finding]:
                if saw_missing:
                    continue
                saw_missing = True
            findings.extend(batch)
        return findings


CHECKS: tuple[CheckPlugin, ...] = (
    PythonRuffCheck(),
    PythonFastTypeCheck(),
    PythonTachCheck(),
    PythonMypyCheck(),
    PythonImportLinterCheck(),
    PythonPytestGateCheck(),
)
