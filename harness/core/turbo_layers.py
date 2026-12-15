"""Two-layer guardrail: how a target repo's own configuration meets Turbo's layer (stdlib only).

Turbo runs the engine twice per task: once on Turbo's own configuration (`guardrail/turbo-layer.yaml`)
and once on the target repo's `harness.yaml`. Both must pass. The repo may *waive* specific rules
through declared exceptions, which apply to both layers; it may not switch a Turbo layer off.

Because the layers are separate runs, a repo's configuration cannot reach into the Turbo layer by
accident. This module closes the two ways it could on purpose:

* an exception whose `rule_id` is `*` (or any glob) is a wholesale, per-path disable, not a waiver;
* `enabled: false` on a section the Turbo layer enforces says "switch this Turbo check off".
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any, Mapping

from harness.core.config import ConfigError, load_config
from harness.core.schema import ExceptionRecord, HarnessConfig

ENGINE_ROOT = Path(__file__).resolve().parents[2]
TURBO_LAYER_CONFIG = ENGINE_ROOT / "guardrail" / "turbo-layer.yaml"
_GLOB_CHARS = frozenset("*?[")
_LAYER_SECTIONS = ("layer1_arch", "layer2_static", "layer3_verify", "layer4_prose")


class RepoConfigRejected(ConfigError):
    """The target repo's guardrail configuration tries to switch off a Turbo layer."""


def _disabled_sections(node: Mapping[str, Any], prefix: str = "") -> list[str]:
    """Dotted paths of every mapping in `node` that carries `enabled: false`."""
    found: list[str] = []
    for key, value in node.items():
        if not isinstance(value, Mapping):
            continue
        path = f"{prefix}{key}"
        if value.get("enabled") is False:
            found.append(path)
        found.extend(_disabled_sections(value, path + "."))
    return found


def _has_section(node: Mapping[str, Any], dotted: str) -> bool:
    for part in dotted.split("."):
        child = node.get(part) if isinstance(node, Mapping) else None
        if not isinstance(child, Mapping):
            return False
        node = child
    return True


def validate_repo_config(repo: HarnessConfig, turbo: HarnessConfig) -> None:
    """Raise `RepoConfigRejected` when `repo` tries to disable something the Turbo layer enforces."""
    for exc in repo.exceptions:
        if _GLOB_CHARS & set(exc.rule_id):
            raise RepoConfigRejected(
                f"repo exception {exc.id} has rule_id {exc.rule_id!r}: a repository may waive specific "
                "rules by id, never switch off a Turbo guardrail layer wholesale (no '*' or glob rule_id)"
            )
    for layer in _LAYER_SECTIONS:
        section = repo.raw.get(layer)
        if not isinstance(section, Mapping):
            continue
        for dotted in _disabled_sections(section, f"{layer}."):
            if _has_section(turbo.raw, dotted):
                raise RepoConfigRejected(
                    f"repo configuration sets enabled: false on {dotted}, which the Turbo guardrail "
                    "enforces: a repository cannot switch off a Turbo guardrail layer wholesale; "
                    "waive specific rules with a declared exception instead"
                )


def load_repo_config(repo_config: Path) -> HarnessConfig:
    """Load the target repo's configuration (files resolved beside it) and validate it against Turbo's layer."""
    repo = load_config(repo_config.parent, config_path=repo_config)
    validate_repo_config(repo, load_config(ENGINE_ROOT, config_path=TURBO_LAYER_CONFIG))
    return repo


def with_repo_exceptions(config: HarnessConfig, repo: HarnessConfig) -> HarnessConfig:
    """`config` plus the exceptions the repo declared (by id, so a layer that already has them is unchanged)."""
    have = {e.id for e in config.exceptions}
    extra: tuple[ExceptionRecord, ...] = tuple(e for e in repo.exceptions if e.id not in have)
    return replace(config, exceptions=config.exceptions + extra) if extra else config


def load_two_layer_configs(
    worktree_root: Path,
    *,
    turbo_config_path: Path | None = None,
    turbo_config_root: Path | None = None,
    repo_config_path: Path | None = None,
) -> list[tuple[str, HarnessConfig]]:
    """Load the Turbo layer and optional validated target-repo layer in execution order."""
    turbo_path = turbo_config_path or TURBO_LAYER_CONFIG
    turbo_root = turbo_config_root or ENGINE_ROOT
    turbo = load_config(worktree_root, config_path=turbo_path, config_root=turbo_root)
    if repo_config_path is None:
        return [("turbo", turbo)]
    resolved_repo = Path(repo_config_path).resolve()
    repo = load_config(resolved_repo.parent, config_path=resolved_repo)
    validate_repo_config(repo, turbo)
    return [("turbo", with_repo_exceptions(turbo, repo)), ("repo", repo)]
