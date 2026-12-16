"""Layer 2 dead-code checks for Turbo's guardrail layer (Knip for TypeScript, Vulture for Python)."""

from __future__ import annotations

import contextlib
from dataclasses import dataclass
import importlib
import io
import os
from pathlib import Path
import pkgutil
import re
import shutil
import tokenize
import tomllib
from typing import Any, Mapping, Sequence
import warnings

from harness.core.layer2_static.adapters.base import (
    DEFAULT_MAX_FINDINGS_PER_RULE,
    SubprocessOutcome,
    ToolAdapter,
    ToolCommand,
    cap_findings,
    enabled_layer2_section,
    ensure_flag,
    execution_error_finding,
    resolve_configured_command,
    safe_rel_path,
)
from harness.core.layer2_static.adapters.polyglot_adapters import _parse_knip_json
from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    CheckContext,
    CheckPlugin,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    RiskTier,
    Scope,
    match_glob,
    normalize_posix_path,
    strip_win_long_path,
    win_long_path,
)

ENGINE_ROOT = Path(__file__).resolve().parents[4]

_KNIP_CONFIG_FILES: tuple[str, ...] = (
    "knip.json",
    "knip.jsonc",
    "knip.ts",
    "knip.config.ts",
    "knip.config.js",
)
_NODE_BIN_SUFFIXES: tuple[str, ...] = (".cmd", ".exe", ".bat", "") if os.name == "nt" else ("",)
_VULTURE_IGNORED_DIRS: frozenset[str] = DEFAULT_IGNORED_DIRS | frozenset(
    {
        ".sandcastle",
        ".turbo",
        "dist",
        "build",
        ".tox",
        ".eggs",
    }
)
_VULTURE_LINE_RE = re.compile(
    r"^(?P<path>.+?):(?P<line>\d+):\s+(?P<msg>(?:unused\s+(?P<kind>[a-z_]+)\s+'(?P<name>[^']+)'|unreachable\s+code\b.+?))\s+\((?P<conf>\d+)%\s+confidence\)\s*$"
)
_DEFAULT_VULTURE_MIN_CONFIDENCE = 60
_DEFAULT_VULTURE_MIN_VARIABLE_CONFIDENCE = 100
_KNIP_CODE_SUFFIXES: frozenset[str] = frozenset(
    {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
)


def _is_vulture_relevant_path(rel_posix: str) -> bool:
    low = rel_posix.lower()
    base = low.rsplit("/", 1)[-1]
    return low.endswith((".py", ".pyi")) or base == "pyproject.toml"


def _is_knip_relevant_path(rel_posix: str) -> bool:
    low = rel_posix.lower()
    base = low.rsplit("/", 1)[-1]
    if any(low.endswith(ext) for ext in _KNIP_CODE_SUFFIXES):
        return True
    if base == "package.json":
        return True
    if base.startswith("tsconfig") and base.endswith(".json"):
        return True
    return base.startswith("knip.")


def _diff_touches_relevant(ctx: CheckContext, predicate: Any) -> bool:
    if ctx.diff_files is None or ctx.diff_deleted is None:
        return True
    return any(predicate(p) for p in (*ctx.diff_files, *ctx.diff_deleted))


def _dead_code_tool_section_from_config(config: HarnessConfig, tool_key: str) -> dict[str, Any] | None:
    raw = enabled_layer2_section(config, "dead_code")
    if not isinstance(raw, Mapping):
        return None
    tool = raw.get(tool_key)
    if not isinstance(tool, Mapping) or tool.get("enabled") is not True:
        return None
    return dict(tool)


def _dead_code_tool_section(ctx: CheckContext, tool_key: str) -> dict[str, Any] | None:
    return _dead_code_tool_section_from_config(ctx.config, tool_key)


def _str_list(raw: Any) -> list[str]:
    if isinstance(raw, str) and raw.strip():
        return [raw.strip()]
    if isinstance(raw, (list, tuple)):
        return [str(x).strip() for x in raw if isinstance(x, str) and x.strip()]
    return []


def _find_node_bin(base_dir: Path, binary: str) -> Path | None:
    bin_dir = base_dir / "node_modules" / ".bin"
    if not bin_dir.is_dir():
        return None
    for suffix in _NODE_BIN_SUFFIXES:
        candidate = bin_dir / f"{binary}{suffix}"
        if candidate.is_file():
            return candidate
    return None


def _has_typescript_project(repo_root: Path) -> bool:
    if not (repo_root / "package.json").is_file():
        return False
    if (repo_root / "tsconfig.json").is_file():
        return True
    return any((repo_root / name).is_file() for name in _KNIP_CONFIG_FILES)


def _resolve_knip_command(
    repo_root: Path,
    configured_cmd: str | Sequence[str] | None,
) -> tuple[ToolCommand | None, tuple[str, ...]]:
    if configured_cmd is not None:
        return resolve_configured_command(
            repo_root,
            configured_cmd,
            default_binary="knip",
            default_args=(),
            check_node_modules=True,
        )

    node_exe = shutil.which("node")
    for label, base_dir in (("repo", repo_root), ("turbo", ENGINE_ROOT)):
        knip_js = base_dir / "node_modules" / "knip" / "bin" / "knip.js"
        if knip_js.is_file() and node_exe:
            return ToolCommand((node_exe, str(knip_js)), f"{label}:node_modules/knip"), ()
        bin_hit = _find_node_bin(base_dir, "knip")
        if bin_hit is not None:
            return ToolCommand((str(bin_hit),), f"{label}:node_modules/.bin"), ()

    which_hit = shutil.which("knip")
    if which_hit:
        return ToolCommand((which_hit,), "path"), ()

    return None, ()


def _load_pyproject_vulture(repo_root: Path) -> dict[str, Any]:
    pyproject = repo_root / "pyproject.toml"
    if not pyproject.is_file():
        return {}
    try:
        data = tomllib.loads(pyproject.read_text(encoding="utf-8-sig"))
    except (OSError, tomllib.TOMLDecodeError):
        return {}
    tool = data.get("tool")
    if not isinstance(tool, dict):
        return {}
    vulture_sec = tool.get("vulture")
    return dict(vulture_sec) if isinstance(vulture_sec, dict) else {}


def _is_vulture_excluded(rel_posix: str, patterns: Sequence[str]) -> bool:
    for raw_pat in patterns:
        pat = raw_pat.replace("\\", "/").strip()
        if not pat:
            continue
        trimmed = pat.strip("/")
        if not trimmed:
            continue
        if any(ch in trimmed for ch in "*?["):
            if (
                match_glob(rel_posix, trimmed)
                or match_glob(rel_posix, f"**/{trimmed}")
                or match_glob(rel_posix, f"{trimmed}/**")
            ):
                return True
        else:
            if rel_posix == trimmed or rel_posix.startswith(f"{trimmed}/") or f"/{trimmed}/" in f"/{rel_posix}/":
                return True
    return False


def _collect_python_files(
    repo_root: Path,
    search_paths: Sequence[str],
    excludes: Sequence[str],
) -> list[str]:
    roots = list(search_paths) if search_paths else ["."]
    collected: list[str] = []
    seen: set[Path] = set()

    for raw_target in roots:
        target = Path(raw_target)
        resolved = target if target.is_absolute() else (repo_root / target)
        if not resolved.exists():
            continue
        if resolved.is_file():
            if resolved.suffix == ".py":
                rel = normalize_posix_path(resolved, repo_root)
                if not _is_vulture_excluded(rel, excludes) and resolved not in seen:
                    seen.add(resolved)
                    collected.append(str(resolved))
            continue
        for dirpath, dirnames, filenames in os.walk(win_long_path(resolved, force=True)):
            base = Path(strip_win_long_path(dirpath))
            kept_dirs: list[str] = []
            for dname in sorted(dirnames):
                if dname in _VULTURE_IGNORED_DIRS:
                    continue
                rel_dir = normalize_posix_path(base / dname, repo_root)
                if _is_vulture_excluded(rel_dir, excludes):
                    continue
                kept_dirs.append(dname)
            dirnames[:] = kept_dirs
            for fname in sorted(filenames):
                if not fname.endswith(".py"):
                    continue
                full = base / fname
                rel = normalize_posix_path(full, repo_root)
                if _is_vulture_excluded(rel, excludes) or full in seen:
                    continue
                seen.add(full)
                collected.append(str(full))
    return collected


def _vulture_finding(
    ctx: CheckContext,
    raw_path: str | Path,
    line_no: int,
    kind: str,
    name: str,
    message: str,
    confidence: int,
) -> Finding:
    rel_path = safe_rel_path(ctx, raw_path)
    rule_id = (
        "L2.PY.VULTURE.UNREACHABLE_CODE"
        if kind == "unreachable_code"
        else f"L2.PY.VULTURE.UNUSED_{kind.upper()}"
    )
    target_desc = f"unreachable code in {rel_path}" if kind == "unreachable_code" else f"unused {kind} '{name}' in {rel_path}"
    return Finding(
        rule_id=rule_id,
        layer="L2_STATIC",
        scope="code",
        severity="error",
        path=rel_path,
        line=max(1, int(line_no)),
        message=f"{message} ({confidence}% confidence).",
        invariant="Python modules must not leave unused functions, classes, methods, imports, or unreachable code.",
        fix_hint=(
            f"Delete {target_desc}, or allow-list it with a reason in pyproject.toml [tool.vulture]."
        ),
    )


def _parse_vulture_output(
    outcome: SubprocessOutcome,
    ctx: CheckContext,
    *,
    min_confidence: int,
    min_variable_confidence: int,
) -> list[Finding]:
    findings: list[Finding] = []
    combined = "\n".join(part for part in (outcome.stdout, outcome.stderr) if part)
    for raw_line in combined.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = _VULTURE_LINE_RE.match(line)
        if not match:
            continue
        conf = int(match.group("conf"))
        kind = match.group("kind") or "unreachable_code"
        if conf < min_confidence:
            continue
        if kind == "variable" and conf < min_variable_confidence:
            continue
        name = match.group("name") or ""
        findings.append(
            _vulture_finding(
                ctx,
                match.group("path"),
                int(match.group("line")),
                kind,
                name,
                match.group("msg").strip(),
                conf,
            )
        )
    if not findings and outcome.returncode not in (0, 3, None):
        findings.append(
            execution_error_finding(
                outcome,
                rule_id="L2.PY.VULTURE.EXEC",
                tool_name="vulture",
                invariant="Python modules must pass vulture dead-code detection cleanly.",
                fix_hint="Run python -m vulture locally to inspect configuration or syntax errors.",
            )
        )
    return findings


@dataclass
class DeadCodeKnipCheck:
    """Run Knip dead-code and unused-export checks when enabled in layer2_static.dead_code."""

    id: str = "l2.dead_code.knip"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return _dead_code_tool_section_from_config(config, "knip")

    def is_diff_relevant(self, ctx: CheckContext) -> bool:
        return _diff_touches_relevant(ctx, _is_knip_relevant_path)

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _dead_code_tool_section(ctx, "knip")
        if sec is None:
            return []
        if not self.is_diff_relevant(ctx):
            return []
        if not sec.get("cmd") and not _has_typescript_project(ctx.repo_root):
            return []

        adapter = ToolAdapter(
            rule_id="L2.TS.KNIP",
            tool_name="knip",
            binary="knip",
            check_node_modules=True,
            install_hint="Install knip: npm install --save-dev knip.",
            invariant="TS/JS repositories must not leave unused files, exports, or dependencies.",
        )

        try:
            resolved, args = _resolve_knip_command(ctx.repo_root, sec.get("cmd"))
        except ValueError as exc:
            return [
                Finding(
                    rule_id="L2.TS.KNIP.CONFIG",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path="guardrail/turbo-layer.yaml",
                    line=None,
                    message=f"Invalid command syntax for 'knip': {exc}",
                    invariant="Configured command for 'knip' must use valid shell-like syntax.",
                    fix_hint="Fix the dead_code.knip.cmd setting in harness configuration.",
                )
            ]

        if resolved is None:
            return [adapter.missing_tool_finding(ctx)]

        final_args = tuple(ensure_flag(args, "--reporter", "json"))
        outcome = adapter.execute(ctx, (*resolved.argv, *final_args))

        if outcome.timed_out:
            return [
                Finding(
                    rule_id="L2.TS.KNIP",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=".",
                    line=None,
                    message=f"Tool 'knip' timed out after {adapter.timeout_seconds:.0f}s.",
                    invariant=adapter.invariant,
                    fix_hint="Check knip.jsonc entry/project patterns and run knip locally.",
                )
            ]

        if outcome.os_error is not None:
            return [adapter.missing_tool_finding(ctx)]

        parsed = _parse_knip_json(outcome, ctx)
        if not parsed and outcome.returncode not in (0, None):
            return [
                execution_error_finding(
                    outcome,
                    rule_id="L2.TS.KNIP.EXEC",
                    tool_name="knip",
                    invariant=adapter.invariant,
                    fix_hint="Run knip locally to inspect configuration or runtime errors.",
                )
            ]
        return cap_findings(parsed, max_per_rule=adapter.max_per_rule)


def _read_python_source(path_str: str) -> str:
    target = win_long_path(path_str)
    try:
        with tokenize.open(target) as handle:
            return handle.read()
    except (SyntaxError, UnicodeError, LookupError):
        with open(target, encoding="utf-8", errors="replace") as handle:
            return handle.read()


def _scan_with_vulture(scanner: Any, py_files: Sequence[str], excludes: Sequence[str]) -> None:
    with (
        warnings.catch_warnings(),
        contextlib.redirect_stdout(io.StringIO()),
        contextlib.redirect_stderr(io.StringIO()),
    ):
        warnings.simplefilter("ignore", SyntaxWarning)
        for py_file in py_files:
            try:
                source = _read_python_source(py_file)
            except OSError:
                continue
            scanner.scan(source, filename=py_file)
        for import_name in sorted({item.name for item in scanner.defined_imports}):
            whitelist_rel = f"whitelists/{import_name}_whitelist.py"
            if _is_vulture_excluded(whitelist_rel, excludes):
                continue
            try:
                whitelist_bytes = pkgutil.get_data("vulture", whitelist_rel)
            except OSError:
                continue
            if whitelist_bytes is not None:
                scanner.scan(whitelist_bytes.decode("utf-8"), filename=whitelist_rel)


@dataclass
class DeadCodeVultureCheck:
    """Run Vulture Python dead-code detection when enabled in layer2_static.dead_code."""

    id: str = "l2.dead_code.vulture"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return _dead_code_tool_section_from_config(config, "vulture")

    def is_diff_relevant(self, ctx: CheckContext) -> bool:
        return _diff_touches_relevant(ctx, _is_vulture_relevant_path)

    def run(self, ctx: CheckContext) -> list[Finding]:
        sec = _dead_code_tool_section(ctx, "vulture")
        if sec is None:
            return []
        if not self.is_diff_relevant(ctx):
            return []

        pyproject_cfg = _load_pyproject_vulture(ctx.repo_root)
        configured_paths = _str_list(sec.get("paths")) or _str_list(pyproject_cfg.get("paths"))
        excludes = _str_list(pyproject_cfg.get("exclude")) + _str_list(sec.get("exclude"))
        ignore_names = _str_list(pyproject_cfg.get("ignore_names")) + _str_list(sec.get("ignore_names"))
        ignore_decorators = _str_list(pyproject_cfg.get("ignore_decorators")) + _str_list(
            sec.get("ignore_decorators")
        )
        min_confidence = int(sec.get("min_confidence", _DEFAULT_VULTURE_MIN_CONFIDENCE))
        min_variable_confidence = int(
            sec.get("min_variable_confidence", _DEFAULT_VULTURE_MIN_VARIABLE_CONFIDENCE)
        )

        py_files = _collect_python_files(ctx.repo_root, configured_paths, excludes)
        if not py_files:
            return []

        adapter = ToolAdapter(
            rule_id="L2.PY.VULTURE",
            tool_name="vulture",
            binary="vulture",
            python_module="vulture",
            install_hint="Install vulture: python -m pip install vulture.",
            invariant="Python modules must not leave unused functions, classes, methods, imports, or unreachable code.",
        )

        if sec.get("cmd"):
            return adapter.run_and_parse(
                ctx,
                configured_cmd=sec.get("cmd"),
                default_args=tuple(py_files),
                parser=lambda out, c: _parse_vulture_output(
                    out,
                    c,
                    min_confidence=min_confidence,
                    min_variable_confidence=min_variable_confidence,
                ),
            )

        try:
            vulture_mod = importlib.import_module("vulture")
        except ImportError:
            return [adapter.missing_tool_finding(ctx)]

        scanner = vulture_mod.Vulture(
            ignore_names=ignore_names or None,
            ignore_decorators=ignore_decorators or None,
        )
        _scan_with_vulture(scanner, py_files, excludes)
        unused_items = scanner.get_unused_code(min_confidence=min_confidence)

        findings: list[Finding] = []
        for item in unused_items:
            kind = str(getattr(item, "typ", "code"))
            conf = int(getattr(item, "confidence", min_confidence))
            if kind == "variable" and conf < min_variable_confidence:
                continue
            findings.append(
                _vulture_finding(
                    ctx,
                    getattr(item, "filename", "."),
                    int(getattr(item, "first_lineno", 1)),
                    kind,
                    str(getattr(item, "name", "")),
                    str(getattr(item, "message", f"unused {kind}")),
                    conf,
                )
            )

        findings.sort(key=lambda f: (f.path, f.line or 0, f.rule_id, f.message))
        return cap_findings(findings, max_per_rule=DEFAULT_MAX_FINDINGS_PER_RULE)


CHECKS: tuple[CheckPlugin, ...] = (
    DeadCodeKnipCheck(),
    DeadCodeVultureCheck(),
)
