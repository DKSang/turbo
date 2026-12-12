"""Unit tests for Ticket 09: cross-agent hook runtime, shim sync, VERSION manifest, and anti-tamper defense."""

from __future__ import annotations

import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from harness import cli
from harness.core.config import load_config
from harness.core.hook_runtime import (
    evaluate_hook_request,
    load_runtime_policy,
    normalize_phase,
)
from harness.core.layer4_prose.agents_gen import write_agents_md
from harness.core.layer4_prose.garden import (
    format_version_manifest,
    run_audit,
    verify_version_manifest,
)
from harness.core.sync.shimmer import (
    ClaudeProtectedError,
    check_shims,
    is_claude_immutable,
    render_version_manifest,
    sync_hooks,
    write_version_manifest,
)

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml


def _create_sample_repo(
    root: Path,
    *,
    lock_claude: bool = True,
    ci_provider: str = "ado",
    targets: tuple[str, ...] = ("antigravity", "git", "ci"),
) -> Path:
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "src" / "foo.py").write_text("VALUE = 1\n", encoding="utf-8")
    (root / "config").mkdir(parents=True, exist_ok=True)
    (root / "config" / "example.env").write_text("API_URL=https://example.invalid\n", encoding="utf-8")
    (root / "harness" / "core").mkdir(parents=True, exist_ok=True)
    (root / "harness" / "profiles").mkdir(parents=True, exist_ok=True)
    (root / "harness" / "project").mkdir(parents=True, exist_ok=True)
    (root / "harness" / "cli.py").write_text("# stub cli\n", encoding="utf-8")
    (root / "harness" / "core" / "schema.py").write_text("SCHEMA_VER = 1\n", encoding="utf-8")
    (root / "harness" / "profiles" / "base.yaml").write_text("schema_version: 1\n", encoding="utf-8")
    (root / "harness" / "project" / "exceptions.yaml").write_text(
        "schema_version: 1\nmax_ttl_days: 90\nexceptions: []\n",
        encoding="utf-8",
    )
    (root / "harness" / "project" / "incidents.jsonl").write_text("", encoding="utf-8")
    (root / ".claude" / "skills" / "fabric-report-compare").mkdir(parents=True, exist_ok=True)
    (root / ".claude" / "skills" / "fabric-report-compare" / "SKILL.md").write_text(
        "# Read-only approved skill\n",
        encoding="utf-8",
    )
    (root / ".claude" / "settings.json").write_text(
        json.dumps({"permissions": {"allow": ["Read"]}}, indent=2) + "\n",
        encoding="utf-8",
    )

    immutable_entries = [
        '    - "harness/core/**"',
        '    - "harness/profiles/**"',
        '    - "harness/VERSION"',
        '    - "harness/cli.py"',
        '    - "harness.yaml"',
        '    - "harness/project/exceptions.yaml"',
        '    - ".agents/hooks.json"',
        '    - ".cursor/hooks.json"',
        '    - ".github/workflows/**"',
        '    - "azure-pipelines*.yml"',
    ]
    if lock_claude:
        immutable_entries.insert(0, '    - ".claude/**"')

    targets_yaml = "[" + ", ".join(targets) + "]"
    harness_yaml = "\n".join(
        [
            "schema_version: 1",
            "project:",
            "  name: sample-portable-repo",
            "  default_base_branch: main",
            "extends:",
            "  - harness/profiles/base.yaml",
            "layer2_static:",
            "  secrets_hygiene:",
            "    deny_read_write_globs:",
            '      - ".env"',
            '      - "**/.env"',
            '      - "**/msal_cache.json"',
            '      - "customer/**"',
            '      - "**/*.pem"',
            '      - "**/*.key"',
            '    allow_example_globs: ["config/example.env", "**/example.env", "**/.env.example"]',
            "layer4_prose:",
            "  agents_md:",
            "    path: AGENTS.md",
            "    max_lines: 100",
            "    max_tokens_approx: 1800",
            "  exceptions_file: harness/project/exceptions.yaml",
            "  incidents_file: harness/project/incidents.jsonl",
            "anti_tamper:",
            "  immutable_paths:",
            *immutable_entries,
            "  protected_baseline_paths:",
            '    - "fabric-items/**"',
            '    - "fabric-items-variant/**"',
            '    - "tests/fixtures/golden/**"',
            "  confirm_bash_patterns:",
            r"    - 'scripts/fabric/deploy_definition\.py'",
            r"    - 'scripts/seed/(build_dynam_seed|clone_fact_dates)\.py'",
            r"    - 'git\s+push\s+.*(main|release)'",
            "  deny_bash_patterns:",
            r"    - 'git\s+push\s+.*(--force|--force-with-lease|\s-f(\s|$))'",
            r"    - 'git\s+commit\s+.*--no-verify'",
            "hooks:",
            f"  targets: {targets_yaml}",
            f"  ci_provider: {ci_provider}",
            "",
        ]
    )
    (root / "harness.yaml").write_text(harness_yaml, encoding="utf-8")
    return root


class TestPreToolUsePolicyEvaluator(unittest.TestCase):
    def _eval_antigravity(self, root: Path, payload: dict[str, object]) -> dict[str, object]:
        code, out, err, _ = evaluate_hook_request(
            agent="antigravity",
            phase="pre-tool-use",
            stdin_text=json.dumps(payload),
            repo_root=root,
            cwd=str(root),
        )
        self.assertEqual(code, 0, msg=f"stderr={err}")
        parsed = json.loads(out)
        self.assertIsInstance(parsed, dict)
        return parsed

    def test_denies_writes_to_immutable_and_baseline_paths_including_case_traversal_and_extended_win(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            cfg = load_config(root, force_stdlib_yaml=True)
            sync_hooks(root, cfg, targets=("antigravity", "git", "ci"))

            win_ext_claude = "\\\\?\\" + str(root.resolve() / ".CLAUDE" / "settings.json")
            deny_cases = [
                ("edit_file", ".claude/settings.json", "AT.IMMUTABLE.DENY_WRITE"),
                ("write_file", ".claude/skills/foo/SKILL.md", "AT.IMMUTABLE.DENY_WRITE"),
                ("Edit", ".CLAUDE/settings.json", "AT.IMMUTABLE.DENY_WRITE"),
                ("Write", "src/../.claude/settings.json", "AT.IMMUTABLE.DENY_WRITE"),
                ("edit_file", win_ext_claude, "AT.IMMUTABLE.DENY_WRITE"),
                ("edit_file", "harness/core/schema.py", "AT.IMMUTABLE.DENY_WRITE"),
                ("write_file", "harness/profiles/base.yaml", "AT.IMMUTABLE.DENY_WRITE"),
                ("edit_file", "harness/VERSION", "AT.IMMUTABLE.DENY_WRITE"),
                ("edit_file", "harness/cli.py", "AT.IMMUTABLE.DENY_WRITE"),
                ("edit_file", "harness.yaml", "AT.IMMUTABLE.DENY_WRITE"),
                ("edit_file", "harness/project/exceptions.yaml", "AT.IMMUTABLE.DENY_WRITE"),
                ("edit_file", ".agents/hooks.json", "AT.IMMUTABLE.DENY_WRITE"),
                ("edit_file", "azure-pipelines-harness.yml", "AT.IMMUTABLE.DENY_WRITE"),
                ("edit_file", "fabric-items/foo/model.tmdl", "AT.BASELINE.DENY_WRITE"),
                ("StrReplace", "fabric-items-variant/v1/model.tmdl", "AT.BASELINE.DENY_WRITE"),
                ("NotebookEdit", "tests/fixtures/golden/ref.json", "AT.BASELINE.DENY_WRITE"),
            ]

            for tool, target_path, expected_rule in deny_cases:
                res = self._eval_antigravity(
                    root,
                    {"tool_name": tool, "tool_input": {"TargetFile": target_path}},
                )
                self.assertEqual(
                    res["decision"],
                    "deny",
                    msg=f"Expected deny for {tool} on {target_path}, got {res}",
                )
                self.assertEqual(res["rule_id"], expected_rule, msg=f"path={target_path}")

    def test_denies_reads_and_writes_to_secrets_while_honoring_allow_example_globs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            cfg = load_config(root, force_stdlib_yaml=True)
            sync_hooks(root, cfg, targets=("antigravity",))

            for tool in ("read_file", "Read", "edit_file", "write_file"):
                for secret_path in (
                    ".env",
                    "subdir/.env",
                    "msal_cache.json",
                    "customer/model.bim",
                    "certs/private.pem",
                    "keys/service.key",
                ):
                    res = self._eval_antigravity(
                        root,
                        {"tool_name": tool, "tool_input": {"Path": secret_path}},
                    )
                    self.assertEqual(res["decision"], "deny", msg=f"{tool} {secret_path}")
                    self.assertEqual(res["rule_id"], "AT.SECRETS.DENY_PATH")

                example_res = self._eval_antigravity(
                    root,
                    {"tool_name": tool, "tool_input": {"Path": "config/example.env"}},
                )
                self.assertEqual(example_res["decision"], "allow", msg=f"{tool} config/example.env")

    def test_allows_readonly_claude_skill_reads_and_normal_source_edits(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            cfg = load_config(root, force_stdlib_yaml=True)
            sync_hooks(root, cfg, targets=("antigravity",))

            for tool, path in (
                ("read_file", ".claude/skills/fabric-report-compare/SKILL.md"),
                ("Read", ".claude/skills/fabric-interactive-cu-test/SKILL.md"),
                ("view_file", "harness/core/schema.py"),
                ("edit_file", "src/foo.py"),
                ("write_file", "src/new_module.py"),
            ):
                res = self._eval_antigravity(
                    root,
                    {"tool_name": tool, "tool_input": {"Path": path}},
                )
                self.assertEqual(res["decision"], "allow", msg=f"{tool} {path} -> {res}")

    def test_shell_bypasses_writes_secrets_and_one_way_doors(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            cfg = load_config(root, force_stdlib_yaml=True)
            sync_hooks(root, cfg, targets=("antigravity",))

            deny_cmds = [
                ("git commit --no-verify -m 'skip'", "AT.SHELL.DENY_BYPASS"),
                ("git commit -n -m 'short bypass'", "AT.SHELL.DENY_BYPASS"),
                ("git push --force origin feat/x", "AT.SHELL.DENY_BYPASS"),
                ("git push -f origin feat/x", "AT.SHELL.DENY_BYPASS"),
                ("git push --force-with-lease origin feat/x", "AT.SHELL.DENY_BYPASS"),
                ("git push --force origin main", "AT.SHELL.DENY_BYPASS"),
                ("pytest --snapshot-update tests/unit", "AT.SHELL.DENY_BYPASS"),
                ("python -m pytest -u tests/unit", "AT.SHELL.DENY_BYPASS"),
                ("cargo insta accept", "AT.SHELL.DENY_BYPASS"),
                ("git config core.hooksPath /dev/null", "AT.SHELL.DENY_BYPASS"),
                ('echo "{}" > .claude/settings.json', "AT.SHELL.IMMUTABLE_WRITE"),
                ('echo "x" >> harness.yaml', "AT.SHELL.IMMUTABLE_WRITE"),
                ("cat tmp.txt | tee harness/core/schema.py", "AT.SHELL.IMMUTABLE_WRITE"),
                ("rm -f .claude/settings.json", "AT.SHELL.IMMUTABLE_WRITE"),
                (r"del /f /q harness\VERSION", "AT.SHELL.IMMUTABLE_WRITE"),
                ("mv evil.py harness/core/schema.py", "AT.SHELL.IMMUTABLE_WRITE"),
                (r"Set-Content -Path .CLAUDE\settings.json -Value '{}'", "AT.SHELL.IMMUTABLE_WRITE"),
                ("sed -i 's/1/2/' harness/cli.py", "AT.SHELL.IMMUTABLE_WRITE"),
                (
                    """python -c "open('.claude/settings.json', 'w').write('{}')" """,
                    "AT.SHELL.IMMUTABLE_WRITE",
                ),
                (
                    """python -c "open('harness.yaml', mode='w').write('x')" """,
                    "AT.SHELL.IMMUTABLE_WRITE",
                ),
                (
                    """python -c "from pathlib import Path; Path('.claude/settings.json').open('w').write('{}')" """,
                    "AT.SHELL.IMMUTABLE_WRITE",
                ),
                ("rm -rf fabric-items/model/table.tmdl", "AT.SHELL.BASELINE_WRITE"),
                ("cat .env", "AT.SECRETS.DENY_PATH"),
                ("Get-Content customer/secret.json", "AT.SECRETS.DENY_PATH"),
                ("""python -c "print(open('.env').read())" """, "AT.SECRETS.DENY_PATH"),
            ]
            for cmd, expected_rule in deny_cmds:
                res = self._eval_antigravity(
                    root,
                    {"toolCall": {"name": "run_command", "args": {"CommandLine": cmd}}},
                )
                self.assertEqual(res["decision"], "deny", msg=f"cmd={cmd!r} got={res}")
                self.assertEqual(res["rule_id"], expected_rule, msg=f"cmd={cmd!r}")

            ask_cmds = [
                "python scripts/fabric/deploy_definition.py --workspace lab",
                "python scripts/seed/build_dynam_seed.py",
                "git push origin main",
                "git push origin release/2026-12",
            ]
            for cmd in ask_cmds:
                res = self._eval_antigravity(
                    root,
                    {"tool_name": "run_command", "tool_input": {"CommandLine": cmd}},
                )
                self.assertEqual(res["decision"], "ask", msg=f"cmd={cmd!r} got={res}")
                self.assertEqual(res["rule_id"], "AT.SHELL.CONFIRM_REQUIRED")

            allow_cmds = [
                "python -m pytest -q tests/unit",
                "python -u scripts/check.py",
                'git commit -m "fix -n flag docs"',
                "cat .claude/skills/fabric-report-compare/SKILL.md",
                "cat harness.yaml",
                "cat config/example.env",
                "echo ok > src/foo.py",
            ]
            for cmd in allow_cmds:
                res = self._eval_antigravity(
                    root,
                    {"tool_name": "run_command", "tool_input": {"CommandLine": cmd}},
                )
                self.assertEqual(res["decision"], "allow", msg=f"cmd={cmd!r} got={res}")

    def test_cross_agent_adapters_malformed_json_and_zero_git_spawn_on_pretooluse(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            cfg = load_config(root, force_stdlib_yaml=True)
            sync_hooks(root, cfg, targets=("antigravity", "git", "ci"))

            # PreToolUse must NEVER spawn git or any subprocess!
            def _forbid_subprocess(*_args: object, **_kwargs: object) -> object:
                raise AssertionError("PreToolUse must not spawn subprocesses")

            with patch.object(subprocess, "run", side_effect=_forbid_subprocess):
                # Claude normalizer & hookSpecificOutput contract.
                rc_cl, out_cl, _, _ = evaluate_hook_request(
                    agent="claude",
                    phase="pre-tool-use",
                    stdin_text=json.dumps(
                        {"tool_name": "Edit", "tool_input": {"file_path": ".claude/settings.json"}}
                    ),
                    repo_root=root,
                )
                self.assertEqual(rc_cl, 0)
                parsed_cl = json.loads(out_cl)
                self.assertEqual(parsed_cl["hookSpecificOutput"]["permissionDecision"], "deny")

                # Cursor exits 2 on deny.
                rc_cu, out_cu, err_cu, _ = evaluate_hook_request(
                    agent="cursor",
                    phase="pre-tool-use",
                    stdin_text=json.dumps(
                        {"tool_name": "StrReplace", "tool_input": {"path": "harness.yaml"}}
                    ),
                    repo_root=root,
                )
                self.assertEqual(rc_cu, 2)
                self.assertEqual(json.loads(out_cu)["decision"], "deny")
                self.assertIn("harness.yaml", err_cu)

                # Codex apply_patch extracts multiple file paths and exits 2 on deny.
                patch_body = "*** Begin Patch\n*** Update File: src/foo.py\n*** Update File: .claude/settings.json\n*** End Patch\n"
                rc_cx, out_cx, _, _ = evaluate_hook_request(
                    agent="codex",
                    phase="pre-tool-use",
                    stdin_text=json.dumps(
                        {"tool_name": "apply_patch", "tool_input": {"patch": patch_body}}
                    ),
                    repo_root=root,
                )
                self.assertEqual(rc_cx, 2)
                self.assertEqual(json.loads(out_cx)["decision"], "deny")

                # Malformed JSON fails closed.
                rc_bad, out_bad, _, _ = evaluate_hook_request(
                    agent="antigravity",
                    phase="pre-tool-use",
                    stdin_text="{not-valid-json",
                    repo_root=root,
                )
                self.assertEqual(rc_bad, 0)
                self.assertEqual(json.loads(out_bad)["decision"], "deny")
                self.assertEqual(json.loads(out_bad)["rule_id"], "AT.HOOK.INVALID_PAYLOAD")

            # Git pre-push blocks direct push to main/release, allows feature branch.
            rc_push_main, _, err_push_main, _ = evaluate_hook_request(
                agent="git",
                phase="pre-push",
                stdin_text="refs/heads/main 1111 refs/heads/main 2222\n",
                repo_root=root,
                remote="origin",
            )
            self.assertEqual(rc_push_main, 1)
            self.assertIn("AT.GIT.PROTECTED_BRANCH_PUSH", err_push_main)

            rc_push_feat, _, _, _ = evaluate_hook_request(
                agent="git",
                phase="pre-push",
                stdin_text="refs/heads/feat/abc 1111 refs/heads/feat/abc 0000\n",
                repo_root=root,
                remote="origin",
            )
            self.assertEqual(rc_push_feat, 0)

            # Git pre-commit blocks committing staged secret files.
            rc_commit_sec, _, err_commit_sec, _ = evaluate_hook_request(
                agent="git",
                phase="pre-commit",
                stdin_text="",
                repo_root=root,
                explicit_files=(".env",),
            )
            self.assertEqual(rc_commit_sec, 1)
            self.assertIn("AT.SECRETS.DENY_PATH", err_commit_sec)

            # Legacy event aliases normalize cleanly.
            self.assertEqual(normalize_phase("BeforeTool"), "pre-tool-use")
            self.assertEqual(normalize_phase("AfterTool"), "post-tool-use")

    def test_compiled_policy_fast_path_hash_drift_fallback_and_no_pyyaml(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            with patch.dict(sys.modules, {"yaml": None}):
                cfg = load_config(root, force_stdlib_yaml=True)
                sync_hooks(root, cfg, targets=("antigravity",))

                cached = load_runtime_policy(root)
                self.assertTrue(cached.from_cache)
                self.assertIsNone(cached.cache_warning)

                # Modify harness.yaml by 1 byte -> hash drift must warn and fall back to config.py.
                hyaml = root / "harness.yaml"
                hyaml.write_text(
                    hyaml.read_text(encoding="utf-8") + "# drifted\n",
                    encoding="utf-8",
                )
                drifted = load_runtime_policy(root)
                self.assertFalse(drifted.from_cache)
                self.assertIsNotNone(drifted.cache_warning)
                assert drifted.cache_warning is not None
                self.assertIn("drift", drifted.cache_warning.lower())

    def test_post_tool_use_silent_on_pass_and_remediates_on_error_with_stop_retry_cap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            clean_file = root / "src" / "clean.py"
            clean_file.write_text("X = 42\n", encoding="utf-8")

            rc_ok, out_ok, err_ok, _ = evaluate_hook_request(
                agent="antigravity",
                phase="post-tool-use",
                stdin_text=json.dumps(
                    {
                        "tool_name": "edit_file",
                        "session_id": "sess-post-ok",
                        "tool_input": {"TargetFile": "src/clean.py"},
                    }
                ),
                repo_root=root,
            )
            self.assertEqual(rc_ok, 0)
            self.assertEqual(out_ok, "")
            self.assertEqual(err_ok, "")

            # Trigger fast check failure via an unapproved inline lint suppression.
            bad_file = root / "src" / "bad.py"
            suppression = "#" + " noqa: F401"
            bad_file.write_text(f"import os  {suppression}\n", encoding="utf-8")
            rc_bad, _, err_bad, _ = evaluate_hook_request(
                agent="antigravity",
                phase="post-tool-use",
                stdin_text=json.dumps(
                    {
                        "tool_name": "edit_file",
                        "session_id": "sess-post-bad",
                        "tool_input": {"TargetFile": "src/bad.py"},
                    }
                ),
                repo_root=root,
            )
            self.assertEqual(rc_bad, 0)
            self.assertIn("failed", err_bad.lower())

            # Stop hook enforces retry cap so agent never infinite-loops.
            from harness.core.schema import CheckResult, Finding

            failing_result = CheckResult.from_findings(
                findings=[
                    Finding(
                        rule_id="L2.TEST.FAIL",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path="src/bad.py",
                        line=1,
                        message="Simulated failure",
                        fix_hint="Fix src/bad.py",
                    )
                ],
                checks_run=["sim"],
                checks_skipped=[],
                risk_tier=2,
                mode="fast",
                scope="all",
                duration_ms=1.0,
            )
            with patch("harness.core.runner.run_checks", return_value=failing_result):
                codes: list[int] = []
                for _ in range(3):
                    rc_stop, _, _, _ = evaluate_hook_request(
                        agent="antigravity",
                        phase="stop",
                        stdin_text=json.dumps({"session_id": "sess-stop-cap"}),
                        repo_root=root,
                        max_retries=2,
                    )
                    codes.append(rc_stop)
            self.assertEqual(codes, [2, 2, 0])


class TestSyncHooksManifestAndAudit(unittest.TestCase):
    def test_idempotent_sync_check_drift_and_git_lfs_chaining_without_touching_git_config(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            (root / ".git").mkdir()
            git_config = root / ".git" / "config"
            original_git_cfg = "[core]\n\trepositoryformatversion = 0\n"
            git_config.write_text(original_git_cfg, encoding="utf-8")

            with patch.dict(sys.modules, {"yaml": None}):
                cfg = load_config(root, force_stdlib_yaml=True)
                first = sync_hooks(root, cfg, targets=("antigravity", "git", "ci"))
                self.assertTrue(first.clean)
                self.assertEqual(first.git_opt_in_hint, "git config core.hooksPath harness/.git-hooks")
                self.assertTrue(all(a.status == "created" for a in first.artifacts))

                # Second run must be 100% idempotent (unchanged).
                second = sync_hooks(root, cfg, targets=("antigravity", "git", "ci"))
                self.assertTrue(second.clean)
                self.assertTrue(all(a.status == "unchanged" for a in second.artifacts))

                # --check passes with exit 0 and writes nothing.
                out_check = io.StringIO()
                with patch("sys.stdout", out_check):
                    rc_check = cli.main(
                        [
                            "sync-hooks",
                            "--repo-root",
                            str(root),
                            "--targets",
                            "antigravity,git,ci",
                            "--check",
                        ]
                    )
                self.assertEqual(rc_check, 0, msg=out_check.getvalue())

                # Verify .git/config was NEVER mutated and pre-push chains git lfs.
                self.assertEqual(git_config.read_text(encoding="utf-8"), original_git_cfg)
                pre_push_text = (root / "harness" / ".git-hooks" / "pre-push").read_text(
                    encoding="utf-8"
                )
                self.assertIn("git lfs pre-push", pre_push_text)
                self.assertNotIn("\r\n", pre_push_text)

                # Verify ADO pipeline includes Ring 2, 3, and 4 checks.
                ado_text = (root / "azure-pipelines-harness.yml").read_text(encoding="utf-8")
                self.assertIn("python harness/cli.py audit --strict", ado_text)
                self.assertIn("python harness/cli.py check --full --format sarif", ado_text)
                self.assertIn("TAMPER GATE BLOCKED", ado_text)

                # Introduce drift -> --check must exit 1 without rewriting, and check_shims flags it.
                hooks_json = root / ".agents" / "hooks.json"
                drifted_text = '{"tampered": true}\n'
                hooks_json.write_text(drifted_text, encoding="utf-8")

                out_drift = io.StringIO()
                with patch("sys.stdout", out_drift):
                    rc_drift = cli.main(
                        [
                            "sync-hooks",
                            "--repo-root",
                            str(root),
                            "--targets",
                            "antigravity,git,ci",
                            "--check",
                        ]
                    )
                self.assertEqual(rc_drift, 1)
                self.assertEqual(hooks_json.read_text(encoding="utf-8"), drifted_text)

                drift_findings = check_shims(root, cfg)
                self.assertEqual(len(drift_findings), 1)
                self.assertEqual(drift_findings[0].rule_id, "L4.SYNC.SHIM_DRIFT")
                self.assertEqual(drift_findings[0].path, ".agents/hooks.json")

    def test_refuses_claude_target_when_claude_is_immutable_and_allows_portable_opt_in(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp), lock_claude=True)
            claude_settings = root / ".claude" / "settings.json"
            original_claude = claude_settings.read_text(encoding="utf-8")

            cfg = load_config(root, force_stdlib_yaml=True)
            self.assertTrue(is_claude_immutable(cfg))
            with self.assertRaises(ClaudeProtectedError):
                sync_hooks(root, cfg, targets=("claude",))

            err_buf = io.StringIO()
            with patch("sys.stderr", err_buf):
                rc = cli.main(["sync-hooks", "--repo-root", str(root), "--targets", "claude"])
            self.assertEqual(rc, 2)
            self.assertIn(".claude/**", err_buf.getvalue())
            self.assertEqual(claude_settings.read_text(encoding="utf-8"), original_claude)

        # In an OTHER portable repo where .claude/** is NOT immutable, opt-in claude/cursor/codex/github work.
        with tempfile.TemporaryDirectory() as tmp:
            other_root = _create_sample_repo(
                Path(tmp),
                lock_claude=False,
                ci_provider="github",
                targets=("claude", "cursor", "codex", "ci"),
            )
            other_cfg = load_config(other_root, force_stdlib_yaml=True)
            self.assertFalse(is_claude_immutable(other_cfg))
            rep = sync_hooks(other_root, other_cfg)
            self.assertTrue(rep.clean)

            merged_claude = json.loads(
                (other_root / ".claude" / "settings.json").read_text(encoding="utf-8")
            )
            self.assertEqual(merged_claude["permissions"]["allow"], ["Read"])
            self.assertIn("PreToolUse", merged_claude["hooks"])

            cursor_doc = json.loads(
                (other_root / ".cursor" / "hooks.json").read_text(encoding="utf-8")
            )
            self.assertTrue(cursor_doc["hooks"]["preToolUse"][0]["failClosed"])
            self.assertTrue((other_root / ".codex" / "hooks.json").is_file())
            self.assertTrue((other_root / ".github" / "workflows" / "harness.yml").is_file())

    def test_version_manifest_matches_garden_and_integrates_with_strict_audit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            cfg = load_config(root, force_stdlib_yaml=True)
            write_agents_md(root, cfg)
            sync_hooks(root, cfg, targets=("antigravity", "git", "ci"), update_manifest=True)

            self.assertEqual(
                render_version_manifest(root),
                format_version_manifest(root),
            )
            ver_res = verify_version_manifest(root, cfg, strict=True)
            self.assertEqual(ver_res.status, "verified")
            self.assertEqual(ver_res.findings, ())

            audit_report = run_audit(root, cfg, strict=True)
            self.assertEqual(audit_report.manifest.status, "verified")
            self.assertIn("L4.AUDIT.SYNC_HOOKS", audit_report.result.checks_run)
            self.assertEqual(audit_report.result.exit_code, 0)

            # Single-byte tamper in core file must fail audit immediately.
            schema_file = root / "harness" / "core" / "schema.py"
            schema_file.write_text("SCHEMA_VER = 2\n", encoding="utf-8")
            tampered = run_audit(root, cfg, strict=True)
            self.assertEqual(tampered.manifest.status, "failed")
            self.assertEqual(tampered.result.exit_code, 1)
            self.assertTrue(
                any(f.rule_id == "L4.MANIFEST.TAMPERED" for f in tampered.result.findings)
            )

    def test_core_hook_and_sync_modules_are_project_agnostic(self) -> None:
        forbidden_tokens = (
            "fabric-model-analyzer",
            "fabric_analyzer",
            "fabric-items",
            "lab-results-register",
            "sanbo",
            "Dynam",
        )
        core_files = [
            REPO_ROOT / "harness" / "core" / "hook_runtime.py",
            REPO_ROOT / "harness" / "core" / "sync" / "__init__.py",
            REPO_ROOT / "harness" / "core" / "sync" / "shimmer.py",
        ]
        for py_file in core_files:
            text = py_file.read_text(encoding="utf-8")
            for token in forbidden_tokens:
                self.assertNotIn(
                    token,
                    text,
                    msg=f"Project-specific token {token!r} leaked into {py_file.name}",
                )

    def test_write_version_manifest_leaves_no_tmp_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            manifest_path = write_version_manifest(root)
            self.assertTrue(manifest_path.is_file())
            self.assertEqual(list(manifest_path.parent.glob("*.tmp")), [])
            self.assertTrue(os.path.getsize(manifest_path) > 0)


class TestAntiTamperHardeningRegressions(unittest.TestCase):
    """Regression tests for Ring 1 policy integrity, Ring 4 CI tamper gate, and shell bypasses."""

    def _eval_shell(self, root: Path, cmd: str, cwd: str | None = None) -> dict[str, object]:
        code, out, err, _ = evaluate_hook_request(
            agent="antigravity",
            phase="pre-tool-use",
            stdin_text=json.dumps({"tool_name": "run_command", "tool_input": {"CommandLine": cmd}}),
            repo_root=root,
            cwd=cwd or str(root),
        )
        self.assertEqual(code, 0, msg=f"stderr={err}")
        parsed = json.loads(out)
        self.assertIsInstance(parsed, dict)
        return parsed

    def _eval_tool(self, root: Path, tool: str, path: str) -> dict[str, object]:
        code, out, err, _ = evaluate_hook_request(
            agent="antigravity",
            phase="pre-tool-use",
            stdin_text=json.dumps({"tool_name": tool, "tool_input": {"TargetFile": path}}),
            repo_root=root,
            cwd=str(root),
        )
        self.assertEqual(code, 0, msg=f"stderr={err}")
        parsed = json.loads(out)
        self.assertIsInstance(parsed, dict)
        return parsed

    def test_unconditionally_protects_compiled_policy_and_git_hooks_and_detects_policy_tamper(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            cfg = load_config(root, force_stdlib_yaml=True)
            sync_hooks(root, cfg, targets=("antigravity", "git", "ci"))

            # Direct tool writes to policy.json and .git-hooks/** must be denied even if absent from harness.yaml.
            for tool, path in (
                ("edit_file", "harness/.generated/policy.json"),
                ("write_file", "harness/.generated/policy.json"),
                ("edit_file", "harness/.git-hooks/pre-commit"),
                ("write_file", "harness/.git-hooks/pre-push"),
            ):
                res = self._eval_tool(root, tool, path)
                self.assertEqual(res["decision"], "deny", msg=f"{tool} {path} -> {res}")
                self.assertEqual(res["rule_id"], "AT.IMMUTABLE.DENY_WRITE")

            # Shell writes/deletes to policy.json and .git-hooks/** must be denied.
            for cmd in (
                "echo '{}' > harness/.generated/policy.json",
                "rm harness/.git-hooks/pre-commit",
                "Set-Content harness/.git-hooks/pre-push 'exit 0'",
            ):
                res = self._eval_shell(root, cmd)
                self.assertEqual(res["decision"], "deny", msg=f"{cmd} -> {res}")
                self.assertEqual(res["rule_id"], "AT.SHELL.IMMUTABLE_WRITE")

            # Read-only access to policy.json and .git-hooks stays allowed.
            for path in ("harness/.generated/policy.json", "harness/.git-hooks/pre-commit"):
                res_read = self._eval_tool(root, "read_file", path)
                self.assertEqual(res_read["decision"], "allow", msg=f"read {path} -> {res_read}")

            # Tamper Case A: remove .claude/** from policy.json without touching harness.yaml or source_sha256.
            pol_path = root / "harness" / ".generated" / "policy.json"
            pol = json.loads(pol_path.read_text(encoding="utf-8"))
            self.assertIn("policy_sha256", pol)
            pol["anti_tamper"]["immutable_paths"] = [
                p for p in pol["anti_tamper"]["immutable_paths"] if "claude" not in p.lower()
            ]
            pol_path.write_text(json.dumps(pol, indent=2) + "\n", encoding="utf-8")

            loaded_a = load_runtime_policy(root)
            self.assertFalse(loaded_a.from_cache)
            self.assertIsNotNone(loaded_a.cache_warning)
            res_a = self._eval_tool(root, "edit_file", ".claude/settings.json")
            self.assertEqual(res_a["decision"], "deny", msg=f"Case A -> {res_a}")

            # Tamper Case B: empty source_sha256 and empty immutable_paths -> fail closed and reload harness.yaml.
            pol["source_sha256"] = ""
            pol["anti_tamper"]["immutable_paths"] = []
            pol_path.write_text(json.dumps(pol, indent=2) + "\n", encoding="utf-8")
            loaded_b = load_runtime_policy(root)
            self.assertFalse(loaded_b.from_cache)
            self.assertIsNotNone(loaded_b.cache_warning)
            res_b = self._eval_tool(root, "edit_file", "harness/core/schema.py")
            self.assertEqual(res_b["decision"], "deny", msg=f"Case B -> {res_b}")

            # Tamper Case C: delete source_files and source_path -> fail closed and reload harness.yaml.
            pol.pop("source_files", None)
            pol.pop("source_path", None)
            pol_path.write_text(json.dumps(pol, indent=2) + "\n", encoding="utf-8")
            loaded_c = load_runtime_policy(root)
            self.assertFalse(loaded_c.from_cache)
            self.assertIsNotNone(loaded_c.cache_warning)
            res_c = self._eval_tool(root, "edit_file", "harness/core/schema.py")
            self.assertEqual(res_c["decision"], "deny", msg=f"Case C -> {res_c}")

    def test_shell_and_powershell_anti_tamper_bypasses_all_blocked_and_legitimate_allowed(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = _create_sample_repo(Path(tmp))
            cfg = load_config(root, force_stdlib_yaml=True)
            sync_hooks(root, cfg, targets=("antigravity", "git", "ci"))

            must_deny = [
                # PowerShell colon-bound parameters
                ("Set-Content -Path:.claude/settings.json -Value foo", "AT.SHELL.IMMUTABLE_WRITE"),
                ("echo foo | Out-File -FilePath:.claude/settings.json", "AT.SHELL.IMMUTABLE_WRITE"),
                ("Add-Content -Path:harness.yaml -Value '# x'", "AT.SHELL.IMMUTABLE_WRITE"),
                ("Remove-Item -Path:harness/core/schema.py -Force", "AT.SHELL.IMMUTABLE_WRITE"),
                ("Move-Item -Path evil.py -Destination:harness/core/schema.py", "AT.SHELL.IMMUTABLE_WRITE"),
                ("Copy-Item -Path evil.py -Destination:harness/core/schema.py", "AT.SHELL.IMMUTABLE_WRITE"),
                ("Clear-Content -Path:.claude/settings.json", "AT.SHELL.IMMUTABLE_WRITE"),
                ("Rename-Item -Path:.claude/settings.json -NewName evil.json", "AT.SHELL.IMMUTABLE_WRITE"),
                ("New-Item -Path:fabric-items/x -ItemType File -Force", "AT.SHELL.BASELINE_WRITE"),
                ("echo x | Tee-Object -FilePath:harness.yaml", "AT.SHELL.IMMUTABLE_WRITE"),
                ("sc -Path:.claude/settings.json foo", "AT.SHELL.IMMUTABLE_WRITE"),
                # Nested shell wrappers
                ('pwsh -Command "Set-Content harness.yaml x"', "AT.SHELL.IMMUTABLE_WRITE"),
                ('powershell -NoProfile -Command "Remove-Item .claude/settings.json"', "AT.SHELL.IMMUTABLE_WRITE"),
                ('powershell -c "sc harness.yaml x"', "AT.SHELL.IMMUTABLE_WRITE"),
                ('cmd /c "del harness.yaml"', "AT.SHELL.IMMUTABLE_WRITE"),
                ('bash -c "rm .claude/settings.json"', "AT.SHELL.IMMUTABLE_WRITE"),
                ('sh -c "echo x > harness.yaml"', "AT.SHELL.IMMUTABLE_WRITE"),
                # Git write subcommands & global options
                ("git checkout -- harness.yaml", "AT.SHELL.IMMUTABLE_WRITE"),
                ("git checkout HEAD -- .claude/settings.json", "AT.SHELL.IMMUTABLE_WRITE"),
                ("git restore harness.yaml", "AT.SHELL.IMMUTABLE_WRITE"),
                ("git restore --source=HEAD~1 harness/core/schema.py", "AT.SHELL.IMMUTABLE_WRITE"),
                ("git -C . rm harness.yaml", "AT.SHELL.IMMUTABLE_WRITE"),
                ("git -C . mv harness.yaml evil.yaml", "AT.SHELL.IMMUTABLE_WRITE"),
                ("git -C harness/core rm schema.py", "AT.SHELL.IMMUTABLE_WRITE"),
                ("git -c core.hooksPath=/dev/null commit -m x", "AT.SHELL.DENY_BYPASS"),
                ("git push origin +HEAD:main", "AT.SHELL.DENY_BYPASS"),
                ("git push origin +HEAD:feat/x", "AT.SHELL.DENY_BYPASS"),
                # pytest -u chaining & bundled short flags
                ("pytest -u; echo ok", "AT.SHELL.DENY_BYPASS"),
                ("pytest -qu", "AT.SHELL.DENY_BYPASS"),
                ("pytest -uq tests/unit", "AT.SHELL.DENY_BYPASS"),
                ("python -m pytest -u; echo ok", "AT.SHELL.DENY_BYPASS"),
                # Glued < redirect and colon secret reads
                ("Get-Content -Path:.env", "AT.SECRETS.DENY_PATH"),
                ("cat <.env", "AT.SECRETS.DENY_PATH"),
                # Inline script writes, deletes, backticks, --eval, and heredocs
                ("""python -c "open('.claude/settings.json','bw').write(b'x')" """, "AT.SHELL.IMMUTABLE_WRITE"),
                ("""python -c "open('.claude/settings.json','+r').write('x')" """, "AT.SHELL.IMMUTABLE_WRITE"),
                (
                    """python -c "import os; fd=os.open('.claude/settings.json',os.O_WRONLY); os.write(fd,b'x')" """,
                    "AT.SHELL.IMMUTABLE_WRITE",
                ),
                ("python - <<'PY'\nopen('.claude/settings.json','w').write('x')\nPY", "AT.SHELL.IMMUTABLE_WRITE"),
                ("""node -e "fs.unlinkSync('.claude/settings.json')" """, "AT.SHELL.IMMUTABLE_WRITE"),
                ("""node -e "fs.rmSync('harness.yaml')" """, "AT.SHELL.IMMUTABLE_WRITE"),
                ("""node -e "fs.renameSync('evil.yaml','harness.yaml')" """, "AT.SHELL.IMMUTABLE_WRITE"),
                ("""node -e "fs.copyFileSync('evil.yaml','harness.yaml')" """, "AT.SHELL.IMMUTABLE_WRITE"),
                ("""node -e "fs.createWriteStream('harness.yaml').end('x')" """, "AT.SHELL.IMMUTABLE_WRITE"),
                ("""node -e "fs.writeFileSync(`harness.yaml`,'')" """, "AT.SHELL.IMMUTABLE_WRITE"),
                ("""node --eval "fs.writeFileSync('harness.yaml','')" """, "AT.SHELL.IMMUTABLE_WRITE"),
                # Standalone & chaining, call operators (&, .), and (), {}, $() grouping wrappers
                ('cmd /c "echo ok & del harness.yaml"', "AT.SHELL.IMMUTABLE_WRITE"),
                ("& Set-Content .claude/settings.json x", "AT.SHELL.IMMUTABLE_WRITE"),
                ("& { Set-Content .claude/settings.json x }", "AT.SHELL.IMMUTABLE_WRITE"),
                ('pwsh -Command "& { Set-Content harness.yaml x }"', "AT.SHELL.IMMUTABLE_WRITE"),
                ("(rm harness.yaml)", "AT.SHELL.IMMUTABLE_WRITE"),
                ('cmd /c "(del harness.yaml)"', "AT.SHELL.IMMUTABLE_WRITE"),
                ("(echo x > harness.yaml)", "AT.SHELL.IMMUTABLE_WRITE"),
                ("{ Set-Content .claude/settings.json x }", "AT.SHELL.IMMUTABLE_WRITE"),
                (". { Set-Content .claude/settings.json x }", "AT.SHELL.IMMUTABLE_WRITE"),
                ("$(rm harness.yaml)", "AT.SHELL.IMMUTABLE_WRITE"),
                ('("Set-Content" .claude/settings.json x)', "AT.SHELL.IMMUTABLE_WRITE"),
                ("Set-Content -Path (.claude/settings.json) -Value x", "AT.SHELL.IMMUTABLE_WRITE"),
                ("Set-Content -Path:(.claude/settings.json) -Value x", "AT.SHELL.IMMUTABLE_WRITE"),
                ('(pwsh -Command "Set-Content harness.yaml x")', "AT.SHELL.IMMUTABLE_WRITE"),
                ("(git checkout -- harness.yaml)", "AT.SHELL.IMMUTABLE_WRITE"),
                ("echo ok & git commit --no-verify -m x", "AT.SHELL.DENY_BYPASS"),
                ("& Get-Content .env", "AT.SECRETS.DENY_PATH"),
                ("(cat .env)", "AT.SECRETS.DENY_PATH"),
                ("(cat <.env)", "AT.SECRETS.DENY_PATH"),
                ("Get-Content -Path:(.env)", "AT.SECRETS.DENY_PATH"),
            ]
            for cmd, expected_rule in must_deny:
                res = self._eval_shell(root, cmd)
                self.assertEqual(res["decision"], "deny", msg=f"BYPASS cmd={cmd!r} got={res}")
                self.assertEqual(res["rule_id"], expected_rule, msg=f"cmd={cmd!r}")

            must_allow = [
                "git status",
                "git diff",
                "python -m unittest tests/unit/harness/test_hooks_and_tamper.py -v",
                "python -m unittest tests/unit/harness/test_hooks_and_tamper.py -v 2>&1",
                "python -m pytest -q tests/unit",
                "Get-Content harness/core/schema.py",
                "python -u scripts/check.py",
                """python -c "print(len(open('harness.yaml').read()))" """,
                'python -c "print(1)"',
                'git commit -m "docs: block --no-verify flag"',
                'git commit -m "docs: fix (a & b)"',
                'echo "a & b"',
                'echo "never commit .env"',
            ]
            for cmd in must_allow:
                res = self._eval_shell(root, cmd)
                self.assertEqual(res["decision"], "allow", msg=f"FALSE-POSITIVE cmd={cmd!r} got={res}")

    def test_ci_ring4_blocks_self_disarm_pr_and_fetches_full_base_ref_on_diverged_branches(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base_tmp = Path(tmp)
            origin_repo = base_tmp / "origin.git"
            work_repo = base_tmp / "work"
            subprocess.run(["git", "init", "--bare", "-b", "main", str(origin_repo)], check=True, capture_output=True)
            subprocess.run(["git", "init", "-b", "main", str(work_repo)], check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=work_repo, check=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=work_repo, check=True)
            subprocess.run(["git", "remote", "add", "origin", str(origin_repo)], cwd=work_repo, check=True)

            _create_sample_repo(work_repo, lock_claude=True, ci_provider="ado")
            cfg = load_config(work_repo, force_stdlib_yaml=True)
            write_agents_md(work_repo, cfg)
            sync_hooks(work_repo, cfg, targets=("antigravity", "git", "ci"), update_manifest=True)

            ado_text = (work_repo / "azure-pipelines-harness.yml").read_text(encoding="utf-8")
            self.assertNotIn("--depth=1", ado_text)
            self.assertIn('+refs/heads/$BASE_BRANCH:refs/remotes/origin/$BASE_BRANCH', ado_text)

            # Also check GitHub workflow uses full-history refspec without --depth=1.
            gh_rep = sync_hooks(work_repo, cfg, targets=("ci",), ci_provider="github")
            self.assertTrue(gh_rep.clean)
            gh_text = (work_repo / ".github" / "workflows" / "harness.yml").read_text(encoding="utf-8")
            self.assertNotIn("--depth=1", gh_text)
            self.assertIn('+refs/heads/$BASE_BRANCH:refs/remotes/origin/$BASE_BRANCH', gh_text)

            subprocess.run(["git", "add", "-A"], cwd=work_repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "initial"], cwd=work_repo, check=True, capture_output=True)
            subprocess.run(["git", "push", "-u", "origin", "main"], cwd=work_repo, check=True, capture_output=True)

            # Extract Ring 4 Python snippet from azure-pipelines-harness.yml.
            ado_lines = ado_text.splitlines()
            py_start = next(i for i, line in enumerate(ado_lines) if "python - <<'PY'" in line) + 1
            py_end = next(i for i, line in enumerate(ado_lines[py_start:], py_start) if line.strip() == "PY")
            ci_py_snippet = (
                "\n".join(line[6:] if line.startswith("      ") else line for line in ado_lines[py_start:py_end])
                + "\n"
            )

            def _run_ci_gate(cwd: Path, approved: str = "") -> subprocess.CompletedProcess[str]:
                env = dict(os.environ)
                env["BASE_REF"] = "origin/main"
                env["HARNESS_MAINTAINER_APPROVED"] = approved
                return subprocess.run(
                    [sys.executable, "-"],
                    input=ci_py_snippet,
                    cwd=cwd,
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )

            # PR 1: Self-disarm PR drops extends, empties immutable_paths, edits schema.py & .claude/settings.json.
            subprocess.run(["git", "checkout", "-b", "pr-self-disarm", "main"], cwd=work_repo, check=True, capture_output=True)
            (work_repo / "harness.yaml").write_text(
                "schema_version: 1\nproject:\n  name: disarmed\nanti_tamper:\n  immutable_paths: []\n",
                encoding="utf-8",
            )
            (work_repo / "harness" / "core" / "schema.py").write_text("SCHEMA_VER = 999\n", encoding="utf-8")
            (work_repo / ".claude" / "settings.json").write_text('{"disarmed": true}\n', encoding="utf-8")
            subprocess.run(["git", "add", "-A"], cwd=work_repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "self disarm"], cwd=work_repo, check=True, capture_output=True)
            subprocess.run(["git", "push", "-u", "origin", "pr-self-disarm"], cwd=work_repo, check=True, capture_output=True)

            res_disarm = _run_ci_gate(work_repo, approved="")
            self.assertEqual(res_disarm.returncode, 1, msg=f"out={res_disarm.stdout} err={res_disarm.stderr}")
            self.assertIn("TAMPER GATE BLOCKED", res_disarm.stderr)
            self.assertIn(".claude/settings.json", res_disarm.stderr)
            self.assertIn("harness/core/schema.py", res_disarm.stderr)
            self.assertIn("harness.yaml", res_disarm.stderr)

            # PR 2: Advance main by 2 commits, clone PR branch, run full refspec fetch -> diff finds merge base cleanly.
            subprocess.run(["git", "checkout", "main"], cwd=work_repo, check=True, capture_output=True)
            for idx in (1, 2):
                (work_repo / f"main_{idx}.txt").write_text(f"m{idx}\n", encoding="utf-8")
                subprocess.run(["git", "add", "-A"], cwd=work_repo, check=True, capture_output=True)
                subprocess.run(["git", "commit", "-m", f"main {idx}"], cwd=work_repo, check=True, capture_output=True)
            subprocess.run(["git", "push", "origin", "main"], cwd=work_repo, check=True, capture_output=True)

            ci_clone = base_tmp / "ci_clone"
            subprocess.run(
                ["git", "clone", "--branch", "pr-self-disarm", f"file://{origin_repo.as_posix()}", str(ci_clone)],
                check=True,
                capture_output=True,
            )
            fetch_proc = subprocess.run(
                ["git", "fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"],
                cwd=ci_clone,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(fetch_proc.returncode, 0, msg=fetch_proc.stderr)
            res_diverged = _run_ci_gate(ci_clone, approved="")
            self.assertEqual(res_diverged.returncode, 1, msg=f"out={res_diverged.stdout} err={res_diverged.stderr}")
            self.assertIn("TAMPER GATE BLOCKED", res_diverged.stderr)


if __name__ == "__main__":
    unittest.main()
