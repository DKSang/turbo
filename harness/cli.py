"""Single stdlib CLI entrypoint for the portable 4-layer harness."""

from __future__ import annotations

import argparse
import importlib
import json
from pathlib import Path
import sys
import time
from typing import Iterable, Literal, Sequence

_HARNESS_PARENT = str(Path(__file__).resolve().parent.parent)
if _HARNESS_PARENT not in sys.path:
    sys.path.insert(0, _HARNESS_PARENT)

from harness import __version__ as HARNESS_VERSION
from harness.core.config import (
    DEFAULT_CONFIG_FILENAMES,
    ConfigError,
    compile_policy_json,
    compute_layers_policy_hash,
    load_config,
)
from harness.core.runner import HarnessRunnerError, run_checks, run_layers
from harness.core.turbo_layers import load_repo_config, load_two_layer_configs, with_repo_exceptions
from harness.core.schema import (
    RiskTier,
    SchemaValidationError,
    SubcommandPlugin,
    render_result,
)

SUBCOMMAND_SPECS: dict[str, tuple[str, tuple[str, ...]]] = {
    "verify": (
        "Run Layer 3 runtime, differential, and formal verification contracts",
        (
            "harness.core.layer3_verify.cli",
            "harness.core.layer3_verify.contract",
            "harness.core.layer3_verify",
        ),
    ),
    "audit": (
        "Run Layer 4 governance, waiver, and hygiene audit",
        (
            "harness.core.layer4_prose.garden",
            "harness.core.layer4_prose.cli",
            "harness.core.layer4_prose",
        ),
    ),
    "graduate": (
        "Log incidents and promote recurring failures into structural checks",
        (
            "harness.core.layer4_prose.graduate",
            "harness.core.layer4_prose.cli",
            "harness.core.layer4_prose",
        ),
    ),
    "hook": (
        "Evaluate PreToolUse, PostToolUse, or Git hooks from stdin",
        ("harness.core.hook_runtime",),
    ),
    "sync-hooks": (
        "Compile policy.json and sync cross-agent, Git, and CI hook shims",
        (
            "harness.core.sync.cli",
            "harness.core.sync",
            "harness.core.hook_runtime",
        ),
    ),
    "render": (
        "Render Layer 1 SSOT documents and verify zero drift",
        (
            "harness.core.layer1_arch.ssot_render",
            "harness.core.layer4_prose.agents_gen",
        ),
    ),
    "init": (
        "Detect repository stack and scaffold harness configuration",
        ("harness.core.init_scaffold",),
    ),
}


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _extract_subcommand_plugins(module: object, name: str) -> SubcommandPlugin | None:
    single = getattr(module, "CLI_COMMAND", None)
    if single is not None and isinstance(single, SubcommandPlugin) and single.name == name:
        return single

    multiple = getattr(module, "CLI_COMMANDS", None)
    if multiple is not None and isinstance(multiple, Iterable):
        for item in multiple:
            if isinstance(item, SubcommandPlugin) and item.name == name:
                return item
    return None


def discover_subcommand(
    name: str,
    specs: dict[str, tuple[str, tuple[str, ...]]] = SUBCOMMAND_SPECS,
) -> SubcommandPlugin | None:
    """Dynamically load a SubcommandPlugin for `name` from its candidate modules."""
    spec = specs.get(name)
    if spec is None:
        return None
    _, candidates = spec
    for module_name in candidates:
        try:
            module = importlib.import_module(module_name)
        except ModuleNotFoundError as exc:
            if exc.name == module_name or module_name.startswith(f"{exc.name}."):
                continue
            raise
        plugin = _extract_subcommand_plugins(module, name)
        if plugin is not None:
            return plugin
    return None


def _has_top_level_version(argv: Sequence[str]) -> bool:
    skip_next = False
    for token in argv:
        if skip_next:
            skip_next = False
            continue
        if token in ("--repo-root",):
            skip_next = True
            continue
        if token == "--version":
            return True
        if not token.startswith("-"):
            return False
    return False


def _detect_invoked_command(argv: Sequence[str]) -> str | None:
    skip_next = False
    for token in argv:
        if skip_next:
            skip_next = False
            continue
        if token in ("--repo-root",):
            skip_next = True
            continue
        if token.startswith("-"):
            continue
        return token
    return None


def _resolve_repo_root(explicit: str | None) -> Path:
    if explicit:
        return Path(explicit).resolve()
    cwd = Path.cwd().resolve()
    if any((cwd / fname).is_file() for fname in DEFAULT_CONFIG_FILENAMES):
        return cwd
    return Path(__file__).resolve().parent.parent


def _configure_check_parser(parser: argparse.ArgumentParser) -> None:
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--fast",
        action="store_const",
        const="fast",
        dest="mode",
        help="Run only fast static checks (default).",
    )
    mode_group.add_argument(
        "--full",
        action="store_const",
        const="full",
        dest="mode",
        help="Run all discovered static checks including slow adapters.",
    )
    parser.set_defaults(mode="fast")

    parser.add_argument(
        "--scope",
        choices=("code", "docs", "harness", "all"),
        default="all",
        help="Limit checks to a specific scope (default: all).",
    )
    parser.add_argument(
        "--tier",
        choices=("1", "2", "3", "auto"),
        default="auto",
        help="Risk tier override or auto-classification from changed paths (default: auto).",
    )
    parser.add_argument(
        "--changed-only",
        action="store_true",
        help="Scope checks to git-modified and untracked files.",
    )
    parser.add_argument(
        "--files-from",
        default=None,
        metavar="PATH",
        help="Read repo-relative paths (one per line, or '-' for stdin) to scope file-scoped checks.",
    )
    parser.add_argument(
        "--strict",
        action="store_true",
        help="Treat warnings as failures (exit 1).",
    )
    parser.add_argument(
        "--format",
        choices=("text", "json", "sarif"),
        default="text",
        dest="output_format",
        help="Output diagnostic format (default: text).",
    )
    parser.add_argument(
        "--max-per-rule",
        type=int,
        default=5,
        help="Maximum findings rendered per rule in text format (0 = unlimited, default: 5).",
    )
    parser.add_argument(
        "--config",
        default=None,
        help="Explicit path to harness.yaml or harness.json.",
    )
    parser.add_argument(
        "--repo-root",
        default=None,
        dest="check_repo_root",
        help="Repository root directory override.",
    )
    parser.add_argument(
        "--config-root",
        default=None,
        metavar="DIR",
        help="Directory the configuration's own files (extends, exceptions file) resolve against "
        "(default: the repo root).",
    )
    parser.add_argument(
        "--repo-config",
        default=None,
        metavar="PATH",
        help="A target repo's guardrail configuration. Validated so it cannot switch off a Turbo "
        "layer, and the exceptions it declares apply to this run too (two-layer guardrail).",
    )
    parser.add_argument(
        "--compile-policy",
        default=None,
        metavar="PATH",
        help="Write compiled policy JSON to PATH (no file written unless specified).",
    )
    parser.add_argument(
        "--diff-from",
        default=None,
        metavar="PATH",
        help="JSON file (or '-' for stdin) with {files, modified_existing, deleted} relative to base.",
    )


def _run_check_command(args: argparse.Namespace, repo_root: Path) -> int:
    effective_root = _resolve_repo_root(args.check_repo_root) if args.check_repo_root else repo_root
    config_path = Path(args.config) if args.config else None

    config = load_config(
        effective_root,
        config_path=config_path,
        config_root=Path(args.config_root) if args.config_root else None,
    )
    if args.repo_config:
        config = with_repo_exceptions(config, load_repo_config(Path(args.repo_config).resolve()))

    if args.compile_policy:
        out_path = Path(args.compile_policy)
        if not out_path.is_absolute():
            out_path = effective_root / out_path
        compile_policy_json(config, out_path)

    tier_arg: RiskTier | Literal["auto"]
    if args.tier == "auto":
        tier_arg = "auto"
    else:
        tier_int = int(args.tier)
        if tier_int == 1:
            tier_arg = 1
        elif tier_int == 2:
            tier_arg = 2
        else:
            tier_arg = 3

    scope_files, diff_modified_existing, diff_deleted = _read_diff_or_scope_args(args)

    result = run_checks(
        effective_root,
        config,
        mode=args.mode,
        scope=args.scope,
        tier=tier_arg,
        changed_only=bool(args.changed_only),
        strict=bool(args.strict),
        scope_files=scope_files,
        diff_modified_existing=diff_modified_existing,
        diff_deleted=diff_deleted,
    )

    max_per_rule = None if args.max_per_rule <= 0 else args.max_per_rule
    rendered = render_result(result, fmt=args.output_format, max_per_rule=max_per_rule)
    print(rendered)
    return result.exit_code


def _parse_tier_arg(raw_tier: str) -> RiskTier | Literal["auto"]:
    if raw_tier == "auto":
        return "auto"
    tier_int = int(raw_tier)
    if tier_int == 1:
        return 1
    if tier_int == 2:
        return 2
    return 3


def _read_scope_files_arg(files_from: str | None) -> list[str] | None:
    if files_from is None:
        return None
    if files_from == "-":
        raw_files = sys.stdin.read()
    else:
        files_path = Path(files_from)
        if not files_path.is_file():
            raise HarnessRunnerError(f"Files list not found: {files_from}")
        raw_files = files_path.read_text(encoding="utf-8")
    return [line.rstrip("\r\n") for line in raw_files.splitlines() if line.strip()]


def _read_diff_or_scope_args(
    args: argparse.Namespace,
) -> tuple[list[str] | None, list[str] | None, list[str] | None]:
    diff_from = getattr(args, "diff_from", None)
    if diff_from is None:
        return _read_scope_files_arg(args.files_from), None, None
    if diff_from == "-":
        raw_json = sys.stdin.read()
    else:
        diff_path = Path(diff_from)
        if not diff_path.is_file():
            raise HarnessRunnerError(f"Diff summary file not found: {diff_from}")
        raw_json = diff_path.read_text(encoding="utf-8")
    try:
        parsed = json.loads(raw_json)
    except json.JSONDecodeError as exc:
        raise HarnessRunnerError(f"Invalid JSON for --diff-from: {exc}") from exc
    if not isinstance(parsed, dict):
        raise HarnessRunnerError("--diff-from payload must be a JSON object")
    files_raw = parsed.get("files")
    mod_raw = parsed.get("modified_existing")
    del_raw = parsed.get("deleted")
    if not isinstance(files_raw, list) or not isinstance(mod_raw, list) or not isinstance(del_raw, list):
        raise HarnessRunnerError("--diff-from payload must define list fields: files, modified_existing, deleted")
    return (
        [str(x) for x in files_raw if isinstance(x, str) and x.strip()],
        [str(x) for x in mod_raw if isinstance(x, str) and x.strip()],
        [str(x) for x in del_raw if isinstance(x, str) and x.strip()],
    )


def _run_check_layers_command(args: argparse.Namespace, repo_root: Path) -> int:
    started = time.perf_counter()
    effective_root = _resolve_repo_root(args.check_repo_root) if args.check_repo_root else repo_root
    turbo_config = Path(args.config) if args.config else None
    turbo_config_root = Path(args.config_root) if args.config_root else None
    repo_config = Path(args.repo_config) if args.repo_config else None

    layer_configs = load_two_layer_configs(
        effective_root,
        turbo_config_path=turbo_config,
        turbo_config_root=turbo_config_root,
        repo_config_path=repo_config,
    )
    tier_arg = _parse_tier_arg(args.tier)
    scope_files, diff_modified_existing, diff_deleted = _read_diff_or_scope_args(args)

    results = run_layers(
        effective_root,
        layer_configs,
        mode=args.mode,
        scope=args.scope,
        tier=tier_arg,
        changed_only=bool(args.changed_only),
        strict=bool(args.strict),
        scope_files=scope_files,
        diff_modified_existing=diff_modified_existing,
        diff_deleted=diff_deleted,
    )

    total_ms = round((time.perf_counter() - started) * 1000.0, 2)
    exit_code = 1 if any(res.exit_code != 0 for res in results.values()) else 0
    payload = {
        "schema_version": 1,
        "status": "pass" if exit_code == 0 else "fail",
        "exit_code": exit_code,
        "duration_ms": total_ms,
        "policy_hash": compute_layers_policy_hash(layer_configs),
        "layers": [
            {"layer": name, **res.to_dict()}
            for name, res in results.items()
        ],
    }
    print(json.dumps(payload, indent=2, ensure_ascii=False))
    return exit_code


def _configure_policy_hash_parser(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--config",
        default=None,
        help="Explicit path to Turbo guardrail configuration.",
    )
    parser.add_argument(
        "--config-root",
        default=None,
        metavar="DIR",
        help="Directory the Turbo configuration's own files resolve against.",
    )
    parser.add_argument(
        "--repo-config",
        default=None,
        metavar="PATH",
        help="Optional target repo guardrail configuration path.",
    )
    parser.add_argument(
        "--today",
        default=None,
        metavar="YYYY-MM-DD",
        help="Override the UTC calendar date included when active exceptions exist.",
    )


def _run_policy_hash_command(args: argparse.Namespace, repo_root: Path) -> int:
    turbo_config = Path(args.config) if args.config else None
    turbo_config_root = Path(args.config_root) if args.config_root else None
    repo_config = Path(args.repo_config) if args.repo_config else None

    layer_configs = load_two_layer_configs(
        repo_root,
        turbo_config_path=turbo_config,
        turbo_config_root=turbo_config_root,
        repo_config_path=repo_config,
    )
    policy_hash = compute_layers_policy_hash(layer_configs, today=args.today)
    payload = {
        "schema_version": 1,
        "policy_hash": policy_hash,
        "layers": [name for name, _ in layer_configs],
        "has_exceptions": any(bool(cfg.exceptions) for _, cfg in layer_configs),
        "watched_files": sorted({p for _, cfg in layer_configs for p in cfg.watched_files}),
    }
    print(json.dumps(payload, indent=2, ensure_ascii=False))
    return 0


def _make_uninstalled_handler(cmd_name: str, candidates: tuple[str, ...]):
    def _handler(_args: argparse.Namespace, _repo_root: Path) -> int:
        locs = ", ".join(candidates)
        print(
            f"Subcommand '{cmd_name}' is not yet installed "
            f"(expected CLI_COMMAND plugin in: {locs}).",
            file=sys.stderr,
        )
        return 2

    return _handler


def build_parser(
    invoked_command: str | None = None,
    specs: dict[str, tuple[str, tuple[str, ...]]] = SUBCOMMAND_SPECS,
    *,
    resolved_plugin: SubcommandPlugin | None = None,
) -> argparse.ArgumentParser:
    """Build top-level CLI parser with dynamic plugin loading for the invoked subcommand."""
    parser = argparse.ArgumentParser(
        prog="harness",
        description="Portable 4-layer guardrail harness CLI.",
    )
    parser.add_argument(
        "--version",
        action="version",
        version=f"harness {HARNESS_VERSION}",
    )
    parser.add_argument(
        "--repo-root",
        default=None,
        help="Repository root directory (defaults to current repo containing harness.yaml).",
    )

    subparsers = parser.add_subparsers(dest="command", required=True)

    check_parser = subparsers.add_parser(
        "check",
        help="Run Layer 1 and Layer 2 static checks.",
    )
    _configure_check_parser(check_parser)
    check_parser.set_defaults(_handler=_run_check_command)

    check_layers_parser = subparsers.add_parser(
        "check-layers",
        help="Run Turbo and target-repo guardrail layers in one deduplicated pass.",
    )
    _configure_check_parser(check_layers_parser)
    check_layers_parser.set_defaults(_handler=_run_check_layers_command)

    policy_hash_parser = subparsers.add_parser(
        "policy-hash",
        help="Compute the canonical SHA-256 of the resolved effective guardrail policy.",
    )
    _configure_policy_hash_parser(policy_hash_parser)
    policy_hash_parser.set_defaults(_handler=_run_policy_hash_command)

    for cmd_name, (default_help, candidates) in specs.items():
        if cmd_name == invoked_command:
            plugin = (
                resolved_plugin
                if resolved_plugin is not None
                else discover_subcommand(cmd_name, specs=specs)
            )
        else:
            plugin = None
        if plugin is not None:
            sub = subparsers.add_parser(cmd_name, help=plugin.help)
            plugin.configure_parser(sub)
            sub.set_defaults(_handler=plugin.run)
        else:
            sub = subparsers.add_parser(cmd_name, help=default_help)
            sub.set_defaults(_handler=_make_uninstalled_handler(cmd_name, candidates))

    return parser


def main(
    argv: Sequence[str] | None = None,
    *,
    specs: dict[str, tuple[str, tuple[str, ...]]] = SUBCOMMAND_SPECS,
) -> int:
    """CLI entrypoint returning process exit code (0 pass, 1 fail, 2 error/uninstalled)."""
    _configure_stdio()
    arg_list = list(sys.argv[1:] if argv is None else argv)
    invoked = _detect_invoked_command(arg_list)

    try:
        plugin = discover_subcommand(invoked, specs=specs) if invoked in specs else None
        if (
            invoked in specs
            and plugin is None
            and not _has_top_level_version(arg_list)
            and not any(tok in ("-h", "--help") for tok in arg_list)
        ):
            return _make_uninstalled_handler(invoked, specs[invoked][1])(
                argparse.Namespace(),
                _resolve_repo_root(None),
            )

        parser = build_parser(
            invoked_command=invoked,
            specs=specs,
            resolved_plugin=plugin,
        )
        args = parser.parse_args(arg_list)
        repo_root = _resolve_repo_root(args.repo_root)
        handler = getattr(args, "_handler", None)
        if handler is None:
            parser.print_help()
            return 2
        return int(handler(args, repo_root))
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2
    except (ConfigError, HarnessRunnerError, SchemaValidationError) as exc:
        print(f"harness error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
