"""Unit tests for Ticket 04: Layer 2 secrets hygiene, escape hatches, and comments slop."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from typing import Any, Sequence
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from harness.core.config import load_config  # noqa: E402 -- reason: ensure repo root on sys.path for direct unittest execution | owner: maintainer | expires: 2099-12-31
from harness.core.layer2_static.builtins.comments_slop import CommentsSlopCheck  # noqa: E402 -- reason: ensure repo root on sys.path for direct unittest execution | owner: maintainer | expires: 2099-12-31
from harness.core.layer2_static.builtins.escape_hatches import EscapeHatchCheck  # noqa: E402 -- reason: ensure repo root on sys.path for direct unittest execution | owner: maintainer | expires: 2099-12-31
from harness.core.layer2_static.builtins.secrets_hygiene import (  # noqa: E402 -- reason: ensure repo root on sys.path for direct unittest execution | owner: maintainer | expires: 2099-12-31
    ForbiddenPathCheck,
    SecretLiteralCheck,
)
from harness.core.runner import discover_checks, run_checks  # noqa: E402 -- reason: ensure repo root on sys.path for direct unittest execution | owner: maintainer | expires: 2099-12-31
from harness.core.schema import (  # noqa: E402 -- reason: ensure repo root on sys.path for direct unittest execution | owner: maintainer | expires: 2099-12-31
    CheckContext,
    ExceptionRecord,
    HarnessConfig,
    ProjectConfig,
    render_json,
    render_text,
)


def _minimal_config(
    *,
    exceptions: tuple[ExceptionRecord, ...] = (),
    layer2_static: dict[str, object] | None = None,
) -> HarnessConfig:
    return HarnessConfig(
        schema_version=1,
        project=ProjectConfig(name="test-proj"),
        layer2_static=layer2_static or {},
        exceptions=exceptions,
    )


def _git_init_and_commit(root: Path, files: dict[str, str], *, gitignore: str = "") -> None:
    subprocess.run(["git", "init"], cwd=str(root), check=True, capture_output=True)
    subprocess.run(
        ["git", "config", "user.email", "test@example.com"],
        cwd=str(root),
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "config", "user.name", "Test User"],
        cwd=str(root),
        check=True,
        capture_output=True,
    )
    if gitignore:
        (root / ".gitignore").write_text(gitignore, encoding="utf-8")
    for rel, content in files.items():
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=str(root), check=True, capture_output=True)
    subprocess.run(
        ["git", "commit", "-m", "initial"],
        cwd=str(root),
        check=True,
        capture_output=True,
    )


class TestDiscoveryAndStdlibYaml(unittest.TestCase):
    def test_auto_discovery_and_works_without_pyyaml(self) -> None:
        with patch.dict(sys.modules, {"yaml": None}):
            cfg = load_config(TARGET_REPO, force_stdlib_yaml=True)
            plugins = discover_checks(
                REPO_ROOT,
                cfg,
                packages=(
                    "harness.core.layer2_static.builtins.secrets_hygiene",
                    "harness.core.layer2_static.builtins.escape_hatches",
                    "harness.core.layer2_static.builtins.comments_slop",
                ),
            )
            plugin_ids = {p.id for p in plugins}
            self.assertEqual(
                plugin_ids,
                {
                    "secrets_hygiene_paths",
                    "secrets_hygiene_literals",
                    "escape_hatches",
                    "comments_slop",
                },
            )
            with tempfile.TemporaryDirectory() as tmp:
                troot = Path(tmp)
                (troot / "src").mkdir()
                (troot / "src" / "ok.py").write_text(
                    "def add(a: int, b: int) -> int:\n    return a + b\n",
                    encoding="utf-8",
                )
                (troot / "harness.yaml").write_text(
                    "schema_version: 1\nproject:\n  name: no-yaml\n",
                    encoding="utf-8",
                )
                tcfg = load_config(troot)
                builtins = (
                    ForbiddenPathCheck(),
                    SecretLiteralCheck(),
                    EscapeHatchCheck(),
                    CommentsSlopCheck(),
                )
                result = run_checks(troot, tcfg, mode="full", scope="code", plugins=builtins)
                self.assertEqual(result.exit_code, 0)
                self.assertEqual(result.errors_count, 0)


class TestSecretsHygiene(unittest.TestCase):
    def test_forbidden_paths_and_example_allowlist(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for rel in (
                ".env",
                "sub/.env",
                "msal_cache.json",
                "customer/acme.json",
                "docs/assets/payload-customer/trace.json",
                "certs/dev.pem",
                "keys/signing.key",
                "config/example.env",
                ".env.example",
                "src/app.py",
            ):
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text("placeholder=1\n", encoding="utf-8")

            ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            findings = ForbiddenPathCheck().run(ctx)
            flagged_paths = {f.path for f in findings}
            self.assertEqual(
                flagged_paths,
                {
                    ".env",
                    "sub/.env",
                    "msal_cache.json",
                    "customer/acme.json",
                    "docs/assets/payload-customer/trace.json",
                    "certs/dev.pem",
                    "keys/signing.key",
                },
            )
            self.assertNotIn("config/example.env", flagged_paths)
            self.assertNotIn(".env.example", flagged_paths)
            self.assertNotIn("src/app.py", flagged_paths)
            self.assertTrue(all(f.rule_id == "L2.SEC.FORBIDDEN_PATH" for f in findings))

    def test_gitignored_env_is_not_flagged_unless_force_staged(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _git_init_and_commit(root, {"src/app.py": "x = 1\n"}, gitignore=".env\n")
            (root / ".env").write_text("LOCAL_ONLY=1\n", encoding="utf-8")

            ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="fast", scope="code")
            self.assertEqual(ForbiddenPathCheck().run(ctx), [])

            subprocess.run(["git", "add", "-f", ".env"], cwd=str(root), check=True, capture_output=True)
            findings = ForbiddenPathCheck().run(ctx)
            self.assertEqual([f.path for f in findings], [".env"])

    def test_secret_literals_detected_and_redacted(self) -> None:
        fake_gh = "ghp_" + "A" * 36
        fake_aws = "AKIA" + "1234567890ABCDEF"
        fake_az_key = "A" * 44
        fake_sas = "S" * 32
        fake_pw = "SuperSecretPass99"
        fake_slack = "xoxb-" + "123456789012-abcdefghijkl"
        fake_pem = "-----BEGIN " + "PRIVATE KEY-----"

        secrets = [fake_gh, fake_aws, fake_az_key, fake_sas, fake_pw, fake_slack, fake_pem]

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "src" / "creds.py").write_text(
                "\n".join(
                    [
                        f'GH_TOKEN = "{fake_gh}"',
                        f'AWS_KEY = "{fake_aws}"',
                        f'AZ_CONN = "DefaultEndpointsProtocol=https;AccountName=demo;AccountKey={fake_az_key}"',
                        f'SAS_URL = "https://demo.blob.core.windows.net/c?sv=2024&sig={fake_sas}"',
                        f'DB_CONN = "Server=tcp:db.local;Database=app;Password={fake_pw};"',
                        f'SLACK = "{fake_slack}"',
                        f'PEM = "{fake_pem}"',
                        'SAFE_PLACEHOLDER = "Server=tcp:db.local;Password=changeme;"',
                        'SAFE_ENV_REF = "Server=tcp:db.local;Password=${DB_PASSWORD};"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            findings = SecretLiteralCheck().run(ctx)
            self.assertEqual(len(findings), 7)
            self.assertEqual({f.line for f in findings}, {1, 2, 3, 4, 5, 6, 7})
            self.assertTrue(all(f.rule_id == "L2.SEC.SECRET_LITERAL" for f in findings))

            result = run_checks(
                root,
                _minimal_config(),
                mode="full",
                scope="code",
                plugins=(SecretLiteralCheck(),),
            )
            rendered_text = render_text(result, max_per_rule=None)
            rendered_json = render_json(result)
            for secret in secrets:
                self.assertNotIn(secret, rendered_text)
                self.assertNotIn(secret, rendered_json)
                self.assertIn(secret[:4] + "***", rendered_text)

    def test_fast_diff_only_scans_added_lines(self) -> None:
        fake_gh = "ghp_" + "Z" * 36
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _git_init_and_commit(
                root,
                {"src/app.py": 'TOKEN = "not-a-secret"\nVALUE = 1\n'},
            )
            (root / "src" / "app.py").write_text(
                f'TOKEN = "not-a-secret"\nVALUE = 1\nNEW_SECRET = "{fake_gh}"\n',
                encoding="utf-8",
            )
            result = run_checks(
                root,
                _minimal_config(),
                mode="fast",
                scope="code",
                changed_only=True,
                plugins=(SecretLiteralCheck(),),
            )
            self.assertEqual(result.errors_count, 1)
            self.assertEqual(result.findings[0].line, 3)

    def test_dot_prefix_globs_and_multiparam_connection_strings(self) -> None:
        fake_pw = "InterveningPass66"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".secrets").mkdir()
            (root / ".secrets" / "prod.json").write_text("{}", encoding="utf-8")
            (root / ".aws").mkdir()
            (root / ".aws" / "credentials").write_text("x", encoding="utf-8")
            (root / "src").mkdir()
            (root / "src" / "db.py").write_text(
                f'CONN = "Server=tcp:db.local;Encrypt=true;TrustServerCertificate=false;Password={fake_pw};"\n',
                encoding="utf-8",
            )

            cfg = _minimal_config(
                layer2_static={
                    "secrets_hygiene": {
                        "deny_read_write_globs": [".secrets/**", ".aws/**"],
                        "allow_example_globs": [],
                    }
                }
            )
            path_findings = ForbiddenPathCheck().run(
                CheckContext(repo_root=root, config=cfg, mode="full", scope="code")
            )
            self.assertEqual({f.path for f in path_findings}, {".secrets/prod.json", ".aws/credentials"})

            lit_findings = SecretLiteralCheck().run(
                CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            )
            self.assertEqual(len(lit_findings), 1)
            self.assertEqual(lit_findings[0].line, 1)
            self.assertNotIn(fake_pw, lit_findings[0].message)
            self.assertIn(fake_pw[:4] + "***", lit_findings[0].message)

    def test_forbidden_files_never_read_or_passed_to_git_diff(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _git_init_and_commit(root, {"src/ok.py": "x = 1\n"}, gitignore=".env\n")
            for rel in (".env", "msal_cache.json", "customer/secret.py"):
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text('TOKEN = "ghp_' + "X" * 36 + '"\n', encoding="utf-8")
            subprocess.run(["git", "add", "-f", ".env"], cwd=str(root), check=True, capture_output=True)

            opened: list[str] = []
            orig_read_bytes = Path.read_bytes
            orig_read_text = Path.read_text

            def spy_bytes(self_p: Path) -> bytes:
                opened.append(str(self_p))
                return orig_read_bytes(self_p)

            def spy_text(
                self_p: Path,
                encoding: str | None = None,
                errors: str | None = None,
            ) -> str:
                opened.append(str(self_p))
                return orig_read_text(self_p, encoding=encoding, errors=errors)

            git_cmds: list[list[str]] = []
            orig_run = subprocess.run

            def spy_run(cmd: Sequence[str], *args: Any, **kwargs: Any) -> Any:
                git_cmds.append(list(cmd))
                return orig_run(cmd, *args, **kwargs)

            with (
                patch.object(Path, "read_bytes", spy_bytes),
                patch.object(Path, "read_text", spy_text),
                patch("subprocess.run", side_effect=spy_run),
            ):
                ctx_full = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
                SecretLiteralCheck().run(ctx_full)
                EscapeHatchCheck().run(ctx_full)
                CommentsSlopCheck().run(ctx_full)

                res_changed = run_checks(
                    root,
                    _minimal_config(),
                    mode="fast",
                    scope="code",
                    changed_only=True,
                    changed_files=[".env", "src/ok.py"],
                    plugins=(ForbiddenPathCheck(), SecretLiteralCheck(), EscapeHatchCheck(), CommentsSlopCheck()),
                )

            forbidden_reads = [
                p for p in opened if any(tok in p.lower() for tok in (".env", "msal_cache", "customer"))
            ]
            self.assertEqual(forbidden_reads, [])
            diff_cmds_with_env = [
                cmd for cmd in git_cmds if "diff" in cmd and any(".env" in part for part in cmd)
            ]
            self.assertEqual(diff_cmds_with_env, [])
            self.assertEqual([(f.rule_id, f.path) for f in res_changed.findings], [("L2.SEC.FORBIDDEN_PATH", ".env")])


class TestEscapeHatches(unittest.TestCase):
    def test_blanket_coded_expiry_and_test_weakening(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "tests").mkdir()
            future_expiry = (date.today() + timedelta(days=30)).isoformat()
            (root / "src" / "sample.py").write_text(
                "\n".join(
                    [
                        "a = 1  # noqa",
                        "b = 2  # type: ignore",
                        "c = 3  # noqa: E501",
                        f"d = 4  # type: ignore[arg-type]  # reason: upstream | owner: alice | expires: {future_expiry}",
                        "e = 5  # noqa: F401  # reason: stale | owner: alice | expires: 2020-01-01",
                        'msg = "string literal with # noqa and # type: ignore is fine"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "src" / "web.ts").write_text(
                "\n".join(
                    [
                        "// @ts-ignore",
                        f"// @ts-nocheck  // reason: legacy js | owner: bob | expires: {future_expiry}",
                        "// @ts-expect-error  // reason: stale | owner: bob | expires: 2020-05-01",
                        "/* eslint-disable */",
                        "// eslint-disable-next-line no-console",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "tests" / "test_weak.py").write_text(
                "\n".join(
                    [
                        "import pytest",
                        "import unittest",
                        "@pytest.mark.skip(reason='later')",
                        "def test_skipped():",
                        "    pass",
                        "@pytest.mark.skipif(True, reason='env gated')",
                        "def test_conditional_ok():",
                        "    assert 1 == 1",
                        "@unittest.skip('broken')",
                        "def test_ut_skip():",
                        "    pass",
                        "def test_hollow():",
                        "    assert True",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "tests" / "web.test.ts").write_text(
                'it.skip("disabled", () => {});\ndescribe.only("focused", () => {});\n',
                encoding="utf-8",
            )

            ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            findings = EscapeHatchCheck().run(ctx)

            by_loc = {(f.path, f.line): f.rule_id for f in findings}
            self.assertEqual(by_loc[("src/sample.py", 1)], "L2.ESC.BLANKET_SUPPRESSION")
            self.assertEqual(by_loc[("src/sample.py", 2)], "L2.ESC.BLANKET_SUPPRESSION")
            self.assertEqual(by_loc[("src/sample.py", 3)], "L2.ESC.UNAPPROVED_SUPPRESSION")
            self.assertNotIn(("src/sample.py", 4), by_loc)
            self.assertEqual(by_loc[("src/sample.py", 5)], "L2.ESC.EXPIRED_SUPPRESSION")
            self.assertNotIn(("src/sample.py", 6), by_loc)

            self.assertEqual(by_loc[("src/web.ts", 1)], "L2.ESC.UNAPPROVED_SUPPRESSION")
            self.assertNotIn(("src/web.ts", 2), by_loc)
            self.assertEqual(by_loc[("src/web.ts", 3)], "L2.ESC.EXPIRED_SUPPRESSION")
            self.assertEqual(by_loc[("src/web.ts", 4)], "L2.ESC.BLANKET_SUPPRESSION")
            self.assertEqual(by_loc[("src/web.ts", 5)], "L2.ESC.UNAPPROVED_SUPPRESSION")

            self.assertEqual(by_loc[("tests/test_weak.py", 3)], "L2.ESC.TEST_WEAKENING")
            self.assertNotIn(("tests/test_weak.py", 6), by_loc)
            self.assertEqual(by_loc[("tests/test_weak.py", 9)], "L2.ESC.TEST_WEAKENING")
            self.assertEqual(by_loc[("tests/test_weak.py", 13)], "L2.ESC.TEST_WEAKENING")
            self.assertEqual(by_loc[("tests/web.test.ts", 1)], "L2.ESC.TEST_WEAKENING")
            self.assertEqual(by_loc[("tests/web.test.ts", 2)], "L2.ESC.TEST_WEAKENING")

    def test_exceptions_yaml_waiver_valid_vs_expired_and_changed_only_diff(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _git_init_and_commit(
                root,
                {"src/mod.py": "legacy = 1  # noqa\nclean = 2\n"},
            )
            (root / "src" / "mod.py").write_text(
                "legacy = 1  # noqa\nclean = 2\nadded = 3  # noqa: E501\n",
                encoding="utf-8",
            )

            # Changed-only should ignore untouched line 1 and flag added line 3.
            cfg_no_exc = _minimal_config()
            res_unwaived = run_checks(
                root,
                cfg_no_exc,
                mode="fast",
                scope="code",
                changed_only=True,
                plugins=(EscapeHatchCheck(),),
            )
            self.assertEqual(res_unwaived.errors_count, 1)
            self.assertEqual(res_unwaived.findings[0].line, 3)

            # Active waiver in exceptions.yaml waives line 3.
            future_expiry = (date.today() + timedelta(days=30)).isoformat()
            active_exc = ExceptionRecord(
                id="EXC-VALID-01",
                rule_id="L2.ESC.UNAPPROVED_SUPPRESSION",
                path_glob="src/mod.py",
                owner="alice",
                reason="Temporary upstream stub",
                ticket="AB#9001",
                expires_on=future_expiry,
            )
            res_waived = run_checks(
                root,
                _minimal_config(exceptions=(active_exc,)),
                mode="fast",
                scope="code",
                changed_only=True,
                plugins=(EscapeHatchCheck(),),
            )
            self.assertEqual(res_waived.exit_code, 0)
            self.assertEqual(res_waived.waived_count, 1)

            # Expired waiver in exceptions.yaml must fail.
            expired_exc = ExceptionRecord(
                id="EXC-2020-01",
                rule_id="L2.ESC.UNAPPROVED_SUPPRESSION",
                path_glob="src/mod.py",
                owner="alice",
                reason="Expired waiver",
                ticket="AB#9000",
                expires_on="2020-01-01",
            )
            res_expired = run_checks(
                root,
                _minimal_config(exceptions=(expired_exc,)),
                mode="fast",
                scope="code",
                changed_only=True,
                plugins=(EscapeHatchCheck(),),
                today=date(2026, 12, 9),
            )
            self.assertEqual(res_expired.exit_code, 1)
            self.assertEqual(res_expired.waived_count, 0)

    def test_noqa_case_ruff_flake8_eslint_ai_owners_and_jsts_regex(self) -> None:
        future_expiry = (date.today() + timedelta(days=30)).isoformat()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "src" / "only_upper.py").write_text("x = 1  # NOQA\n", encoding="utf-8")
            (root / "src" / "bypasses.py").write_text(
                "\n".join(
                    [
                        "a = 1  # NOQA",
                        "b = 2  # Noqa: E501",
                        "c = 3  # ruff: noqa",
                        "d = 4  # ruff: noqa: F401",
                        "e = 5  # flake8: noqa",
                        f"f = 6  # noqa: E501  # reason: test | owner: claude | expires: {future_expiry}",
                        f"g = 7  # noqa: E501  # reason: test | owner: copilot | expires: {future_expiry}",
                        f"h = 8  # noqa: E501  # reason: test | owner: gemini | expires: {future_expiry}",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "src" / "bypasses.ts").write_text(
                "\n".join(
                    [
                        f"// eslint-disable // reason: bypass | owner: alice | expires: {future_expiry}",
                        f"/* eslint-disable - reason: bypass | owner: alice | expires: {future_expiry} */",
                        f"// @ts-ignore  // reason: ok | owner: anthropic | expires: {future_expiry}",
                        "const re = /'/; // @ts-ignore",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            findings = EscapeHatchCheck().run(ctx)
            by_loc = {(f.path, f.line): f.rule_id for f in findings}

            self.assertEqual(by_loc[("src/only_upper.py", 1)], "L2.ESC.BLANKET_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.py", 1)], "L2.ESC.BLANKET_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.py", 2)], "L2.ESC.UNAPPROVED_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.py", 3)], "L2.ESC.BLANKET_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.py", 4)], "L2.ESC.UNAPPROVED_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.py", 5)], "L2.ESC.BLANKET_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.py", 6)], "L2.ESC.UNAPPROVED_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.py", 7)], "L2.ESC.UNAPPROVED_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.py", 8)], "L2.ESC.UNAPPROVED_SUPPRESSION")

            self.assertEqual(by_loc[("src/bypasses.ts", 1)], "L2.ESC.BLANKET_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.ts", 2)], "L2.ESC.BLANKET_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.ts", 3)], "L2.ESC.UNAPPROVED_SUPPRESSION")
            self.assertEqual(by_loc[("src/bypasses.ts", 4)], "L2.ESC.UNAPPROVED_SUPPRESSION")

    def test_deletion_only_changed_only_and_runner_today_waiver(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _git_init_and_commit(
                root,
                {"src/legacy.py": "a = 1  # noqa\nremovable = 42\n"},
            )
            (root / "src" / "legacy.py").write_text("a = 1  # noqa\n", encoding="utf-8")
            (root / "src" / "brand_new.py").write_text("b = 2  # noqa\n", encoding="utf-8")

            res = run_checks(
                root,
                _minimal_config(),
                mode="fast",
                scope="code",
                changed_only=True,
                plugins=(EscapeHatchCheck(),),
            )
            self.assertEqual([(f.path, f.line, f.rule_id) for f in res.findings], [
                ("src/brand_new.py", 1, "L2.ESC.BLANKET_SUPPRESSION"),
            ])

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "src" / "w.py").write_text("x = 1  # noqa: E501\n", encoding="utf-8")
            exc = ExceptionRecord(
                id="EXC-2027-01",
                rule_id="L2.ESC.UNAPPROVED_SUPPRESSION",
                path_glob="src/w.py",
                owner="alice",
                reason="future-dated today test",
                ticket="AB#1",
                expires_on="2027-06-01",
            )
            res_expired_today = run_checks(
                root,
                _minimal_config(exceptions=(exc,)),
                mode="full",
                scope="code",
                plugins=(EscapeHatchCheck(),),
                today=date(2030, 1, 1),
            )
            self.assertEqual(res_expired_today.exit_code, 1)
            self.assertEqual(res_expired_today.errors_count, 1)
            self.assertEqual(res_expired_today.waived_count, 0)

    def test_xfail_markers_flagged_in_full_and_changed_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "tests").mkdir()
            (root / "tests" / "test_xfail.py").write_text(
                "\n".join(
                    [
                        "import pytest",
                        "@pytest.mark.xfail(reason='later')",
                        "def test_marked_xfail():",
                        "    assert 1 == 2",
                        "def test_inline_xfail():",
                        "    pytest.xfail('broken')",
                        "@pytest.mark.skipif(False, reason='env gated')",
                        "def test_skipif_allowed():",
                        "    assert 1 == 1",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            full_findings = EscapeHatchCheck().run(
                CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            )
            by_loc = {(f.path, f.line): f.rule_id for f in full_findings}
            self.assertEqual(by_loc[("tests/test_xfail.py", 2)], "L2.ESC.TEST_WEAKENING")
            self.assertEqual(by_loc[("tests/test_xfail.py", 6)], "L2.ESC.TEST_WEAKENING")
            self.assertNotIn(("tests/test_xfail.py", 7), by_loc)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _git_init_and_commit(
                root,
                {
                    "tests/test_legacy.py": "def test_ok():\n    assert 1 == 1\n",
                },
            )
            (root / "tests" / "test_legacy.py").write_text(
                "\n".join(
                    [
                        "import pytest",
                        "@pytest.mark.xfail(reason='flaky')",
                        "def test_ok():",
                        "    assert 1 == 1",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            res = run_checks(
                root,
                _minimal_config(),
                mode="fast",
                scope="code",
                changed_only=True,
                plugins=(EscapeHatchCheck(),),
            )
            self.assertEqual(
                [(f.path, f.line, f.rule_id) for f in res.findings],
                [("tests/test_legacy.py", 2, "L2.ESC.TEST_WEAKENING")],
            )

    def test_net_assert_deletion_detected_only_in_changed_only_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _git_init_and_commit(
                root,
                {
                    "tests/test_deleted_assert.py": "def test_a():\n    x = 1 + 1\n    assert x == 2\n",
                    "tests/test_pure_delete_only.py": "def test_p():\n    assert 1 == 1\n    return None\n",
                    "tests/test_replaced_assert.py": "def test_b():\n    x = 1 + 1\n    assert x == 2\n",
                    "tests/test_docstring_only.py": (
                        'def test_c():\n    """\n    assert doc example\n    """\n    assert 1 == 1\n'
                    ),
                    "tests/test_comment_only.py": "def test_d():\n    # assert old comment\n    assert 1 == 1\n",
                },
            )
            (root / "tests" / "test_deleted_assert.py").write_text(
                "def test_a():\n    x = 1 + 1\n    pass\n",
                encoding="utf-8",
            )
            (root / "tests" / "test_pure_delete_only.py").write_text(
                "def test_p():\n    return None\n",
                encoding="utf-8",
            )
            (root / "tests" / "test_replaced_assert.py").write_text(
                "def test_b():\n    x = 1 + 1\n    assert x > 0\n",
                encoding="utf-8",
            )
            (root / "tests" / "test_docstring_only.py").write_text(
                "def test_c():\n    assert 1 == 1\n",
                encoding="utf-8",
            )
            (root / "tests" / "test_comment_only.py").write_text(
                "def test_d():\n    assert 1 == 1\n",
                encoding="utf-8",
            )

            res_changed = run_checks(
                root,
                _minimal_config(),
                mode="fast",
                scope="code",
                changed_only=True,
                plugins=(EscapeHatchCheck(),),
            )
            self.assertEqual(
                sorted((f.path, f.rule_id) for f in res_changed.findings),
                [
                    ("tests/test_deleted_assert.py", "L2.ESC.TEST_WEAKENING"),
                    ("tests/test_pure_delete_only.py", "L2.ESC.TEST_WEAKENING"),
                ],
            )

            res_snapshot = run_checks(
                root,
                _minimal_config(),
                mode="full",
                scope="code",
                changed_only=False,
                plugins=(EscapeHatchCheck(),),
            )
            self.assertEqual(res_snapshot.findings, ())


class TestCommentsSlop(unittest.TestCase):
    def test_todo_tickets_commented_code_workaround_and_empty_bodies(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "tests").mkdir()
            (root / "src" / "service.py").write_text(
                "\n".join(
                    [
                        "from abc import ABC, abstractmethod",
                        "from typing import Protocol",
                        "# TODO: refactor later",
                        "# TODO(AB#7842): tracked cleanup",
                        "# FIXME(#123): tracked fix",
                        "# temporary workaround while upstream is broken",
                        "# This is a normal multi-line prose comment.",
                        "# It explains why the state machine uses UTC.",
                        "# Each line is plain English documentation.",
                        "# None of these four lines look like code.",
                        "# def old_impl(items):",
                        "#     total = 0",
                        "#     for item in items:",
                        "#         total += item",
                        "#     return total",
                        "def unimplemented_prod():",
                        "    pass",
                        "def ellipsis_prod():",
                        "    ...",
                        "def raise_prod():",
                        "    raise NotImplementedError('missing')",
                        "class RepoProto(Protocol):",
                        "    def fetch(self) -> int: ...",
                        "class BaseWorker(ABC):",
                        "    @abstractmethod",
                        "    def run(self) -> None:",
                        "        raise NotImplementedError",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "src" / "client.ts").write_text(
                "\n".join(
                    [
                        "// HACK: quick fix",
                        "// const a = 1;",
                        "// const b = 2;",
                        "// if (a < b) {",
                        "//   return b;",
                        "// }",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "tests" / "test_helper.py").write_text(
                "def fake_callback():\n    pass\n",
                encoding="utf-8",
            )

            ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            findings = CommentsSlopCheck().run(ctx)

            hits = {(f.path, f.line, f.rule_id) for f in findings}
            self.assertIn(("src/service.py", 3, "L2.SLOP.BARE_TODO"), hits)
            self.assertNotIn(("src/service.py", 4, "L2.SLOP.BARE_TODO"), hits)
            self.assertNotIn(("src/service.py", 5, "L2.SLOP.BARE_TODO"), hits)
            self.assertIn(("src/service.py", 6, "L2.SLOP.WORKAROUND_COMMENT"), hits)
            self.assertNotIn(("src/service.py", 7, "L2.SLOP.COMMENTED_CODE"), hits)
            self.assertIn(("src/service.py", 11, "L2.SLOP.COMMENTED_CODE"), hits)
            self.assertIn(("src/service.py", 16, "L2.SLOP.EMPTY_BODY"), hits)
            self.assertIn(("src/service.py", 18, "L2.SLOP.EMPTY_BODY"), hits)
            self.assertIn(("src/service.py", 20, "L2.SLOP.EMPTY_BODY"), hits)

            empty_lines = {f.line for f in findings if f.rule_id == "L2.SLOP.EMPTY_BODY"}
            self.assertEqual(empty_lines, {16, 18, 20})

            self.assertIn(("src/client.ts", 1, "L2.SLOP.BARE_TODO"), hits)
            self.assertIn(("src/client.ts", 1, "L2.SLOP.WORKAROUND_COMMENT"), hits)
            self.assertIn(("src/client.ts", 2, "L2.SLOP.COMMENTED_CODE"), hits)

            workaround_finding = next(
                f for f in findings if f.path == "src/service.py" and f.rule_id == "L2.SLOP.WORKAROUND_COMMENT"
            )
            self.assertIn("root cause", workaround_finding.fix_hint.lower())

    def test_builtins_produce_zero_false_positives_on_themselves(self) -> None:
        self_targets = [
            "harness/core/layer2_static/builtins/secrets_hygiene.py",
            "harness/core/layer2_static/builtins/escape_hatches.py",
            "harness/core/layer2_static/builtins/comments_slop.py",
            "tests/unit/harness/test_layer2_builtins.py",
        ]
        cfg = load_config(TARGET_REPO, force_stdlib_yaml=True)
        result = run_checks(
            REPO_ROOT,
            cfg,
            mode="full",
            scope="code",
            changed_only=True,
            changed_files=self_targets,
            plugins=(
                ForbiddenPathCheck(),
                SecretLiteralCheck(),
                EscapeHatchCheck(),
                CommentsSlopCheck(),
            ),
        )
        self.assertEqual(
            result.findings,
            (),
            msg=f"Unexpected self-scan findings: {[f.to_dict() for f in result.findings]}",
        )

    def test_empty_body_variants_changed_only_gutting_and_prose_parens(self) -> None:
        cases = {
            "ellipsis_only.py": "def todo_ellipsis():\n    ...\n",
            "oneliner_pass.py": "def todo_pass(): pass\n",
            "oneliner_ellipsis.py": "def todo_ell(): ...\n",
            "oneliner_raise.py": "def todo_raise(): raise NotImplementedError\n",
            "docstring_only.py": 'def todo_doc():\n    """Not implemented yet."""\n',
        }
        for fname, content in cases.items():
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / "src").mkdir()
                (root / "src" / fname).write_text(content, encoding="utf-8")
                ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
                findings = CommentsSlopCheck().run(ctx)
                self.assertEqual(
                    [(f.rule_id, f.line) for f in findings],
                    [("L2.SLOP.EMPTY_BODY", 1)],
                    msg=f"Expected empty-body finding for {fname}",
                )

        # Exception subclasses, Protocol, ABC, @abstractmethod, @overload remain exempt.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "src" / "valid_empty.py").write_text(
                "\n".join(
                    [
                        "from abc import ABC, abstractmethod",
                        "from typing import Protocol, overload",
                        "class MyError(Exception):",
                        "    pass",
                        "class MyOtherError(ValueError): ...",
                        "class Proto(Protocol):",
                        "    def go(self) -> int: ...",
                        "class Base(ABC):",
                        "    @abstractmethod",
                        "    def run(self) -> None:",
                        "        raise NotImplementedError",
                        "@overload",
                        "def parse(x: int) -> int: ...",
                        "@overload",
                        "def parse(x: str) -> str: ...",
                        "def parse(x: int | str) -> int | str:",
                        "    return x",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            self.assertEqual(CommentsSlopCheck().run(ctx), [])

        # Gutting an existing function body to `pass` is caught under --changed-only,
        # while deletion-only edits do not re-flag untouched legacy lines.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _git_init_and_commit(
                root,
                {
                    "src/gut.py": "def real_fn(x: int) -> int:\n    return x + 1\n",
                    "src/legacy.py": "# TODO: old todo\ndef empty_old():\n    pass\nremovable = 42\n",
                },
            )
            (root / "src" / "gut.py").write_text("def real_fn(x: int) -> int:\n    pass\n", encoding="utf-8")
            (root / "src" / "legacy.py").write_text(
                "# TODO: old todo\ndef empty_old():\n    pass\n",
                encoding="utf-8",
            )
            res = run_checks(
                root,
                _minimal_config(),
                mode="fast",
                scope="code",
                changed_only=True,
                plugins=(CommentsSlopCheck(),),
            )
            self.assertEqual(
                [(f.path, f.line, f.rule_id) for f in res.findings],
                [("src/gut.py", 1, "L2.SLOP.EMPTY_BODY")],
            )

        # Multi-line plain English comments with parentheticals must not trigger L2.SLOP.COMMENTED_CODE.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "src" / "prose.py").write_text(
                "\n".join(
                    [
                        "# Supported output formats (see docs/manual):",
                        "#   - JSON (machine-readable output),",
                        "#   - SARIF (GitHub Code Scanning),",
                        "#   - Text (human-readable diagnostics),",
                        "#   - CSV (tabular spreadsheet export)",
                        "x = 1",
                        "",
                        "# Note: we compute CU metrics (in CU-s),",
                        "# normalized by Direct Lake table count (n >= 1),",
                        "# because the XMLA endpoint (Fabric F64),",
                        "# reports durations in wall-clock time (in ms)",
                        "y = 2",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            self.assertEqual(CommentsSlopCheck().run(ctx), [])


if __name__ == "__main__":
    unittest.main()
