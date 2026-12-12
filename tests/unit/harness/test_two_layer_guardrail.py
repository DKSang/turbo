"""Two-layer guardrail: Turbo's layer plus the target repo's own layer, on the same engine.

The repo's guardrail configuration lives in the target repo's main checkout (`config`), never in the
task worktree (`worktree`) the agent can edit. A repo may waive specific rules with declared
exceptions (they apply to both layers); it can never switch a Turbo layer off wholesale.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ENGINE_ROOT = Path(__file__).resolve().parents[3]
CLI = ENGINE_ROOT / "harness" / "cli.py"
TURBO_LAYER = ENGINE_ROOT / "guardrail" / "turbo-layer.yaml"

HEADER = "schema_version: 1\nproject:\n  name: sample-target\nextends:\n  - builtin:base\n"
WAIVER = """schema_version: 1
exceptions:
  - id: EXC-1
    rule_id: {rule_id}
    path_glob: "bad.py"
    owner: "sanbo"
    reason: "declared for the test"
    ticket: "TURBO-1"
    created_on: "2026-12-01"
    expires_on: "2099-01-01"
"""
BAN_FOO = """
layer1_arch:
  banned_patterns:
    - id: REPO.BAN.FOO
      paths: ["**/*.py"]
      regex: 'FORBIDDEN_FOO'
      fix_hint: "Do not use FORBIDDEN_FOO."
"""


def _write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")


def _check(worktree: Path, *extra: str) -> tuple[int, dict | None, str]:
    proc = subprocess.run(
        [sys.executable, str(CLI), "--repo-root", str(worktree), "check", "--fast", "--format", "json", *extra],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        data = None
    return proc.returncode, data, proc.stderr


def _turbo_layer(worktree: Path, repo_config: Path | None = None) -> tuple[int, dict | None, str]:
    extra = ["--config", str(TURBO_LAYER), "--config-root", str(ENGINE_ROOT)]
    if repo_config is not None:
        extra += ["--repo-config", str(repo_config)]
    return _check(worktree, *extra)


def _repo_layer(worktree: Path, config: Path) -> tuple[int, dict | None, str]:
    return _check(
        worktree, "--config", str(config), "--config-root", str(config.parent), "--repo-config", str(config)
    )


class TwoLayerFixture(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.worktree = Path(self._tmp.name) / "worktree"
        self.config = Path(self._tmp.name) / "main"
        self.worktree.mkdir()
        self.config.mkdir()

    def repo_config(self, extra: str = "", exceptions: str | None = None) -> Path:
        _write(self.config, "harness.yaml", HEADER + extra)
        if exceptions is not None:
            _write(self.config, "harness/project/exceptions.yaml", exceptions)
        return self.config / "harness.yaml"


class TestDeclaredExceptionsApplyToTurboLayer(TwoLayerFixture):
    def setUp(self) -> None:
        super().setUp()
        _write(self.worktree, "bad.py", "x = 1  # noqa\n")

    def test_turbo_layer_alone_fails_on_the_suppression(self) -> None:
        code, data, _ = _turbo_layer(self.worktree)
        self.assertEqual(code, 1)
        self.assertEqual({f["rule_id"] for f in data["findings"]}, {"L2.ESC.BLANKET_SUPPRESSION"})

    def test_repo_exception_for_the_rule_suppresses_the_turbo_finding(self) -> None:
        cfg = self.repo_config(exceptions=WAIVER.format(rule_id="L2.ESC.BLANKET_SUPPRESSION"))
        code, data, err = _turbo_layer(self.worktree, cfg)
        self.assertEqual(code, 0, err)
        self.assertEqual(data["status"], "pass")
        self.assertEqual([f["waived_by"] for f in data["findings"]], ["EXC-1"])

    def test_exception_for_another_rule_does_not_suppress(self) -> None:
        cfg = self.repo_config(exceptions=WAIVER.format(rule_id="L2.SOMETHING.ELSE"))
        code, _, _ = _turbo_layer(self.worktree, cfg)
        self.assertEqual(code, 1)

    def test_exceptions_are_read_from_the_config_root_not_the_worktree(self) -> None:
        cfg = self.repo_config()
        _write(
            self.worktree,
            "harness/project/exceptions.yaml",
            WAIVER.format(rule_id="L2.ESC.BLANKET_SUPPRESSION"),
        )
        code, _, _ = _turbo_layer(self.worktree, cfg)
        self.assertEqual(code, 1, "an agent must not be able to waive findings by editing its worktree")


class TestRepoLayer(TwoLayerFixture):
    def test_repo_rule_violation_fails_the_repo_layer_only(self) -> None:
        cfg = self.repo_config(BAN_FOO)
        _write(self.worktree, "ok.py", "FORBIDDEN_FOO = 1\n")
        turbo_code, _, _ = _turbo_layer(self.worktree, cfg)
        repo_code, data, _ = _repo_layer(self.worktree, cfg)
        self.assertEqual(turbo_code, 0)
        self.assertEqual(repo_code, 1)
        self.assertIn("REPO.BAN.FOO", {f["rule_id"] for f in data["findings"]})

    def test_repo_layer_loads_extends_and_exceptions_relative_to_the_config_root(self) -> None:
        cfg = self.repo_config(
            BAN_FOO,
            exceptions=WAIVER.format(rule_id="REPO.BAN.FOO"),
        )
        _write(self.worktree, "bad.py", "FORBIDDEN_FOO = 1\n")
        code, data, err = _repo_layer(self.worktree, cfg)
        self.assertEqual(code, 0, err)
        self.assertEqual([f["waived_by"] for f in data["findings"]], ["EXC-1"])


class TestRepoCannotSwitchOffATurboLayer(TwoLayerFixture):
    def assertRejected(self, cfg: Path, *needles: str) -> None:
        for run in (_turbo_layer, _repo_layer):
            code, data, err = run(self.worktree, cfg)
            self.assertEqual(code, 2, f"{run.__name__}: {err}")
            self.assertIsNone(data)
            for needle in needles:
                self.assertIn(needle, err, run.__name__)

    def test_wildcard_rule_exception_is_rejected(self) -> None:
        cfg = self.repo_config(exceptions=WAIVER.format(rule_id='"*"'))
        self.assertRejected(cfg, "EXC-1", "rule_id", "wholesale")

    def test_glob_rule_exception_is_rejected(self) -> None:
        cfg = self.repo_config(exceptions=WAIVER.format(rule_id='"L2.ESC.*"'))
        self.assertRejected(cfg, "EXC-1", "wholesale")

    def test_disabling_a_section_the_turbo_layer_enforces_is_rejected(self) -> None:
        cfg = self.repo_config("\nlayer2_static:\n  escape_hatches:\n    enabled: false\n")
        self.assertRejected(cfg, "layer2_static.escape_hatches", "wholesale")

    def test_disabling_a_section_only_the_repo_owns_is_allowed(self) -> None:
        cfg = self.repo_config("\nlayer2_static:\n  fabric_bi:\n    enabled: false\n")
        code, _, err = _repo_layer(self.worktree, cfg)
        self.assertEqual(code, 0, err)


if __name__ == "__main__":
    unittest.main()
