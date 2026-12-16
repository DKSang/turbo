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


def _policy_hash(*extra: str) -> tuple[int, dict | None, str]:
    proc = subprocess.run(
        [sys.executable, str(CLI), "policy-hash", *extra],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        data = None
    return proc.returncode, data, proc.stderr


class TestPolicyHashCommand(TwoLayerFixture):
    def _hash(
        self,
        *,
        turbo_config: Path = TURBO_LAYER,
        turbo_root: Path = ENGINE_ROOT,
        repo_config: Path | None = None,
        today: str | None = None,
    ) -> dict:
        args = ["--config", str(turbo_config), "--config-root", str(turbo_root)]
        if repo_config is not None:
            args += ["--repo-config", str(repo_config)]
        if today is not None:
            args += ["--today", today]
        code, data, err = _policy_hash(*args)
        self.assertEqual(code, 0, err)
        self.assertIsNotNone(data)
        assert data is not None
        self.assertRegex(data["policy_hash"], r"^[0-9a-f]{64}$")
        return data

    def test_deterministic_and_invalidates_on_turbo_repo_profile_exceptions_and_date(self) -> None:
        turbo_only_a = self._hash(today="2026-12-15")
        turbo_only_b = self._hash(today="2026-12-16")
        self.assertEqual(turbo_only_a["policy_hash"], turbo_only_b["policy_hash"])
        self.assertEqual(turbo_only_a["layers"], ["turbo"])
        self.assertFalse(turbo_only_a["has_exceptions"])

        _write(self.config, "profiles/custom.yaml", "schema_version: 1\nlayer1_arch:\n  banned_patterns: []\n")
        cfg = self.repo_config("extends:\n  - builtin:base\n  - profiles/custom.yaml\n" + BAN_FOO)
        with_repo = self._hash(repo_config=cfg, today="2026-12-15")
        self.assertEqual(with_repo["layers"], ["turbo", "repo"])
        self.assertNotEqual(with_repo["policy_hash"], turbo_only_a["policy_hash"])

        _write(
            self.config,
            "profiles/custom.yaml",
            "schema_version: 1\nlayer1_arch:\n  banned_patterns:\n    - id: REPO.BAN.EXT\n      paths: ['**/*.py']\n      regex: 'EXT'\n      fix_hint: 'no'\n",
        )
        after_profile_edit = self._hash(repo_config=cfg, today="2026-12-15")
        self.assertNotEqual(after_profile_edit["policy_hash"], with_repo["policy_hash"])

        cfg_custom_exc = self.repo_config("layer4_prose:\n  exceptions_file: custom/exc.yaml\n")
        _write(self.config, "custom/exc.yaml", WAIVER.format(rule_id="L2.ESC.BLANKET_SUPPRESSION"))
        with_exc_day1 = self._hash(repo_config=cfg_custom_exc, today="2026-12-15")
        self.assertTrue(with_exc_day1["has_exceptions"])

        _write(self.config, "custom/exc.yaml", WAIVER.format(rule_id="REPO.BAN.FOO"))
        with_exc_changed = self._hash(repo_config=cfg_custom_exc, today="2026-12-15")
        self.assertNotEqual(with_exc_changed["policy_hash"], with_exc_day1["policy_hash"])

        with_exc_day2 = self._hash(repo_config=cfg_custom_exc, today="2026-12-16")
        self.assertNotEqual(with_exc_day2["policy_hash"], with_exc_changed["policy_hash"])

        custom_turbo_dir = Path(self._tmp.name) / "custom-turbo"
        _write(
            custom_turbo_dir,
            "guardrail/turbo-layer.yaml",
            "schema_version: 1\nproject:\n  name: turbo-a\nextends:\n  - builtin:base\n",
        )
        turbo_a = self._hash(
            turbo_config=custom_turbo_dir / "guardrail" / "turbo-layer.yaml",
            turbo_root=custom_turbo_dir,
        )
        _write(
            custom_turbo_dir,
            "guardrail/turbo-layer.yaml",
            "schema_version: 1\nproject:\n  name: turbo-b\nextends:\n  - builtin:base\n",
        )
        turbo_b = self._hash(
            turbo_config=custom_turbo_dir / "guardrail" / "turbo-layer.yaml",
            turbo_root=custom_turbo_dir,
        )
        self.assertNotEqual(turbo_a["policy_hash"], turbo_b["policy_hash"])

    def test_rejects_invalid_repo_config_and_invalid_today(self) -> None:
        bad_cfg = self.repo_config(exceptions=WAIVER.format(rule_id='"*"'))
        code, data, err = _policy_hash(
            "--config",
            str(TURBO_LAYER),
            "--config-root",
            str(ENGINE_ROOT),
            "--repo-config",
            str(bad_cfg),
        )
        self.assertEqual(code, 2)
        self.assertIsNone(data)
        self.assertIn("wholesale", err)

        bad_date_code, bad_date_data, bad_date_err = _policy_hash(
            "--config",
            str(TURBO_LAYER),
            "--config-root",
            str(ENGINE_ROOT),
            "--today",
            "not-a-date",
        )
        self.assertEqual(bad_date_code, 2)
        self.assertIsNone(bad_date_data)
        self.assertIn("today", bad_date_err.lower())

    def test_check_layers_emits_same_policy_hash(self) -> None:
        cfg = self.repo_config(BAN_FOO)
        expected = self._hash(repo_config=cfg)["policy_hash"]
        proc = subprocess.run(
            [
                sys.executable,
                str(CLI),
                "--repo-root",
                str(self.worktree),
                "check-layers",
                "--fast",
                "--format",
                "json",
                "--config",
                str(TURBO_LAYER),
                "--config-root",
                str(ENGINE_ROOT),
                "--repo-config",
                str(cfg),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["policy_hash"], expected)


if __name__ == "__main__":
    unittest.main()
