"""CLI plugin for `harness verify` discovered dynamically by `harness/cli.py`."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from typing import Any
import uuid

from harness.core.config import ConfigError, load_config
from harness.core.layer3_verify.contract import (
    LIVE_SCOPES,
    ContractError,
    ContractExecutionResult,
    DirtyWorktreeError,
    LiveExecutionRefusedError,
    LockContentionError,
    execute_contract,
    load_contracts,
    order_contracts,
    record_blocked_contract,
)
from harness.core.layer3_verify.evidence_packet import (
    EvidenceValidationError,
    verify_evidence_packet,
)
from harness.core.layer3_verify.feature_map import (
    DEFAULT_FEATURE_MAP_REL,
    FeatureMapError,
    FeatureMapValidationResult,
    validate_feature_map,
)
from harness.core.schema import HarnessConfig

DEFAULT_EVIDENCE_DIR_REL = "verify/evidence_packets"


def _resolve_feature_map_path(repo_root: Path, config: HarnessConfig) -> Path:
    raw = config.layer3_verify.get("feature_map", DEFAULT_FEATURE_MAP_REL.as_posix())
    candidate = Path(str(raw))
    return candidate.resolve() if candidate.is_absolute() else (repo_root / candidate).resolve()


def _resolve_default_out_dir(
    repo_root: Path,
    config: HarnessConfig,
    contract_id: str,
    run_id: str,
) -> Path:
    base_rel = str(config.layer3_verify.get("evidence_dir", DEFAULT_EVIDENCE_DIR_REL))
    base_path = Path(base_rel)
    resolved_base = base_path.resolve() if base_path.is_absolute() else (repo_root / base_path).resolve()
    return resolved_base / contract_id / run_id


def _print_feature_map_text(fmap_result: FeatureMapValidationResult) -> None:
    if fmap_result.valid:
        print(
            f"feature_map VALID: {fmap_result.source_path} "
            f"({fmap_result.feature_count} features, 0 issues)"
        )
    else:
        print(
            f"feature_map INVALID: {fmap_result.source_path} "
            f"({len(fmap_result.issues)} issue(s))",
            file=sys.stderr,
        )
        for issue in fmap_result.issues:
            print(
                f"  - [{issue.rule_id}] {issue.feature_id}.{issue.field}: {issue.message}",
                file=sys.stderr,
            )


class VerifySubcommand:
    """SubcommandPlugin implementation for `harness verify`."""

    name = "verify"
    help = "Run Layer 3 verification contracts, audit feature_map.yaml, or verify Evidence Packets."

    def configure_parser(self, parser: argparse.ArgumentParser) -> None:
        parser.add_argument(
            "--contract",
            default=None,
            help="Contract ID to execute, or 'all' to execute all contracts in dependency order.",
        )
        parser.add_argument(
            "--allow-live",
            action="store_true",
            help="Explicitly allow live_lab, staging, or prod verification contracts.",
        )
        parser.add_argument(
            "--out",
            default=None,
            metavar="DIR",
            help="Output directory for evidence_packet.json, evidence_packet.md, and logs.",
        )
        parser.add_argument(
            "--require-clean",
            action="store_true",
            help="Refuse execution if the git working tree has uncommitted changes.",
        )
        parser.add_argument(
            "--check-feature-map",
            action="store_true",
            help="Validate feature_map.yaml paths, offline tests, contracts, and docs.",
        )
        parser.add_argument(
            "--verify-packet",
            default=None,
            metavar="PATH",
            help="Verify SHA-256 integrity of an existing evidence_packet.json file.",
        )
        parser.add_argument(
            "--verify-artifacts",
            action="store_true",
            help="When used with --verify-packet, also re-hash all referenced artifact files.",
        )
        parser.add_argument(
            "--list",
            action="store_true",
            dest="list_contracts",
            help="List all declared verification contracts and exit.",
        )
        parser.add_argument(
            "--config",
            default=None,
            help="Explicit path to harness.yaml or harness.json.",
        )
        parser.add_argument(
            "--format",
            choices=("text", "json"),
            default="text",
            dest="output_format",
            help="Output format (default: text).",
        )

    def run(self, args: argparse.Namespace, repo_root: Path) -> int:
        root = Path(repo_root).resolve()
        config_path = Path(args.config) if getattr(args, "config", None) else None

        if getattr(args, "verify_packet", None):
            packet_path = Path(args.verify_packet)
            if not packet_path.is_absolute():
                packet_path = (root / packet_path).resolve()
            ver = verify_evidence_packet(
                packet_path,
                verify_artifacts=bool(getattr(args, "verify_artifacts", False)),
            )
            if args.output_format == "json":
                print(json.dumps(ver.to_dict(), indent=2, ensure_ascii=False))
            else:
                if ver.valid:
                    print(f"Evidence packet VALID: {ver.packet_path} (sha256={ver.actual_sha256[:16]})")
                else:
                    print(f"Evidence packet INVALID: {ver.packet_path}", file=sys.stderr)
                    for err in ver.errors:
                        print(f"  - {err}", file=sys.stderr)
            return 0 if ver.valid else 1

        try:
            config = load_config(root, config_path=config_path)
            contracts = load_contracts(root, config=config)
        except (ConfigError, ContractError) as exc:
            print(f"harness verify error: {exc}", file=sys.stderr)
            return 2

        if getattr(args, "list_contracts", False):
            ordered = order_contracts(contracts)
            if args.output_format == "json":
                print(
                    json.dumps(
                        {"contracts": [c.to_dict() for c in ordered]},
                        indent=2,
                        ensure_ascii=False,
                    )
                )
            else:
                for item in ordered:
                    lock_tag = f" lock={item.exclusive_lock}" if item.exclusive_lock else ""
                    bench_tag = " benchmark_checklist=required" if item.benchmark_checklist_required else ""
                    print(f"{item.id} [scope={item.scope}, tier=T{item.risk_tier}{lock_tag}{bench_tag}]")
            return 0

        fmap_result: FeatureMapValidationResult | None = None
        fmap_path = _resolve_feature_map_path(root, config)
        if getattr(args, "check_feature_map", False):
            try:
                fmap_result = validate_feature_map(
                    root,
                    feature_map_path=fmap_path,
                    known_contracts=contracts.keys(),
                )
            except FeatureMapError as exc:
                print(f"harness verify feature_map error: {exc}", file=sys.stderr)
                return 2
            if not getattr(args, "contract", None):
                if args.output_format == "json":
                    print(json.dumps(fmap_result.to_dict(), indent=2, ensure_ascii=False))
                else:
                    _print_feature_map_text(fmap_result)
                return 0 if fmap_result.valid else 1

        contract_arg = getattr(args, "contract", None)
        if not contract_arg:
            print(
                "harness verify error: specify --contract <id|all>, --list, "
                "--check-feature-map, or --verify-packet <path>.",
                file=sys.stderr,
            )
            return 2

        if fmap_result is None and fmap_path.is_file():
            try:
                fmap_result = validate_feature_map(
                    root,
                    feature_map_path=fmap_path,
                    known_contracts=contracts.keys(),
                )
            except FeatureMapError:
                fmap_result = None

        try:
            if contract_arg == "all":
                selected = order_contracts(contracts)
            else:
                if contract_arg not in contracts:
                    available = ", ".join(sorted(contracts.keys()))
                    raise ContractError(
                        f"Unknown contract '{contract_arg}'. Available contracts: {available}"
                    )
                selected = [contracts[contract_arg]]
        except ContractError as exc:
            print(f"harness verify error: {exc}", file=sys.stderr)
            return 2

        allow_live = bool(getattr(args, "allow_live", False))
        require_clean = bool(getattr(args, "require_clean", False))
        explicit_out = Path(args.out).resolve() if getattr(args, "out", None) else None

        skipped_live: list[str] = []
        if contract_arg == "all" and not allow_live:
            skipped_live = [c.id for c in selected if c.scope in LIVE_SCOPES]
            selected = [c for c in selected if c.scope not in LIVE_SCOPES]
            if not selected:
                print(
                    "harness verify refused: all declared contracts require --allow-live "
                    f"({', '.join(skipped_live)}).",
                    file=sys.stderr,
                )
                return 2

        selected_ids = {c.id for c in selected}
        prereqs_by_contract: dict[str, list[str]] = {c.id: [] for c in selected}
        for c in selected:
            for after_id in c.required_before:
                if after_id in selected_ids:
                    prereqs_by_contract[after_id].append(c.id)

        failed_ids: set[str] = set()
        results: list[ContractExecutionResult] = []
        for contract in selected:
            run_id = f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:8]}"
            if explicit_out is not None:
                contract_out = explicit_out / contract.id if contract_arg == "all" else explicit_out
            else:
                contract_out = _resolve_default_out_dir(root, config, contract.id, run_id)

            failed_prereqs = [
                pid for pid in prereqs_by_contract.get(contract.id, ()) if pid in failed_ids
            ]
            if failed_prereqs:
                blocked_res = record_blocked_contract(
                    contract,
                    root,
                    blocked_by=failed_prereqs,
                    out_dir=contract_out,
                    run_id=run_id,
                    feature_map_result=fmap_result,
                )
                results.append(blocked_res)
                failed_ids.add(contract.id)
                continue

            try:
                res = execute_contract(
                    contract,
                    root,
                    allow_live=allow_live,
                    require_clean=require_clean,
                    out_dir=contract_out,
                    run_id=run_id,
                    feature_map_result=fmap_result,
                )
            except (
                LiveExecutionRefusedError,
                LockContentionError,
                DirtyWorktreeError,
                ContractError,
                EvidenceValidationError,
            ) as exc:
                print(f"harness verify refused: {exc}", file=sys.stderr)
                return 2
            results.append(res)
            if not res.passed:
                failed_ids.add(contract.id)

        all_passed = all(r.passed for r in results) and (
            fmap_result.valid if (getattr(args, "check_feature_map", False) and fmap_result) else True
        )

        if args.output_format == "json":
            payload: dict[str, Any] = {
                "status": "pass" if all_passed else "fail",
                "results": [r.to_dict() for r in results],
                "skipped_live": skipped_live,
            }
            if fmap_result is not None:
                payload["feature_map"] = fmap_result.to_dict()
            print(json.dumps(payload, indent=2, ensure_ascii=False))
        else:
            for r in results:
                print(
                    f"harness verify [{r.contract_id}]: {r.status.upper()} "
                    f"(exit={r.exit_code}, {r.duration_ms:.1f}ms, sha256={r.packet.packet_sha256[:16]})"
                )
                if r.packet_json_path is not None:
                    print(f"  packet_json: {r.packet_json_path}")
                if r.packet_md_path is not None:
                    print(f"  packet_md:   {r.packet_md_path}")
                for err in (*r.preflight_errors, *r.oracle_errors, *r.benchmark_errors):
                    print(f"  error: {err}", file=sys.stderr)
            if skipped_live:
                print(
                    f"Skipped live contract(s) (pass --allow-live to run): {', '.join(skipped_live)}"
                )
            if getattr(args, "check_feature_map", False) and fmap_result is not None:
                _print_feature_map_text(fmap_result)

        return 0 if all_passed else 1


CLI_COMMAND = VerifySubcommand()
