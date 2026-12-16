"""Auto-discovering check plugin runner and risk-tier classifier."""

from __future__ import annotations

from dataclasses import replace
from datetime import date
import importlib
import importlib.util
import json
from pathlib import Path
import pkgutil
import re
import subprocess
import sys
import time
from types import ModuleType
from typing import Any, Iterable, Literal, Mapping, Sequence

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
    diff_modified_existing: Sequence[str] | None = None,
    diff_deleted: Sequence[str] | None = None,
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
    resolved_diff_deleted: tuple[str, ...] | None = (
        tuple(sorted({norm for p in diff_deleted if (norm := normalize_posix_path(p, root))}))
        if diff_deleted is not None
        else None
    )
    resolved_diff_modified_existing: tuple[str, ...] | None = (
        tuple(
            sorted(
                {norm for p in diff_modified_existing if (norm := normalize_posix_path(p, root))}
            )
        )
        if diff_modified_existing is not None
        else None
    )
    resolved_diff_files: tuple[str, ...] | None = (
        resolved_scope_files if (resolved_scope_files is not None and resolved_diff_deleted is not None) else None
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
        diff_files=resolved_diff_files,
        diff_modified_existing=resolved_diff_modified_existing if resolved_diff_files is not None else None,
        diff_deleted=resolved_diff_deleted if resolved_diff_files is not None else None,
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
            diff_files=resolved_diff_files,
            diff_modified_existing=resolved_diff_modified_existing if resolved_diff_files is not None else None,
            diff_deleted=resolved_diff_deleted if resolved_diff_files is not None else None,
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


_DEFAULT_QUARANTINE_GLOBS: tuple[str, ...] = ("tmp_*", "debug_*", "*.tmp", "*.bak")
_DEFAULT_TODO_TICKET_PATTERN = r"(AB#\d+|GH#\d+|#\d+|[A-Z]+-\d+)"
_FORBIDDEN_COMMENT_RULE_ID = "L2.COMMENT.FORBIDDEN"
_DEFAULT_MD_LINK_ROOTS: tuple[str, ...] = ("docs", "README.md")
_DEFAULT_MD_LINK_PREFIXES: tuple[str, ...] = (
    "docs/",
    "src/",
    "scripts/",
    "harness/",
    "tests/",
    "evidence/",
    "verify/runs/",
)


def _norm_str_list(raw: object, default: Sequence[str] = ()) -> list[str]:
    if raw is None:
        return list(default)
    if isinstance(raw, (list, tuple)):
        return [str(x) for x in raw if isinstance(x, (str, int, float))]
    return list(default)


def _code_roots_key(config: HarnessConfig) -> list[str] | None:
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
    return sorted(roots) if roots else None


def _secrets_globs_key(config: HarnessConfig) -> dict[str, Any]:
    sec = config.layer2_static.get("secrets_hygiene")
    raw_deny = sec.get("deny_read_write_globs") if isinstance(sec, Mapping) else None
    raw_allow = sec.get("allow_example_globs") if isinstance(sec, Mapping) else None
    return {
        "deny": list(raw_deny) if isinstance(raw_deny, list) and raw_deny else None,
        "allow": list(raw_allow) if isinstance(raw_allow, list) else None,
    }


def _enabled_section_or_none(config: HarnessConfig, key: str) -> Any:
    sec = config.layer2_static.get(key)
    if not isinstance(sec, Mapping) or sec.get("enabled") is False:
        return None
    return sec


def _has_invalid_banned_regex(entries: Sequence[object]) -> bool:
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        raw_regex = entry.get("regex")
        if isinstance(raw_regex, str) and raw_regex:
            try:
                re.compile(raw_regex)
            except re.error:
                return True
    return False


def _has_invalid_regex(raw_pattern: object) -> bool:
    if not isinstance(raw_pattern, str) or not raw_pattern.strip():
        return False
    try:
        re.compile(raw_pattern)
    except re.error:
        return True
    return False


def _full_rule_config_payload(config: HarnessConfig, risk_tier: RiskTier | None = None) -> dict[str, Any]:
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


def _comments_slop_payload(config: HarnessConfig, *, forbid_comments: bool | None = None) -> dict[str, Any]:
    cfg = config.layer2_static.get("comments_slop")
    require_ticket = True
    ticket_pattern = _DEFAULT_TODO_TICKET_PATTERN
    effective_forbid = False
    if isinstance(cfg, Mapping):
        if isinstance(cfg.get("require_ticket_for_todo"), bool):
            require_ticket = cfg["require_ticket_for_todo"]
        if isinstance(cfg.get("ticket_pattern"), str) and cfg["ticket_pattern"].strip():
            ticket_pattern = cfg["ticket_pattern"]
        effective_forbid = cfg.get("forbid_comments") is True
    return {
        "require_ticket": require_ticket,
        "ticket_pattern": ticket_pattern,
        "forbid_comments": effective_forbid if forbid_comments is None else forbid_comments,
        "code_roots": _code_roots_key(config),
        "secrets_globs": _secrets_globs_key(config),
    }


def _effective_config_payload(plugin_id: str, config: HarnessConfig, risk_tier: RiskTier) -> Any:
    if plugin_id == "L1.BAN.PATTERNS":
        raw_list = config.layer1_arch.get("banned_patterns")
        entries = list(raw_list) if isinstance(raw_list, list) else []
        return {
            "banned_patterns": entries,
            "source_path": (config.source_path or "harness.yaml") if _has_invalid_banned_regex(entries) else "",
        }
    if plugin_id == "L1.BAN.PROTECTED_BASELINE":
        return list(config.anti_tamper.protected_baseline_paths)
    if plugin_id == "L1.DEP.GRAPH":
        return {
            "dependency_graph": config.layer1_arch.get("dependency_graph"),
            "extra_rules": config.layer1_arch.get("extra_rules"),
        }
    if plugin_id == "L1.SSOT.DRIFT":
        renders = config.layer1_arch.get("ssot_renders")
        if not isinstance(renders, list) or not renders:
            return None
        return _full_rule_config_payload(config)
    if plugin_id == "L1.TAX.DOC_LAYOUT":
        raw_cfg = config.layer1_arch.get("doc_taxonomy")
        if not isinstance(raw_cfg, Mapping) or not raw_cfg:
            return {}
        return {
            "doc_taxonomy": raw_cfg,
            "source_path": (config.source_path or "harness.yaml")
            if _has_invalid_regex(raw_cfg.get("filename_pattern"))
            else "",
        }
    if plugin_id == "L1.TAX.QUARANTINE":
        sec = config.layer2_static.get("secrets_hygiene")
        raw_temp = sec.get("forbid_temp_globs") if isinstance(sec, Mapping) else None
        extra_temp: list[str] = []
        if isinstance(raw_temp, str) and raw_temp.strip():
            extra_temp = [raw_temp]
        elif isinstance(raw_temp, (list, tuple)):
            extra_temp = [item.strip() for item in raw_temp if isinstance(item, str) and item.strip()]
        quarantine_globs = list(_DEFAULT_QUARANTINE_GLOBS)
        for pat in extra_temp:
            if pat not in quarantine_globs:
                quarantine_globs.append(pat)
        doc_cfg = config.layer1_arch.get("doc_taxonomy")
        doc_forbid = doc_cfg.get("forbid_committed_globs") if isinstance(doc_cfg, Mapping) and doc_cfg else None
        return {"quarantine_globs": quarantine_globs, "doc_forbid": doc_forbid}
    if plugin_id == "comments_slop":
        return _comments_slop_payload(config)
    if plugin_id == "escape_hatches":
        return {
            "escape_hatches": config.layer2_static.get("escape_hatches"),
            "code_roots": _code_roots_key(config),
            "secrets_globs": _secrets_globs_key(config),
        }
    if plugin_id == "l2.doc_evidence":
        sec = config.layer2_static.get("doc_evidence")
        return sec if isinstance(sec, Mapping) else {}
    if plugin_id == "l2.markdown_links":
        sec = config.layer2_static.get("markdown_links")
        if not isinstance(sec, Mapping):
            return {
                "roots": list(_DEFAULT_MD_LINK_ROOTS),
                "require_relative_links": True,
                "verify_backticked_repo_paths": True,
                "backtick_path_prefixes": list(_DEFAULT_MD_LINK_PREFIXES),
                "exclude_globs": [],
            }
        return {
            "roots": _norm_str_list(sec.get("roots"), _DEFAULT_MD_LINK_ROOTS),
            "require_relative_links": bool(sec.get("require_relative_links", True)),
            "verify_backticked_repo_paths": bool(sec.get("verify_backticked_repo_paths", True)),
            "backtick_path_prefixes": _norm_str_list(sec.get("backtick_path_prefixes"), _DEFAULT_MD_LINK_PREFIXES),
            "exclude_globs": _norm_str_list(sec.get("exclude_globs")),
        }
    if plugin_id == "secrets_hygiene_paths":
        return _secrets_globs_key(config)
    if plugin_id == "secrets_hygiene_literals":
        sec = config.layer2_static.get("secrets_hygiene")
        py_cfg = config.layer2_static.get("python")
        py_paths = py_cfg.get("paths") if isinstance(py_cfg, Mapping) else None
        return {
            "secrets_globs": _secrets_globs_key(config),
            "scan_paths": sec.get("scan_paths") if isinstance(sec, Mapping) else None,
            "python_paths": py_paths,
        }
    if plugin_id in ("fabric_bi", "fabric_bi_doc_symbols"):
        return _enabled_section_or_none(config, "fabric_bi")
    if plugin_id.startswith("l2.python."):
        return _enabled_section_or_none(config, "python")
    if plugin_id.startswith("l2.ts."):
        return _enabled_section_or_none(config, "typescript")
    if plugin_id.startswith("l2.sql."):
        return _enabled_section_or_none(config, "sql")
    if plugin_id == "l2.ast_grep":
        sec = config.layer2_static.get("ast_grep")
        return sec if isinstance(sec, Mapping) else {}
    if plugin_id in ("l2.dead_code.knip", "l2.dead_code.vulture"):
        tool_key = plugin_id.rsplit(".", 1)[1]
        dead_sec = _enabled_section_or_none(config, "dead_code")
        if not isinstance(dead_sec, Mapping):
            return None
        tool_sec = dead_sec.get(tool_key)
        if not isinstance(tool_sec, Mapping) or tool_sec.get("enabled") is not True:
            return None
        return tool_sec
    return _full_rule_config_payload(config, risk_tier=risk_tier)


def _canonical_json(payload: Any) -> str:
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def check_effective_config_key(plugin: CheckPlugin, config: HarnessConfig, risk_tier: RiskTier) -> str:
    """Return a canonical JSON key for the effective configuration that governs `plugin`."""
    return _canonical_json(_effective_config_payload(plugin.id, config, risk_tier))


def _project_cached_findings(
    plugin_id: str,
    config: HarnessConfig,
    file_scope: FileScope,
    executed: Mapping[tuple[str, str, FileScope], list[Finding]],
) -> list[Finding] | None:
    if plugin_id != "comments_slop":
        return None
    payload = _comments_slop_payload(config)
    if payload["forbid_comments"]:
        return None
    superset_key = (
        plugin_id,
        _canonical_json(_comments_slop_payload(config, forbid_comments=True)),
        file_scope,
    )
    superset_findings = executed.get(superset_key)
    if superset_findings is None:
        return None
    return [f for f in superset_findings if f.rule_id != _FORBIDDEN_COMMENT_RULE_ID]


def run_layers(
    repo_root: Path,
    layers: Sequence[tuple[str, HarnessConfig]],
    *,
    mode: CheckMode = "fast",
    scope: ScopeFilter = "all",
    tier: RiskTier | Literal["auto"] = "auto",
    changed_only: bool = False,
    strict: bool = False,
    plugins: Sequence[CheckPlugin] | None = None,
    changed_files: Sequence[str] | None = None,
    scope_files: Sequence[str] | None = None,
    diff_modified_existing: Sequence[str] | None = None,
    diff_deleted: Sequence[str] | None = None,
    today: date | None = None,
) -> dict[str, CheckResult]:
    """Run multiple guardrail layers in one pass, deduplicating checks with identical effective config."""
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
    resolved_diff_deleted: tuple[str, ...] | None = (
        tuple(sorted({norm for p in diff_deleted if (norm := normalize_posix_path(p, root))}))
        if diff_deleted is not None
        else None
    )
    resolved_diff_modified_existing: tuple[str, ...] | None = (
        tuple(
            sorted(
                {norm for p in diff_modified_existing if (norm := normalize_posix_path(p, root))}
            )
        )
        if diff_modified_existing is not None
        else None
    )
    resolved_diff_files: tuple[str, ...] | None = (
        resolved_scope_files if (resolved_scope_files is not None and resolved_diff_deleted is not None) else None
    )

    target_files = resolved_changed if changed_only else ()
    has_project_rules = (root / DEFAULT_PROJECT_RULES_REL).is_dir()
    shared_plugins: list[CheckPlugin] | None = None

    executed: dict[tuple[str, str, FileScope], list[Finding]] = {}
    results: dict[str, CheckResult] = {}

    for layer_name, config in layers:
        layer_started = time.perf_counter()
        resolved_tier: RiskTier = (
            classify_risk_tier(resolved_changed, config.risk_tiers) if tier == "auto" else tier
        )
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
            diff_files=resolved_diff_files,
            diff_modified_existing=resolved_diff_modified_existing if resolved_diff_files is not None else None,
            diff_deleted=resolved_diff_deleted if resolved_diff_files is not None else None,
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
                diff_files=resolved_diff_files,
                diff_modified_existing=resolved_diff_modified_existing if resolved_diff_files is not None else None,
                diff_deleted=resolved_diff_deleted if resolved_diff_files is not None else None,
            )
            if resolved_scope_files is not None
            else None
        )

        if plugins is not None:
            available_plugins = list(plugins)
        elif not has_project_rules:
            if shared_plugins is None:
                shared_plugins = discover_checks(root, config)
            available_plugins = shared_plugins
        else:
            available_plugins = discover_checks(root, config)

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
            cache_key = (
                plugin.id,
                check_effective_config_key(plugin, config, resolved_tier),
                file_scope,
            )
            checks_run.append(plugin.id)

            if cache_key in executed:
                produced = executed[cache_key]
            else:
                projected = _project_cached_findings(plugin.id, config, file_scope, executed)
                if projected is not None:
                    produced = projected
                    executed[cache_key] = produced
                else:
                    active_ctx = scoped_ctx if (scoped_ctx is not None and file_scope == "file_scoped") else ctx
                    try:
                        produced = plugin.run(active_ctx)
                    except Exception as exc:
                        raise HarnessRunnerError(
                            f"Check plugin {plugin.id!r} raised {type(exc).__name__}: {exc}"
                        ) from exc
                    if not isinstance(produced, list) or not all(isinstance(f, Finding) for f in produced):
                        raise HarnessRunnerError(f"Check plugin {plugin.id!r} must return list[Finding]")
                    executed[cache_key] = produced

            raw_findings.extend(produced)

        waived_findings = apply_waivers(raw_findings, ctx, today=today)
        layer_duration_ms = (time.perf_counter() - layer_started) * 1000.0
        results[layer_name] = CheckResult.from_findings(
            findings=waived_findings,
            checks_run=checks_run,
            checks_skipped=checks_skipped,
            risk_tier=resolved_tier,
            mode=mode,
            scope=scope,
            duration_ms=layer_duration_ms,
            strict=strict,
        )

    return results
