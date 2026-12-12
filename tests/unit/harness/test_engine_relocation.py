"""The engine lives in Turbo; harness.yaml, `extends` and exceptions live in the target repo.

These tests pin the behaviour that makes that split work: a target repo that carries no copy
of the engine's profiles can still `extends` them, and nothing else about config loading changes.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from harness.core.config import ConfigError, load_config

ENGINE_ROOT = Path(__file__).resolve().parents[3]
TARGET_REPO = ENGINE_ROOT / "tests" / "fixtures" / "target_repo"
CLI = ENGINE_ROOT / "harness" / "cli.py"


def _write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


class TestBundledProfilesResolveWithoutRepoCopy(unittest.TestCase):
    def test_legacy_profile_path_falls_back_to_engine_profiles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "harness.yaml",
                "schema_version: 1\nproject:\n  name: bare\nextends:\n  - harness/profiles/base.yaml\n",
            )
            cfg = load_config(root, force_stdlib_yaml=True)
        self.assertIn("harness/core/**", cfg.anti_tamper.immutable_paths)

    def test_builtin_reference_resolves_to_engine_profiles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "harness.yaml",
                "schema_version: 1\nproject:\n  name: bare\nextends:\n  - builtin:base\n  - builtin:python\n",
            )
            cfg = load_config(root, force_stdlib_yaml=True)
        self.assertIn("harness/core/**", cfg.anti_tamper.immutable_paths)

    def test_fallback_gives_same_config_as_a_repo_local_profile_copy(self) -> None:
        text = "schema_version: 1\nproject:\n  name: same\nextends:\n  - harness/profiles/base.yaml\n"
        with tempfile.TemporaryDirectory() as tmp_a, tempfile.TemporaryDirectory() as tmp_b:
            bare, local = Path(tmp_a), Path(tmp_b)
            _write(bare, "harness.yaml", text)
            _write(local, "harness.yaml", text)
            (local / "harness" / "profiles").mkdir(parents=True)
            shutil.copy2(
                ENGINE_ROOT / "harness" / "profiles" / "base.yaml",
                local / "harness" / "profiles" / "base.yaml",
            )
            cfg_bare = load_config(bare, force_stdlib_yaml=True).to_dict()
            cfg_local = load_config(local, force_stdlib_yaml=True).to_dict()
        self.assertEqual(cfg_bare, cfg_local)

    def test_repo_local_profile_still_wins_over_the_bundled_one(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "harness.yaml",
                "schema_version: 1\nproject:\n  name: local\nextends:\n  - harness/profiles/base.yaml\n",
            )
            _write(
                root,
                "harness/profiles/base.yaml",
                "schema_version: 1\nanti_tamper:\n  immutable_paths: [only-local/**]\n",
            )
            cfg = load_config(root, force_stdlib_yaml=True)
        self.assertIn("only-local/**", cfg.anti_tamper.immutable_paths)

    def test_unknown_profiles_and_other_missing_paths_still_error(self) -> None:
        for ref in ("builtin:nope", "harness/profiles/nope.yaml", "config/other.yaml"):
            with self.subTest(ref=ref), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                _write(
                    root,
                    "harness.yaml",
                    f"schema_version: 1\nproject:\n  name: bad\nextends:\n  - {ref}\n",
                )
                with self.assertRaises(ConfigError):
                    load_config(root, force_stdlib_yaml=True)


class TestCliRunsAgainstAForeignRepo(unittest.TestCase):
    def test_cli_check_json_against_repo_without_engine_copy(self) -> None:
        proc = subprocess.run(
            [
                sys.executable,
                str(CLI),
                "--repo-root",
                str(TARGET_REPO),
                "check",
                "--fast",
                "--format",
                "json",
            ],
            cwd=tempfile.gettempdir(),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertIn(proc.returncode, (0, 1), msg=proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["schema_version"], 1)
        rule_ids = {f["rule_id"] for f in payload["findings"]}
        self.assertIn("L1.BAN.HARDCODED_DRIVE", rule_ids)


if __name__ == "__main__":
    unittest.main()
