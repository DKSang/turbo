"""Unit tests for Turbo's Antigravity CLI PreToolUse hook wrapper (`harness/core/agy_hook.py`)."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from harness.core import agy_hook, turbo_hook
from harness.core.turbo_hook import compile_session_policy

ENGINE_ROOT = Path(__file__).resolve().parents[3]
AGY_HOOK_SCRIPT = ENGINE_ROOT / "harness" / "core" / "agy_hook.py"

LAB_ID = "11111111-aaaa-4aaa-8aaa-111111111111"
CUSTOMER_ID = "99999999-cccc-4ccc-8ccc-999999999999"

TARGET_CONFIG = f"""\
schema_version: 1
project:
  name: sample-target
extends:
  - builtin:base
turbo:
  customer_workspaces:
    - "{CUSTOMER_ID}"
    - "Contoso Prod"
"""


class AgyHookCase(unittest.TestCase):
    """A target repo, a worktree beside it, a run folder, and a compiled session policy."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.target = base / "target"
        self.wt = base / "target" / ".sandcastle" / "worktrees" / "task-1"
        self.runs = base / "target" / ".turbo" / "runs" / "r1"
        self.outside = base / "elsewhere"
        for d in (self.wt, self.runs, self.outside):
            d.mkdir(parents=True)
        (self.target / "harness.yaml").write_text(TARGET_CONFIG, encoding="utf-8")
        self.policy_path = self.runs / "t.policy.json"
        self.log = self.runs / "t.denials.jsonl"
        compile_session_policy(
            target_root=self.target,
            worktree=self.wt,
            out=self.policy_path,
            protect=[self.runs, self.wt / ".agents" / "hooks.json"],
        )

    def agy_payload(self, tool_name: str, args: dict[str, object], *, event_name: str = "PreToolUse") -> str:
        return json.dumps(
            {
                "conversationId": "conv-123",
                "rootConversationId": "conv-123",
                "workspacePaths": [str(self.wt)],
                "cwd": str(self.wt),
                "hookEventName": event_name,
                "stepIdx": 4,
                "toolCall": {
                    "id": "toolu_01",
                    "name": tool_name,
                    "args": args,
                },
            }
        )

    def run_inproc(self, stdin_text: str) -> tuple[int, dict[str, object], str]:
        code, out, err = agy_hook.run_agy_hook(str(self.policy_path), str(self.log), stdin_text)
        self.assertEqual(code, 0)
        parsed = json.loads(out)
        self.assertIsInstance(parsed, dict)
        return code, parsed, err

    def read_denials(self) -> list[dict[str, object]]:
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines() if line.strip()]


class TestAgyHookDecisions(AgyHookCase):
    def test_allows_safe_file_read_write_and_command_with_allow_json_and_exit_0(self) -> None:
        for tool, args in (
            ("read_file", {"Path": str(self.wt / "src" / "app.py")}),
            ("write_file", {"Path": str(self.wt / "greeting.txt"), "Content": "hello\n"}),
            ("edit_file", {"Path": str(self.wt / "greeting.txt"), "Target": "a", "Replacement": "b"}),
            ("run_command", {"CommandLine": f"fab ls -w {LAB_ID}", "WaitMsBeforeAsync": 5000}),
        ):
            with self.subTest(tool=tool):
                _, parsed, err = self.run_inproc(self.agy_payload(tool, args))
                self.assertEqual(parsed, {"decision": "allow"})
                self.assertEqual(err, "")
        self.assertEqual(self.read_denials(), [])

    def test_denies_secrets_and_logs_exact_tool_and_target(self) -> None:
        _, parsed, _ = self.run_inproc(self.agy_payload("read_file", {"Path": str(self.wt / ".env")}))
        self.assertEqual(parsed["decision"], "deny")
        self.assertEqual(set(parsed.keys()), {"decision", "reason"})
        self.assertIn("AT.SECRETS.DENY_PATH", str(parsed["reason"]))

        denials = self.read_denials()
        self.assertEqual(len(denials), 1)
        self.assertEqual(denials[0]["tool"], "read_file")
        self.assertEqual(denials[0]["rule_id"], "AT.SECRETS.DENY_PATH")
        self.assertIn(".env", str(denials[0]["target"]))

    def test_denies_write_outside_worktree(self) -> None:
        outside_file = str(self.outside / "escape.txt")
        _, parsed, _ = self.run_inproc(self.agy_payload("write_file", {"Path": outside_file, "Content": "x"}))
        self.assertEqual(parsed["decision"], "deny")
        self.assertIn("TURBO.WORKTREE.WRITE_OUTSIDE", str(parsed["reason"]))
        self.assertEqual(self.read_denials()[-1]["target"], outside_file)

    def test_denies_customer_workspace_in_run_command_and_mcp_tool(self) -> None:
        _, parsed_cmd, _ = self.run_inproc(
            self.agy_payload("run_command", {"CommandLine": f"fab ls -w {CUSTOMER_ID}"})
        )
        self.assertEqual(parsed_cmd["decision"], "deny")
        self.assertIn("TURBO.FABRIC.CUSTOMER_WORKSPACE", str(parsed_cmd["reason"]))

        _, parsed_mcp, _ = self.run_inproc(
            self.agy_payload(
                "call_mcp_tool",
                {"ServerName": "fabric", "ToolName": "list_items", "Arguments": {"workspace": "Contoso Prod"}},
            )
        )
        self.assertEqual(parsed_mcp["decision"], "deny")
        self.assertIn("TURBO.FABRIC.CUSTOMER_WORKSPACE", str(parsed_mcp["reason"]))

    def test_allows_customer_workspace_name_in_agy_file_edit_and_message_prose_but_still_blocks_guid(self) -> None:
        doc_path = str(self.wt / "docs" / "note.md")
        for tool, args in (
            ("write_file", {"Path": doc_path, "Content": "Compare Lab against Contoso Prod.\n"}),
            ("edit_file", {"Path": doc_path, "Target": "a", "Replacement": "Contoso Prod"}),
            ("send_message", {"Recipient": "parent-1", "Message": "Reviewed Contoso Prod reference."}),
        ):
            with self.subTest(allow_tool=tool):
                _, parsed, _ = self.run_inproc(self.agy_payload(tool, args))
                self.assertEqual(parsed, {"decision": "allow"})

        for tool, args in (
            ("write_file", {"Path": doc_path, "Content": f"Workspace {CUSTOMER_ID}\n"}),
            ("send_message", {"Recipient": "parent-1", "Message": f"Workspace {CUSTOMER_ID}"}),
        ):
            with self.subTest(deny_guid_tool=tool):
                _, parsed, _ = self.run_inproc(self.agy_payload(tool, args))
                self.assertEqual(parsed["decision"], "deny")
                self.assertIn("TURBO.FABRIC.CUSTOMER_WORKSPACE", str(parsed["reason"]))

    def test_denies_unattended_mcp_tools_cleanly_before_cli_confirmation(self) -> None:
        for tool, args in (
            ("mcp_context7_resolve-library-id", {"libraryName": "Power BI", "query": "Copilot"}),
            ("call_mcp_tool", {"ServerName": "context7", "ToolName": "query-docs", "Arguments": {}}),
            ("read_resource", {"ServerName": "notion", "Uri": "notion://page"}),
        ):
            with self.subTest(tool=tool):
                _, parsed, _ = self.run_inproc(self.agy_payload(tool, args))
                self.assertEqual(parsed["decision"], "deny")
                self.assertIn("TURBO.MCP.DISABLED", str(parsed["reason"]))

    def test_denies_tampering_with_staged_hooks_json_even_without_explicit_protect(self) -> None:
        bare_policy = self.runs / "bare.policy.json"
        compile_session_policy(target_root=self.target, worktree=self.wt, out=bare_policy, protect=[self.runs])
        hooks_path = str(self.wt / ".agents" / "hooks.json")

        for tool, args in (
            ("write_file", {"Path": hooks_path, "Content": "{}"}),
            ("edit_file", {"Path": hooks_path, "Target": "a", "Replacement": "b"}),
            ("run_command", {"CommandLine": "rm .agents/hooks.json"}),
            ("run_command", {"CommandLine": "rm -rf .agents"}),
            ("run_command", {"CommandLine": "Remove-Item -Recurse -Force .agents"}),
        ):
            with self.subTest(tool=tool, args=args):
                code, out, _ = agy_hook.run_agy_hook(str(bare_policy), str(self.log), self.agy_payload(tool, args))
                self.assertEqual(code, 0)
                parsed = json.loads(out)
                self.assertEqual(parsed["decision"], "deny")
                self.assertIn("TURBO.TAMPER.ENGINE", parsed["reason"])

    def test_denies_bash_no_verify_and_cd_outside(self) -> None:
        _, p1, _ = self.run_inproc(self.agy_payload("run_command", {"CommandLine": "git commit --no-verify -m x"}))
        self.assertEqual(p1["decision"], "deny")

        _, p2, _ = self.run_inproc(self.agy_payload("run_command", {"CommandLine": f'cd "{self.outside}" && ls'}))
        self.assertEqual(p2["decision"], "deny")
        self.assertIn("TURBO.WORKTREE.CD_OUTSIDE", str(p2["reason"]))

    def test_supports_before_tool_event_name(self) -> None:
        _, parsed, _ = self.run_inproc(
            self.agy_payload("read_file", {"Path": ".env"}, event_name="BeforeTool")
        )
        self.assertEqual(parsed["decision"], "deny")


class TestAgyHookFailClosedWithExitZero(AgyHookCase):
    def test_missing_corrupt_or_tampered_policy_returns_exit_0_and_deny_json(self) -> None:
        missing = str(self.runs / "does-not-exist.policy.json")
        code, out, _ = agy_hook.run_agy_hook(missing, str(self.log), self.agy_payload("read_file", {"Path": "a.py"}))
        self.assertEqual(code, 0)
        parsed = json.loads(out)
        self.assertEqual(parsed["decision"], "deny")
        self.assertIn("TURBO.POLICY.UNAVAILABLE", parsed["reason"])

        raw = json.loads(self.policy_path.read_text(encoding="utf-8"))
        raw["customer_workspaces"] = []
        self.policy_path.write_text(json.dumps(raw), encoding="utf-8")
        code2, out2, _ = agy_hook.run_agy_hook(
            str(self.policy_path), str(self.log), self.agy_payload("read_file", {"Path": "a.py"})
        )
        self.assertEqual(code2, 0)
        self.assertEqual(json.loads(out2)["decision"], "deny")

    def test_empty_or_malformed_stdin_returns_exit_0_and_deny_json(self) -> None:
        for bad in ("", "   ", "{not json", "[1,2]"):
            with self.subTest(bad=bad):
                _, parsed, _ = self.run_inproc(bad)
                self.assertEqual(parsed["decision"], "deny")

    def test_unexpected_exception_returns_exit_0_and_deny_json(self) -> None:
        with patch("harness.core.turbo_hook.evaluate_session_event", side_effect=RuntimeError("boom")):
            _, parsed, _ = self.run_inproc(self.agy_payload("read_file", {"Path": "a.py"}))
        self.assertEqual(parsed["decision"], "deny")
        self.assertIn("TURBO.HOOK.ERROR", str(parsed["reason"]))

    def test_subprocess_isolated_mode_and_bad_args_always_exit_0(self) -> None:
        payload = self.agy_payload("write_file", {"Path": ".env", "Content": "SECRET=1"})
        proc = subprocess.run(
            [sys.executable, "-I", str(AGY_HOOK_SCRIPT), "--policy", str(self.policy_path), "--denial-log", str(self.log)],
            input=payload,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(proc.returncode, 0)
        parsed = json.loads(proc.stdout)
        self.assertEqual(parsed["decision"], "deny")
        self.assertEqual(set(parsed.keys()), {"decision", "reason"})

        bad_args = subprocess.run(
            [sys.executable, "-I", str(AGY_HOOK_SCRIPT)],
            input=payload,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(bad_args.returncode, 0)
        self.assertEqual(json.loads(bad_args.stdout)["decision"], "deny")


class TestCrossAdapterParityAndSingleParse(AgyHookCase):
    def claude_payload(self, tool_name: str, tool_input: dict[str, object]) -> str:
        return json.dumps(
            {
                "session_id": "s-parity",
                "cwd": str(self.wt),
                "hook_event_name": "PreToolUse",
                "tool_name": tool_name,
                "tool_input": tool_input,
            }
        )

    def test_claude_and_antigravity_enforce_identical_decisions_and_rule_ids(self) -> None:
        spec_path = self.runs / "self-check" / "task.json"
        self_check_cmd = f'node "{ENGINE_ROOT / "dist" / "src" / "bin.js"}" self-check --spec "{spec_path}"'
        cases: list[tuple[str, tuple[str, dict[str, object]], tuple[str, dict[str, object]], str, str | None]] = [
            (
                "allow_self_check",
                ("Bash", {"command": self_check_cmd}),
                ("run_command", {"CommandLine": self_check_cmd}),
                "allow",
                None,
            ),
            (
                "deny_self_check_spec_tamper",
                ("Write", {"file_path": str(spec_path), "content": "{}"}),
                ("write_file", {"Path": str(spec_path), "Content": "{}"}),
                "deny",
                "TURBO.TAMPER.ENGINE",
            ),
            (
                "deny_unattended_mcp",
                ("mcp__context7__query", {"libraryName": "Power BI"}),
                ("mcp_context7_query", {"libraryName": "Power BI"}),
                "deny",
                "TURBO.MCP.DISABLED",
            ),
            (
                "deny_customer_workspace_over_mcp",
                ("mcp__fabric__list", {"workspace": "Contoso Prod"}),
                ("call_mcp_tool", {"ServerName": "fabric", "Arguments": {"workspace": "Contoso Prod"}}),
                "deny",
                "TURBO.FABRIC.CUSTOMER_WORKSPACE",
            ),
            (
                "deny_parent_folder_tamper",
                ("Bash", {"command": "rm -rf .agents"}),
                ("run_command", {"CommandLine": "rm -rf .agents"}),
                "deny",
                "TURBO.TAMPER.ENGINE",
            ),
            (
                "deny_parent_folder_tamper_via_var",
                ("Bash", {"command": 'D=".agents"; rm -rf "$D"'}),
                ("run_command", {"CommandLine": 'D=".agents"; rm -rf "$D"'}),
                "deny",
                "TURBO.TAMPER.ENGINE",
            ),
            (
                "deny_secret_read",
                ("Read", {"file_path": str(self.wt / ".env")}),
                ("read_file", {"Path": str(self.wt / ".env")}),
                "deny",
                "AT.SECRETS.DENY_PATH",
            ),
            (
                "deny_write_outside",
                ("Write", {"file_path": str(self.outside / "x.txt"), "content": "x"}),
                ("write_file", {"Path": str(self.outside / "x.txt"), "Content": "x"}),
                "deny",
                "TURBO.WORKTREE.WRITE_OUTSIDE",
            ),
        ]
        for label, (c_tool, c_in), (a_tool, a_in), expected_decision, expected_rule in cases:
            with self.subTest(label=label):
                c_code, _, c_err = turbo_hook.run_hook(str(self.policy_path), str(self.log), self.claude_payload(c_tool, c_in))
                a_code, a_out, _ = agy_hook.run_agy_hook(str(self.policy_path), str(self.log), self.agy_payload(a_tool, a_in))
                self.assertEqual(a_code, 0)
                a_parsed = json.loads(a_out)
                if expected_decision == "allow":
                    self.assertEqual(c_code, 0)
                    self.assertEqual(a_parsed, {"decision": "allow"})
                else:
                    self.assertEqual(c_code, 2)
                    self.assertEqual(a_parsed["decision"], "deny")
                    assert expected_rule is not None
                    self.assertIn(f"[{expected_rule}]", c_err)
                    self.assertIn(f"[{expected_rule}]", a_parsed["reason"])

    def test_each_pre_tool_use_invocation_parses_stdin_json_at_most_once(self) -> None:
        real_loads = json.loads

        def count_stdin_parses(fn: object, stdin_text: str) -> int:
            stdin_calls = 0

            def spy(text: str, *args: object, **kwargs: object) -> object:
                nonlocal stdin_calls
                if text.strip() == stdin_text.strip():
                    stdin_calls += 1
                return real_loads(text, *args, **kwargs)

            with patch("json.loads", side_effect=spy):
                fn()
            return stdin_calls

        agy_allow = self.agy_payload("read_file", {"Path": str(self.wt / "src" / "app.py")})
        agy_deny = self.agy_payload("run_command", {"CommandLine": "rm -rf .agents"})
        claude_allow = self.claude_payload("Read", {"file_path": str(self.wt / "src" / "app.py")})
        claude_deny = self.claude_payload("Write", {"file_path": str(self.wt / ".env"), "content": "x"})

        self.assertEqual(count_stdin_parses(lambda: agy_hook.run_agy_hook(str(self.policy_path), str(self.log), agy_allow), agy_allow), 1)
        self.assertEqual(count_stdin_parses(lambda: agy_hook.run_agy_hook(str(self.policy_path), str(self.log), agy_deny), agy_deny), 1)
        self.assertEqual(count_stdin_parses(lambda: turbo_hook.run_hook(str(self.policy_path), str(self.log), claude_allow), claude_allow), 1)
        self.assertEqual(count_stdin_parses(lambda: turbo_hook.run_hook(str(self.policy_path), str(self.log), claude_deny), claude_deny), 1)


if __name__ == "__main__":
    unittest.main()
