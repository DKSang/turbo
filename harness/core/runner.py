"""Auto-discovering check plugin runner and risk-tier classifier."""

from __future__ import annotations

from dataclasses import replace
from datetime import date
import importlib
import importlib.util
from pathlib import Path
import pkgutil
import subprocess
import sys
import time
from types import ModuleType
from typing import Iterable, Literal, Sequence

from harness.core.schema import (
    VALID_FILE_SCOPES,
    VALID_LAYERS,
    VALID_SCOPES,
    CheckContext,
    CheckMode,
    CheckPlugin,
    CheckResult,
    FileScope,
    Finding,
    HarnessConfig,
    RiskTier,
    RiskTiersConfig,
    ScopeFilter,
    match_glob,
    normalize_posix_path,
)

DEFAULT_PLUGIN_PACKAGES: tuple[str, ...] = (
    "harness.core.layer1_arch",
    "harness.core.layer2_static.builtins",
    "harness.core.layer2_static.adapters",
)
DEFAULT_PROJECT_RULES_REL = Path("harness/project/rules")


class HarnessRunnerError(RuntimeError):
    """Raised when plugin discovery, validation, or execution fails."""


def plugin_file_scope(plugin: CheckPlugin) -> FileScope:
    """Return the declared file_scope of a check plugin, defaulting to repo_wide when omitted."""
    raw = getattr(plugin, "file_scope", "repo_wide")
    if raw == "file_scoped":
        return "file_scoped"
    if raw == "repo_wide":
        return "repo_wide"
    raise HarnessRunnerError(f"Plugin {plugin.id!r} has invalid file_scope: {raw!r}")


def _validate_plugin(plugin: object, origin: str) -> CheckPlugin:
    if not isinstance(plugin, CheckPlugin):
        raise HarnessRunnerError(
            f"Invalid check plugin from {origin}: expected CheckPlugin protocol "
            "(id, layer, scope, fast, run)"
        )
    if not isinstance(plugin.id, str) or not plugin.id.strip():
        raise HarnessRunnerError(f"Plugin from {origin} has empty id")
    if plugin.layer not in VALID_LAYERS:
        raise HarnessRunnerError(f"Plugin {plugin.id!r} from {origin} has invalid layer: {plugin.layer!r}")
    if plugin.scope not in VALID_SCOPES:
        raise HarnessRunnerError(f"Plugin {plugin.id!r} from {origin} has invalid scope: {plugin.scope!r}")
    if not isinstance(plugin.fast, bool):
        raise HarnessRunnerError(f"Plugin {plugin.id!r} from {origin} must define bool 'fast'")
    if hasattr(plugin, "file_scope") and getattr(plugin, "file_scope") not in VALID_FILE_SCOPES:
        raise HarnessRunnerError(
            f"Plugin {plugin.id!r} from {origin} has invalid file_scope: {getattr(plugin, 'file_scope')!r}"
        )
    return plugin


def _extract_plugins_from_module(
    module: ModuleType,
    config: HarnessConfig,
    origin: str,
) -> list[CheckPlugin]:
    collected: list[CheckPlugin] = []

    raw_checks = getattr(module, "CHECKS", None)
    if raw_checks is not None:
        if not isinstance(raw_checks, Iterable):
            raise HarnessRunnerError(f"{origin}.CHECKS must be an iterable of CheckPlugin")
        for item in raw_checks:
            collected.append(_validate_plugin(item, origin))

    register_fn = getattr(module, "register_checks", None)
    if register_fn is not None:
        if not callable(register_fn):
            raise HarnessRunnerError(f"{origin}.register_checks must be callable")
        produced = register_fn(config)
        if produced is not None:
            for item in produced:
                collected.append(_validate_plugin(item, origin))

    return collected


def _discover_package_plugins(
    package_name: str,
    config: HarnessConfig,
) -> list[CheckPlugin]:
    try:
        package = importlib.import_module(package_name)
    except ModuleNotFoundError as exc:
        if exc.name == package_name or package_name.startswith(f"{exc.name}."):
            return []
        raise HarnessRunnerError(f"Failed to import plugin package {package_name}: {exc}") from exc

    pkg_paths = getattr(package, "__path__", None)
    if pkg_paths is None:
        return _extract_plugins_from_module(package, config, package_name)

    plugins: list[CheckPlugin] = []
    module_infos = sorted(pkgutil.iter_modules(pkg_paths), key=lambda info: info.name)
    for info in module_infos:
        if info.name.startswith("_"):
            continue
        full_name = f"{package_name}.{info.name}"
        try:
            mod = importlib.import_module(full_name)
        except Exception as exc:
            raise HarnessRunnerError(f"Failed importing check module {full_name}: {exc}") from exc
        plugins.extend(_extract_plugins_from_module(mod, config, full_name))
    return plugins


def _discover_project_rule_plugins(
    rules_dir: Path,
    config: HarnessConfig,
) -> list[CheckPlugin]:
    if not rules_dir.is_dir():
        return []

    plugins: list[CheckPlugin] = []
    for file_path in sorted(rules_dir.glob("*.py")):
        if file_path.name.startswith("_"):
            continue
        mod_name = f"harness_project_rule_{file_path.stem}"
        spec = importlib.util.spec_from_file_location(mod_name, file_path)
        if spec is None or spec.loader is None:
            raise HarnessRunnerError(f"Cannot load project rule module from {file_path}")
        module = importlib.util.module_from_spec(spec)
        sys.modules[mod_name] = module
        try:
            spec.loader.exec_module(module)
        except Exception as exc:
            sys.modules.pop(mod_name, None)
            raise HarnessRunnerError(f"Failed executing project rule {file_path}: {exc}") from exc
        plugins.extend(_extract_plugins_from_module(module, config, str(file_path)))
    return plugins


def discover_checks(
    repo_root: Path,
    config: HarnessConfig,
    *,
    packages: Sequence[str] = DEFAULT_PLUGIN_PACKAGES,
    project_rules_dir: Path | None = None,
) -> list[CheckPlugin]:
    """Auto-discover check plugins from core layer packages and optional project rules."""
    discovered: list[CheckPlugin] = []
    seen_ids: dict[str, str] = {}

    for package_name in packages:
        for plugin in _discover_package_plugins(package_name, config):
            if plugin.id in seen_ids:
                raise HarnessRunnerError(
                    f"Duplicate check plugin id {plugin.id!r} (already registered by {seen_ids[plugin.id]})"
                )
            seen_ids[plugin.id] = package_name
            discovered.append(plugin)

    rules_dir = (
        project_rules_dir
        if project_rules_dir is not None
        else Path(repo_root).resolve() / DEFAULT_PROJECT_RULES_REL
    )
    for plugin in _discover_project_rule_plugins(rules_dir, config):
        if plugin.id in seen_ids:
            raise HarnessRunnerError(
                f"Duplicate check plugin id {plugin.id!r} (already registered by {seen_ids[plugin.id]})"
            )
        seen_ids[plugin.id] = str(rules_dir)
        discovered.append(plugin)

    return discovered


def _parse_porcelain_line(line: str) -> str | None:
    if len(line) < 4:
        return None
    raw_path = line[3:].strip()
    if " -> " in raw_path:
        raw_path = raw_path.split(" -> ", 1)[1].strip()
    if len(raw_path) >= 2 and raw_path[0] == '"' and raw_path[-1] == '"':
        raw_path = raw_path[1:-1]
    return normalize_posix_path(raw_path) if raw_path else None


def get_changed_files(
    repo_root: Path,
    *,
    base_ref: str | None = None,
) -> tuple[str, ...]:
    """Return repo-relative POSIX paths of modified/untracked files via git."""
    root = Path(repo_root).resolve()
    paths: set[str] = set()

    try:
        proc = subprocess.run(
            ["git", "-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall"],
            cwd=str(root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ()

    if proc.returncode == 0:
        for line in proc.stdout.splitlines():
            parsed = _parse_porcelain_line(line)
            if parsed:
                paths.add(parsed)

    if base_ref:
        try:
            diff_proc = subprocess.run(
                [
                    "git",
                    "-c",
                    "core.quotepath=false",
                    "diff",
                    "--name-only",
                    f"{base_ref}...HEAD",
                ],
                cwd=str(root),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                check=False,
            )
            if diff_proc.returncode == 0:
                for line in diff_proc.stdout.splitlines():
                    cleaned = line.strip()
                    if cleaned:
                        paths.add(normalize_posix_path(cleaned))
        except (OSError, subprocess.SubprocessError):
            pass

    return tuple(sorted(paths))


def classify_risk_tier(paths: Sequence[str], risk_tiers: RiskTiersConfig) -> RiskTier:
    """Classify a set of repo-relative paths into Risk Tier 1, 2, or 3."""
    normalized = [normalize_posix_path(p) for p in paths if p and p.strip()]
    if not normalized:
        return 1

    if any(match_glob(p, pat) for p in normalized for pat in risk_tiers.tier3_globs):
        return 3
    if any(match_glob(p, pat) for p in normalized for pat in risk_tiers.tier2_globs):
        return 2
    if risk_tiers.tier1_globs and all(
        any(match_glob(p, pat) for pat in risk_tiers.tier1_globs) for p in normalized
    ):
        return 1
    return 2


def apply_waivers(
    findings: Sequence[Finding],
    ctx: CheckContext,
    *,
    today: date | None = None,
) -> list[Finding]:
    """Attach active (non-expired) exception IDs to matching findings."""
    resolved: list[Finding] = []
    for finding in findings:
        if finding.waived_by is not None:
            resolved.append(finding)
            continue
        exc = ctx.match_exception(finding.rule_id, finding.path, today=today)
        if exc is not None:
            resolved.append(replace(finding, waived_by=exc.id))
        else:
            resolved.append(finding)
    return resolved


def run_checks(
    repo_root: Path,
    config: HarnessConfig,
    *,
    mode: CheckMode = "fast",
    scope: ScopeFilter = "all",
    tier: RiskTier | Literal["auto"] = "auto",
    changed_only: bool = False,
    strict: bool = False,
    plugins: Sequence[CheckPlugin] | None = None,
    changed_files: Sequence[str] | None = None,
    scope_files: Sequence[str] | None = None,
    today: date | None = None,
) -> CheckResult:
    """Discover, filter, execute checks, apply waivers, and aggregate CheckResult."""
    started = time.perf_counter()
    root = Path(repo_root).resolve()

    resolved_changed: tuple[str, ...]
    if changed_files is not None:
        resolved_changed = tuple(sorted(normalize_posix_path(p, root) for p in changed_files))
    elif changed_only or tier == "auto":
        resolved_changed = get_changed_files(root)
    else:
        resolved_changed = ()

    resolved_scope_files: tuple[str, ...] | None = None
    if scope_files is not None:
        resolved_scope_files = tuple(
            sorted({norm for p in scope_files if (norm := normalize_posix_path(p, root))})
        )

    resolved_tier: RiskTier
    if tier == "auto":
        resolved_tier = classify_risk_tier(resolved_changed, config.risk_tiers)
    else:
        resolved_tier = tier

    target_files = resolved_changed if changed_only else ()

    ctx = CheckContext(
        repo_root=root,
        config=config,
        mode=mode,
        scope=scope,
        risk_tier=resolved_tier,
        changed_only=changed_only,
        strict=strict,
        changed_files=resolved_changed,
        target_files=target_files,
        scope_files=None,
    )
    scoped_ctx = (
        CheckContext(
            repo_root=root,
            config=config,
            mode=mode,
            scope=scope,
            risk_tier=resolved_tier,
            changed_only=changed_only,
            strict=strict,
            changed_files=resolved_changed,
            target_files=target_files,
            scope_files=resolved_scope_files,
        )
        if resolved_scope_files is not None
        else None
    )

    available_plugins = (
        list(plugins) if plugins is not None else discover_checks(root, config)
    )

    checks_run: list[str] = []
    checks_skipped: list[str] = []
    raw_findings: list[Finding] = []

    for plugin in available_plugins:
        if mode == "fast" and not plugin.fast:
            checks_skipped.append(plugin.id)
            continue
        if scope != "all" and plugin.scope != scope:
            checks_skipped.append(plugin.id)
            continue

        file_scope = plugin_file_scope(plugin)
        active_ctx = scoped_ctx if (scoped_ctx is not None and file_scope == "file_scoped") else ctx

        checks_run.append(plugin.id)
        try:
            produced = plugin.run(active_ctx)
        except Exception as exc:
            raise HarnessRunnerError(f"Check plugin {plugin.id!r} raised {type(exc).__name__}: {exc}") from exc

        if not isinstance(produced, list) or not all(isinstance(f, Finding) for f in produced):
            raise HarnessRunnerError(
                f"Check plugin {plugin.id!r} must return list[Finding]"
            )
        raw_findings.extend(produced)

    waived_findings = apply_waivers(raw_findings, ctx, today=today)
    duration_ms = (time.perf_counter() - started) * 1000.0

    return CheckResult.from_findings(
        findings=waived_findings,
        checks_run=checks_run,
        checks_skipped=checks_skipped,
        risk_tier=resolved_tier,
        mode=mode,
        scope=scope,
        duration_ms=duration_ms,
        strict=strict,
    )
