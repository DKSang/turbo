"""Seam 3: Turbo's per-session PreToolUse hook. Payload in, decision out; plus fail-closed behaviour."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from harness.core import turbo_hook
from harness.core.turbo_hook import compile_session_policy, load_session_policy, run_hook

ENGINE_ROOT = Path(__file__).resolve().parents[3]
HOOK_SCRIPT = ENGINE_ROOT / "harness" / "core" / "turbo_hook.py"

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


class SessionCase(unittest.TestCase):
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
        self.policy_path = self.runs / "t.hook-policy.json"
        self.log = self.runs / "t.hook-denials.jsonl"
        compile_session_policy(target_root=self.target, worktree=self.wt, out=self.policy_path, protect=[self.runs])
        self.policy = load_session_policy(self.policy_path)

    def payload(self, tool: str, **tool_input: object) -> str:
        return json.dumps({"session_id": "s", "cwd": str(self.wt), "hook_event_name": "PreToolUse", "tool_name": tool, "tool_input": tool_input})

    def decide(self, tool: str, **tool_input: object):
        return turbo_hook.evaluate_session_event(self.payload(tool, **tool_input), self.policy)

    def assertDenied(self, tool: str, rule: str | None = None, **tool_input: object) -> None:
        d = self.decide(tool, **tool_input)
        self.assertEqual(d.decision, "deny", f"{tool} {tool_input} -> {d}")
        if rule:
            self.assertEqual(d.rule_id, rule)

    def assertAllowed(self, tool: str, **tool_input: object) -> None:
        d = self.decide(tool, **tool_input)
        self.assertEqual(d.decision, "allow", f"{tool} {tool_input} -> {d}")


class TestSecrets(SessionCase):
    def test_env_files_are_denied_for_read_and_write(self) -> None:
        for tool in ("Read", "Write", "Edit"):
            self.assertDenied(tool, "AT.SECRETS.DENY_PATH", file_path=".env")
        self.assertDenied("Write", file_path="config/.env.local")
        self.assertDenied("Read", file_path=str(self.outside / ".env"))
        self.assertDenied("Bash", command="cat .env")

    def test_example_env_files_are_allowed(self) -> None:
        self.assertAllowed("Read", file_path=".env.example")

    def test_msal_token_caches_are_denied(self) -> None:
        self.assertDenied("Read", file_path="msal_cache.json")
        self.assertDenied("Read", file_path=str(self.outside / ".azure" / "msal_token_cache.json"))
        self.assertDenied("Bash", command=f'type "{self.outside / "msal_cache.json"}"')

    def test_key_files_are_denied(self) -> None:
        for name in ("deploy/server.pem", "keys/signing.key", "home/id_rsa", "cert.pfx"):
            self.assertDenied("Read", file_path=name)
        self.assertDenied("Write", file_path="keys/signing.key")

    def test_customer_directory_is_denied_inside_and_outside_the_worktree(self) -> None:
        self.assertDenied("Read", file_path="customer/data.csv")
        self.assertDenied("Write", file_path="customer/new.csv")
        self.assertDenied("Bash", command="cat customer/data.csv")
        self.assertDenied("Read", file_path=str(self.outside / "checkout" / "customer" / "data.csv"))

    def test_ordinary_source_files_are_allowed(self) -> None:
        self.assertAllowed("Read", file_path="src/app.py")
        self.assertAllowed("Bash", command="npm test")

    def test_target_repo_can_add_secret_globs_but_not_remove_turbo_ones(self) -> None:
        (self.target / "harness.yaml").write_text(
            TARGET_CONFIG + 'layer2_static:\n  secrets_hygiene:\n    deny_read_write_globs: ["secrets/**"]\n    allow_example_globs: ["**"]\n',
            encoding="utf-8",
        )
        compile_session_policy(target_root=self.target, worktree=self.wt, out=self.policy_path)
        self.policy = load_session_policy(self.policy_path)
        self.assertDenied("Read", file_path="secrets/a.txt")
        self.assertDenied("Read", file_path=".env")


class TestCustomerWorkspace(SessionCase):
    def test_command_naming_a_customer_workspace_id_is_denied(self) -> None:
        self.assertDenied("Bash", "TURBO.FABRIC.CUSTOMER_WORKSPACE", command=f"fab ls -w {CUSTOMER_ID}")

    def test_url_naming_a_customer_workspace_is_denied(self) -> None:
        self.assertDenied("WebFetch", "TURBO.FABRIC.CUSTOMER_WORKSPACE", url=f"https://api.fabric.microsoft.com/v1/workspaces/{CUSTOMER_ID}/items")

    def test_mcp_call_and_name_matching_are_case_insensitive(self) -> None:
        self.assertDenied("mcp__fabric__list_items", "TURBO.FABRIC.CUSTOMER_WORKSPACE", workspace="contoso PROD")

    def test_a_file_that_only_mentions_a_customer_workspace_name_may_be_written(self) -> None:
        text = "Không đụng Contoso Prod; chỉ đọc kết quả từ Lab."
        self.assertAllowed("Write", file_path="docs/reports/review.md", content=text)
        self.assertAllowed("Edit", file_path="docs/reports/review.md", old_string="a", new_string=text)
        self.assertAllowed("MultiEdit", file_path="docs/reports/review.md", edits=[{"old_string": "a", "new_string": text}])
        self.assertAllowed("NotebookEdit", notebook_path="nb.ipynb", new_source=text)

    def test_a_file_that_embeds_a_customer_workspace_id_is_still_denied(self) -> None:
        for tool, args in (
            ("Write", {"file_path": "scripts/lab_kql.py", "content": f'WORKSPACE = "{CUSTOMER_ID}"'}),
            ("Edit", {"file_path": "scripts/lab_kql.py", "old_string": "a", "new_string": f"id={CUSTOMER_ID.upper()}"}),
            ("NotebookEdit", {"notebook_path": "nb.ipynb", "new_source": f"ws = '{CUSTOMER_ID}'"}),
        ):
            self.assertDenied(tool, "TURBO.FABRIC.CUSTOMER_WORKSPACE", **args)

    def test_a_bash_command_or_url_naming_a_customer_workspace_by_name_is_still_denied(self) -> None:
        self.assertDenied("Bash", "TURBO.FABRIC.CUSTOMER_WORKSPACE", command='fab ls -w "Contoso Prod"')
        self.assertDenied("Bash", "TURBO.FABRIC.CUSTOMER_WORKSPACE", command="cat > notes.md <<'EOF'\nTask: look at Contoso Prod\nEOF")
        self.assertDenied("WebFetch", "TURBO.FABRIC.CUSTOMER_WORKSPACE", url="https://api.fabric.microsoft.com/v1/workspaces?name=Contoso Prod")

    def test_a_tool_with_a_path_argument_is_not_mistaken_for_a_file_edit(self) -> None:
        self.assertDenied("mcp__fabric__get_item", "TURBO.FABRIC.CUSTOMER_WORKSPACE", path="Contoso Prod/Model.SemanticModel")

    def test_lab_workspace_is_allowed(self) -> None:
        self.assertAllowed("Bash", command=f"fab ls -w {LAB_ID}")
        self.assertAllowed("WebFetch", url=f"https://api.fabric.microsoft.com/v1/workspaces/{LAB_ID}/items")

    def test_target_without_configuration_has_no_customer_identifiers(self) -> None:
        (self.target / "harness.yaml").unlink()
        compile_session_policy(target_root=self.target, worktree=self.wt, out=self.policy_path)
        self.policy = load_session_policy(self.policy_path)
        self.assertEqual(self.policy.customer_workspaces, ())
        self.assertDenied("Read", file_path=".env")


class TestWorktreeBoundary(SessionCase):
    def test_write_inside_the_worktree_is_allowed(self) -> None:
        self.assertAllowed("Write", file_path="src/new.py")
        self.assertAllowed("Write", file_path=str(self.wt / "src" / "new.py"))
        self.assertAllowed("Edit", file_path=str(self.wt / "README.md"))
        self.assertAllowed("Bash", command="echo hi > out.txt")

    def test_write_outside_the_worktree_is_denied(self) -> None:
        self.assertDenied("Write", "TURBO.WORKTREE.WRITE_OUTSIDE", file_path=str(self.outside / "x.py"))
        self.assertDenied("Write", "TURBO.WORKTREE.WRITE_OUTSIDE", file_path="../../../../elsewhere/x.py")
        self.assertDenied("Edit", file_path=str(self.target / "README.md"))
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f'echo hi > "{self.outside / "x.txt"}"')
        self.assertDenied("Bash", command=f'Set-Content -Path "{self.outside / "x.txt"}" -Value hi')

    def test_heredoc_write_with_a_literal_backslash_n_is_not_read_as_a_drive_path(self) -> None:
        script = "python - <<'EOF'\nfrom pathlib import Path\nPath('a.txt').write_text('\\n'.join(['a']))\nEOF"
        self.assertIn("'\\n'", script)
        self.assertAllowed("Bash", command=script)
        self.assertAllowed("Bash", command=script.replace("'\\n'", "'\\r\\n'"))

    def test_heredoc_write_to_an_absolute_path_outside_the_worktree_is_still_denied(self) -> None:
        target = (self.outside / "x.txt").as_posix()
        script = f"python - <<'EOF'\nfrom pathlib import Path\nPath('{target}').write_text('\\n'.join(['a']))\nEOF"
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=script)

    def test_unverifiable_write_targets_are_denied(self) -> None:
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command="echo hi > $SOMEWHERE/x.txt")

    def test_changing_directory_out_of_the_worktree_is_denied(self) -> None:
        self.assertDenied("Bash", "TURBO.WORKTREE.CD_OUTSIDE", command="cd .. && echo hi > x.txt")
        self.assertDenied("Bash", command=f'cd "{self.outside}"')
        self.assertAllowed("Bash", command="cd src && ls")

    def test_reading_outside_the_worktree_is_allowed(self) -> None:
        self.assertAllowed("Read", file_path=str(self.outside / "notes.txt"))

    def test_symlink_or_dotdot_cannot_escape(self) -> None:
        self.assertDenied("Write", file_path=str(self.wt / "src" / ".." / ".." / ".." / ".." / "elsewhere" / "x.py"))


class TestRealRunHeredocs(SessionCase):
    """Commands rebuilt from a real run's denial log (22 denials, 12 of them false positives on Bash scripts).

    The log truncates each command at 300 characters, so the first part of every command here is the
    logged text and the rest is filled in the way the agent wrote it. Paths are mapped onto this test's
    temporary folders: `self.wt` is the task worktree, `self.outside` is anything else on disk.
    """

    def setUp(self) -> None:
        super().setUp()
        self.w = self.wt.as_posix()
        self.lab_results = (self.outside / "fabric-model-analyzer-lab" / "tests" / "e2e" / "results").as_posix()
        self.scratch = (self.outside / "scratchpad").as_posix()
        self.brain = (self.outside / "brain" / "scratch" / "refresh_cu_out").as_posix() + "/"

    def bash(self, command: str) -> None:
        self.assertAllowed("Bash", command=command)

    def test_python_heredoc_that_edits_a_worktree_file_is_allowed_though_it_mentions_a_path_outside(self) -> None:
        script = (
            f"cd \"{self.w}\" && python - <<'EOF'\n"
            'p="scripts/review/review_7861_cu.py"\n'
            's=open(p,encoding="utf-8").read()\n'
            'a=s.index("            # per-step attribution")\n'
            'b=s.index("        print(f\\"loaded {rk} {rd}\\"")\n'
            "new='''            # per-step attribution: first-match over every (page, step, phase) interval\n"
            f'            RESULTS = Path("{self.lab_results}")\n'
            "'''\n"
            "s=s[:a]+new+s[b:]\n"
            'open(p,"w",encoding="utf-8").write(s)\n'
            "EOF"
        )
        self.bash(script)
        self.bash(script.split(" && ", 1)[1])

    def test_python_heredoc_that_only_reads_a_variable_path_is_allowed(self) -> None:
        self.bash(
            "python -X utf8 - <<'EOF'\n"
            "import json\n"
            f'p="{self.brain}"\n'
            'runs=json.load(open(p+"runs.json",encoding="utf-8"))\n'
            'print("key dur_s | refresh_cu | ops(cu,chunks,dur_s) | tables n")\n'
            "for k, v in runs.items():\n"
            '    print(k.replace("_", " "), v["refresh_cu"])\n'
            "EOF"
        )

    def test_python_heredoc_reading_with_csv_json_glob_and_read_text_is_allowed(self) -> None:
        self.bash(
            "python - <<'EOF'\n"
            "import csv, glob, json\n"
            "from pathlib import Path\n"
            f'D = "{self.lab_results}"\n'
            "rows = list(csv.reader(open(D + '/a.csv')))\n"
            "meta = json.load(open(D + '/b.json', encoding='utf-8'))\n"
            "text = Path(D, 'c.txt').read_text(encoding='utf-8')\n"
            "names = glob.glob(D + '/*/summary.json')\n"
            "for f in sorted(Path(D).glob('*.json')):\n"
            "    print(f.name)\n"
            "with open(D + '/d.txt', 'r') as fh, open(D + '/e.bin', 'rb') as gh:\n"
            "    print(fh.read(), gh.read())\n"
            "EOF"
        )

    def test_python_heredoc_with_odd_literals_is_allowed(self) -> None:
        self.bash(
            "python -X utf8 -I - <<'EOF'\n"
            "import re, os\n"
            'P="docs/reports/133-review-7861-7865-number-accuracy.md"\n'
            'L=open(P,encoding="utf-8").read().split("\\n")\n'
            "keep=[x for x in L if x.startswith('8:') or x.startswith('1:')]\n"
            'SUFFIX = "/tests/e2e/results"\n'
            "reps=[\n"
            '("cộng `39.8` cho `■月選択 → 直近月` no-op |", "cộng `39.8` cho `■月選択 → 直近月` no-op (bước `2`) |"),\n'
            "]\n"
            "s=open(P,encoding='utf-8').read()\n"
            "for a,b in reps:\n"
            "    s=s.replace(a,b)\n"
            'open(P,"w",encoding="utf-8").write(s)\n'
            "EOF"
        )

    def test_python_heredoc_that_writes_inside_the_worktree_is_allowed(self) -> None:
        self.bash(
            "python - <<'EOF'\n"
            "from pathlib import Path\n"
            "import shutil, os\n"
            "out = Path('docs/assets/out')\n"
            "out.mkdir(parents=True, exist_ok=True)\n"
            "(out / 'a.txt').write_text('x')\n"
            "(out / 'b.bin').write_bytes(b'x')\n"
            "shutil.copy('docs/a.md', 'docs/assets/out/a.md')\n"
            "with open(out / 'c.log', 'a') as fh:\n"
            "    fh.write('x')\n"
            "EOF"
        )

    def test_cat_heredoc_into_a_worktree_file_is_data_not_a_script(self) -> None:
        self.bash(
            f"cd \"{self.w}\" && cat > scripts/review/_explore/explore_kd.py <<'EOF'\n"
            "import csv, collections\n"
            'D = "docs/assets/research-data/133-review-7861-7865/"\n'
            "rows = list(csv.DictReader(open(D + 'x.csv', encoding='utf-8')))\n"
            "print('8:', len(rows))\n"
            f"RESULTS = \"{self.lab_results}\"\n"
            "open('out.txt', 'w').write('x')\n"
            "EOF"
        )
        self.bash(
            f"cd {self.w} && cat > _ground.py <<'EOF'\n"
            'P = r"docs/reports/133-review-7861-7865-number-accuracy.md"\n'
            'B = "docs/assets/research-data/133-review-7861-7865/"\n'
            "def s(*names):\n"
            '  return ", ".join(f"`{B}{n}`" for n in names)\n'
            "EOF"
        )

    def test_angle_brackets_inside_a_quoted_sed_script_are_not_redirections(self) -> None:
        self.bash(
            "sed -i 's/<cu_filter.executing_user trong summary_filtered.json>/<versions.<ver>.cu_filter.executing_user trong summary_filtered.json>/' scripts/review/README.md"
            " && sed -i 's/(= cu_filter.executing_user in summary_filtered.json)/(= versions.<ver>.cu_filter.executing_user in summary_filtered.json)/' scripts/review/README.md"
        )

    def test_a_real_redirection_after_a_quoted_angle_bracket_is_still_a_write(self) -> None:
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"echo 'a>b' > {self.outside.as_posix()}/x.txt")

    def test_powershell_null_redirection_is_allowed_unless_null_var_was_assigned(self) -> None:
        self.bash("Get-ChildItem -Path .claude, .agents, docs -Depth 2 -Name 2>$null")
        self.bash("Write-Output ok >$NULL")
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"null={self.outside.as_posix()}/x.txt; echo hi > $null")
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command="read null; echo hi > $null")
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command="echo hi > $null/x.txt")

    def test_python_heredoc_writes_outside_the_worktree_are_denied_in_every_write_form(self) -> None:
        out = (self.outside / "x.txt").as_posix()
        forms = {
            "open w": f"open('{out}', 'w').write('x')",
            "open wb mode kw": f"open('{out}', mode='wb').write(b'x')",
            "open a": f"open('{out}', 'a').write('x')",
            "open x": f"open('{out}', 'x').write('x')",
            "open r+": f"open('{out}', 'r+').write('x')",
            "write_text": f"from pathlib import Path\nPath('{out}').write_text('x')",
            "write_bytes": f"from pathlib import Path\nPath('{out}').write_bytes(b'x')",
            "path open w": f"from pathlib import Path\nPath('{out}').open('w').write('x')",
            "mkdir": f"from pathlib import Path\nPath('{out}').mkdir(parents=True)",
            "touch via variable": f"from pathlib import Path\np = Path('{out}')\np.touch()",
            "unlink": f"import os\nos.remove('{out}')",
            "shutil copy dest": f"import shutil\nshutil.copy('a.txt', '{out}')",
            "shutil move dest": f"import shutil\nshutil.move('a.txt', '{out}')",
            "to_csv": f"import pandas as pd\npd.DataFrame().to_csv('{out}')",
            "to_json kw": f"import pandas as pd\npd.DataFrame().to_json(path_or_buf='{out}')",
            "variable directory": f"D = '{self.outside.as_posix()}/'\nopen(D + 'x.txt', 'w').write('x')",
            "f-string path": f"D = '{self.outside.as_posix()}'\nopen(f'{{D}}/x.txt', 'w').write('x')",
            "with open": f"with open('{out}', 'w') as fh:\n    fh.write('x')",
        }
        for name, code in forms.items():
            with self.subTest(name):
                self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"python - <<'EOF'\n{code}\nEOF")
                self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"cd \"{self.w}\" && python -X utf8 - <<'PYEOF'\n{code}\nPYEOF")

    def test_a_heredoc_script_that_writes_outside_is_denied_even_when_it_also_reads_outside(self) -> None:
        self.assertDenied(
            "Bash",
            "TURBO.WORKTREE.WRITE_OUTSIDE",
            command=(
                "python - <<'EOF'\n"
                f"D = '{self.lab_results}'\n"
                "rows = open(D + '/a.csv').read()\n"
                f"open('{self.scratch}/copy.csv', 'w').write(rows)\n"
                "EOF"
            ),
        )

    def test_a_script_that_cannot_be_parsed_keeps_the_conservative_scan(self) -> None:
        out = (self.outside / "x.txt").as_posix()
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"node - <<'EOF'\nrequire('fs').writeFileSync('{out}', 'x')\nEOF")
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"python - <<'EOF'\nopen('{out}', 'w').write('x'\nEOF")

    def test_shell_and_data_heredocs_that_write_outside_are_denied(self) -> None:
        out = (self.outside / "x.txt").as_posix()
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"cat > '{out}' <<'EOF'\nhello\nEOF")
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"tee {out} <<'EOF'\nhello\nEOF")
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"bash <<'EOF'\necho hi > {out}\nEOF")
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"cat <<'EOF' | python\nopen('{out}', 'w').write('x')\nEOF")

    def test_heredoc_variants_are_still_checked(self) -> None:
        out = (self.outside / "x.txt").as_posix()
        variants = {
            "tabs stripped by <<-": f"python - <<-EOF\n\topen('{out}', 'w').write('x')\n\tEOF",
            "CRLF line endings": f"python - <<'EOF'\r\nopen('{out}', 'w').write('x')\r\nEOF\r\n",
            "no closing tag": f"python - <<'EOF'\nopen('{out}', 'w').write('x')\n",
            "two heredocs on one line": f"cat <<'A' > {self.w}/a.txt && cat <<'B' > {out}\none\nA\ntwo\nB",
        }
        for variant, command in variants.items():
            with self.subTest(variant=variant):
                self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=command)

    def test_a_commit_message_heredoc_is_allowed(self) -> None:
        self.bash("git add -A && git commit -m \"$(cat <<'EOF'\nfix: open(p, 'w') in docs\n\nCo-Authored-By: Someone <a@b.c>\nEOF\n)\"")

    def test_a_heredoc_tag_inside_quotes_does_not_hide_the_lines_after_it(self) -> None:
        out = (self.outside / "x.txt").as_posix()
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"echo \"cat <<EOF\"\necho hi > {out}\nEOF")

    def test_the_agents_own_scratchpad_outside_the_worktree_stays_denied(self) -> None:
        self.assertDenied("Write", "TURBO.WORKTREE.WRITE_OUTSIDE", file_path=f"{self.scratch}/explore_refresh.py", content="print(1)")
        self.assertDenied(
            "Bash",
            "TURBO.WORKTREE.WRITE_OUTSIDE",
            command=f"cat > \"{self.scratch}/ground.py\" <<'EOF'\nimport sys, io\nP = r\"docs/reports/x.md\"\nEOF",
        )
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f"cat > \"{self.scratch}/spec.md\" <<'EOF'\n# 10: Review\nEOF")

    def test_changing_directory_outside_the_worktree_stays_denied(self) -> None:
        for target in (self.outside / ".scratch" / "7860", self.outside, Path(self.lab_results)):
            self.assertDenied("Bash", "TURBO.WORKTREE.CD_OUTSIDE", command=f"cd \"{target.as_posix()}/\" && ls -la && wc -c *.md")

    def test_a_write_through_an_unresolvable_loop_variable_stays_denied(self) -> None:
        self.assertDenied(
            "Bash",
            "TURBO.PATH.UNRESOLVABLE",
            command="for f in review_7861_cu.py lab_kql.py; do\n  sed -i 's/a/b/' $f\ndone",
        )


class TestShellVariableWriteTargets(SessionCase):
    """Write targets containing shell variables must fail closed unless provably inside the worktree."""

    def setUp(self) -> None:
        super().setUp()
        self.w = self.wt.as_posix()
        self.out_dir = self.outside.as_posix()

    def test_unresolved_shell_variables_in_write_targets_are_denied(self) -> None:
        cases = (
            'mkdir -p "$SC/out"',
            'mkdir "${SC}/out"',
            'python scripts/run.py --out "$SC/out"',
            'python scripts/run.py --out="$SC/out"',
            'python scripts/run.py --output-dir "$SC/out"',
            'echo hi > "$OUT/x.txt"',
            'echo hi >>"$OUT/x.txt"',
            'cp a.txt "$OUT/b.txt"',
            'mv a.txt "$OUT/b.txt"',
            'tee "$OUT/log.txt"',
            'Set-Content -Path "$SC/x.txt" -Value hi',
            'curl -o "$SC/data.json" https://example.com/data.json',
            'bash -c \'mkdir -p "$SC/out"\'',
        )
        for cmd in cases:
            with self.subTest(cmd=cmd):
                self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command=cmd)

    def test_unassigned_variable_is_denied_even_if_present_in_process_environment(self) -> None:
        with patch.dict(os.environ, {"TURBO_TEST_WT_VAR": str(self.wt)}):
            self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='mkdir -p "$TURBO_TEST_WT_VAR/sub"')
            self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='echo hi > "$TURBO_TEST_WT_VAR/x.txt"')

    def test_same_command_assignments_inside_the_worktree_are_allowed(self) -> None:
        cases = (
            'OUT="docs/out"; mkdir -p "$OUT/sub"',
            f'OUT="{self.w}/tmp" && python scripts/run.py --out "$OUT/res"',
            'export OUT="tmp_out"; echo hi > "$OUT/a.txt"',
            'BASE="docs"; OUT="$BASE/out"; mkdir -p "${OUT}/sub"',
            'OUT="docs/my dir"; mkdir -p "$OUT/sub"',
            '$OUT = "docs/out"; mkdir "$OUT/sub"',
            f'cd "{self.w}" && OUT="docs/out" && mkdir -p "$OUT/sub" && python scripts/run.py --out "$OUT/sub"',
            'OUT="docs/out"; cp README.md "$OUT/copy.md"',
            'bash -c \'OUT="docs/out"; mkdir -p "$OUT/sub"\'',
        )
        for cmd in cases:
            with self.subTest(cmd=cmd):
                self.assertAllowed("Bash", command=cmd)

    def test_same_command_assignments_outside_the_worktree_are_denied(self) -> None:
        cases = (
            f'SC="{self.out_dir}"; mkdir -p "$SC/out"',
            f'SC="{self.out_dir}" && python scripts/run.py --out "$SC/out"',
            f'SC="{self.out_dir}"; python scripts/run.py --out="$SC/out"',
            f'export SC="{self.out_dir}"; echo hi > "$SC/x.txt"',
            f'export SC="{self.out_dir}"; cp README.md "$SC/copy.md"',
            'SC="../outside"; mkdir -p "$SC/out"',
            f'BASE="{self.out_dir}"; SC="$BASE/sub"; mkdir -p "$SC/out"',
            f'cd "{self.w}" && SC="{self.out_dir}"; python scripts/run.py --out "$SC/out"',
            f'$SC = "{self.out_dir}"; mkdir "$SC/out"',
            f'bash -c \'SC="{self.out_dir}"; mkdir -p "$SC/out"\'',
        )
        for cmd in cases:
            with self.subTest(cmd=cmd):
                self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=cmd)

    def test_same_command_assignment_to_immutable_or_secret_path_is_denied(self) -> None:
        self.assertDenied("Bash", "AT.SHELL.IMMUTABLE_WRITE", command='H="harness.yaml"; echo x > "$H"')
        self.assertDenied("Bash", "AT.SECRETS.DENY_PATH", command='S=".env"; echo x > "$S"')

    def test_reassignment_to_outside_or_dynamic_value_is_denied(self) -> None:
        self.assertDenied(
            "Bash",
            "TURBO.WORKTREE.WRITE_OUTSIDE",
            command=f'OUT="docs/out"; mkdir -p "$OUT/a"; OUT="{self.out_dir}"; mkdir -p "$OUT/b"',
        )
        self.assertDenied(
            "Bash",
            "TURBO.PATH.UNRESOLVABLE",
            command='OUT="docs/out"; OUT="$(pwd)/.."; mkdir -p "$OUT/b"',
        )
        self.assertDenied(
            "Bash",
            "TURBO.WORKTREE.WRITE_OUTSIDE",
            command='OUT="docs/out"; OUT+="/../../../../../../outside"; mkdir -p "$OUT/x"',
        )
        self.assertDenied(
            "Bash",
            "TURBO.PATH.UNRESOLVABLE",
            command='OUT="docs/out"; unset OUT; mkdir -p "$OUT/x"',
        )

    def test_conditional_and_branching_assignment_evasions_are_denied(self) -> None:
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='false && OUT="docs/out"; mkdir -p "$OUT/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='true || OUT="docs/out"; mkdir -p "$OUT/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='true || OUT="docs/out" && mkdir -p "$OUT/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='true || A="docs" && B="$A/out" && mkdir -p "$B/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='if false; then OUT="docs/out"; fi; mkdir -p "$OUT/x"')
        self.assertDenied(
            "Bash",
            "TURBO.WORKTREE.WRITE_OUTSIDE",
            command=f'OUT="docs/out"; if true; then OUT="{self.out_dir}"; fi; mkdir -p "$OUT/x"',
        )
        self.assertDenied(
            "Bash",
            "TURBO.WORKTREE.WRITE_OUTSIDE",
            command=f'OUT="docs/out"; false || OUT="{self.out_dir}"; mkdir -p "$OUT/x"',
        )
        self.assertDenied(
            "Bash",
            "TURBO.WORKTREE.WRITE_OUTSIDE",
            command=f'OUT="docs/out"; false || OUT="{self.out_dir}" && mkdir -p "$OUT/x"',
        )
        self.assertDenied(
            "Bash",
            "TURBO.WORKTREE.WRITE_OUTSIDE",
            command=f'OUT="{self.out_dir}"; true || OUT="docs/out" && mkdir -p "$OUT/x"',
        )
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='if true; then mkdir -p "$SC/out"; fi')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='for i in 1; do mkdir -p "$SC/out"; done')

    def test_subshell_pipeline_and_prefix_env_evasions_are_denied(self) -> None:
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='(OUT="docs/out"); mkdir -p "$OUT/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='OUT="docs/out" | cat; mkdir -p "$OUT/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='X=$(echo hi; OUT="docs/out"); mkdir -p "$OUT/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='OUT="docs/out" mkdir -p "$OUT/x"')
        self.assertDenied("Bash", "TURBO.WORKTREE.WRITE_OUTSIDE", command=f'(OUT="{self.out_dir}"; mkdir -p "$OUT/x")')

    def test_quoting_expansion_and_invalidation_evasions_are_denied(self) -> None:
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='OUT="docs/a/b/c"; echo hi > \'$OUT/../../outside\'')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='OUT="docs/out"; mkdir -p "${OUT:-docs/out}/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command=f'SC="{self.out_dir}"; mkdir -p "${{SC:-docs/out}}/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command=f'OUT="docs/out"; eval "OUT={self.out_dir}"; mkdir -p "$OUT/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='OUT="docs/out"; read OUT; mkdir -p "$OUT/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='OUT="docs/out"; for OUT in a b; do mkdir -p "$OUT/x"; done')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='f() { OUT="docs/out"; }; mkdir -p "$OUT/x"')
        self.assertDenied("Bash", "TURBO.PATH.UNRESOLVABLE", command='OUT="docs/out"; mkdir -p "$out/x"')

    def test_read_only_commands_with_variables_or_quoted_out_flags_remain_allowed(self) -> None:
        self.assertAllowed("Bash", command=f'grep -n "--out" "{self.out_dir}/script.py"')
        self.assertAllowed("Bash", command=f'grep -o "pattern" "{self.out_dir}/script.py"')
        self.assertAllowed("Bash", command=f'LAB="{self.out_dir}"; python scripts/run.py --results "$LAB/in" --out docs/out')
        self.assertAllowed("Bash", command='python scripts/run.py --results "$LAB/in" --out docs/out')


class TestTamperFloor(SessionCase):
    def test_engine_policy_and_hooks_are_protected_by_absolute_path(self) -> None:
        for rel in ("harness/core/hook_runtime.py", "harness/core/turbo_hook.py", "harness/cli.py", "guardrail/turbo-layer.yaml", "src/hooks.ts"):
            self.assertDenied("Write", "TURBO.TAMPER.ENGINE", file_path=str(ENGINE_ROOT / rel))
            self.assertDenied("Edit", "TURBO.TAMPER.ENGINE", file_path=str(ENGINE_ROOT / rel))
        self.assertDenied("Bash", "TURBO.TAMPER.ENGINE", command=f'echo x >> "{ENGINE_ROOT / "harness" / "cli.py"}"')

    def test_session_policy_denial_log_and_evidence_folder_are_protected(self) -> None:
        self.assertDenied("Write", "TURBO.TAMPER.ENGINE", file_path=str(self.policy_path))
        self.assertDenied("Write", "TURBO.TAMPER.ENGINE", file_path=str(self.log))
        self.assertDenied("Write", "TURBO.TAMPER.ENGINE", file_path=str(self.runs / "task.json"))

    def test_staged_hooks_file_and_parent_folders_of_protected_paths_are_denied(self) -> None:
        hooks_path = str(self.wt / ".agents" / "hooks.json")
        self.assertDenied("Write", "TURBO.TAMPER.ENGINE", file_path=hooks_path, content="{}")
        self.assertDenied("Edit", "TURBO.TAMPER.ENGINE", file_path=hooks_path, old_string="a", new_string="b")
        for cmd in (
            "rm .agents/hooks.json",
            "rm -rf .agents",
            "Remove-Item -Recurse -Force .agents",
            "mv .agents .agents.bak",
            'D=".agents"; rm -rf "$D"',
            "rm -rf .",
            f'rm -rf "{self.runs.parent}"',
        ):
            with self.subTest(cmd=cmd):
                self.assertDenied("Bash", "TURBO.TAMPER.ENGINE", command=cmd)
        self.assertAllowed("Bash", command="mkdir -p .")

    def test_unattended_mcp_tools_are_denied_in_claude_sessions(self) -> None:
        for tool, args in (
            ("mcp__context7__resolve-library-id", {"libraryName": "Power BI"}),
            ("mcp_context7_resolve-library-id", {"libraryName": "Power BI"}),
            ("call_mcp_tool", {"ServerName": "context7", "ToolName": "query-docs", "Arguments": {}}),
            ("list_resources", {"ServerName": "notion"}),
            ("read_resource", {"ServerName": "notion", "Uri": "notion://page"}),
        ):
            with self.subTest(tool=tool):
                self.assertDenied(tool, "TURBO.MCP.DISABLED", **args)

    def test_engine_files_inside_a_worktree_are_protected_when_the_target_is_turbo_itself(self) -> None:
        for rel in ("harness/core/runner.py", "harness/profiles/base.yaml", "harness/cli.py", "harness.yaml"):
            self.assertDenied("Write", "AT.IMMUTABLE.DENY_WRITE", file_path=rel)

    def test_reading_the_engine_is_allowed(self) -> None:
        self.assertAllowed("Read", file_path=str(ENGINE_ROOT / "harness" / "cli.py"))


class TestShellRules(SessionCase):
    def test_git_bypass_and_force_push_are_denied(self) -> None:
        self.assertDenied("Bash", command="git commit --no-verify -m x")
        self.assertDenied("Bash", command="git push --force origin task")

    def test_a_confirm_required_command_is_denied_not_asked(self) -> None:
        d = self.decide("Bash", command="git push origin main")
        self.assertEqual(d.decision, "deny")
        self.assertEqual(d.rule_id, "TURBO.SHELL.CONFIRM_DENIED")


class TestFailClosed(SessionCase):
    def hook(self, policy: Path, stdin: str) -> tuple[int, str, str]:
        return run_hook(str(policy), str(self.log), stdin)

    def assertBlocked(self, result: tuple[int, str, str], rule: str) -> None:
        code, out, err = result
        self.assertEqual(code, 2, result)
        self.assertIn(rule, err)
        self.assertEqual(json.loads(out)["hookSpecificOutput"]["permissionDecision"], "deny")

    def test_missing_policy_denies_even_for_a_harmless_call(self) -> None:
        self.assertBlocked(self.hook(self.runs / "nope.json", self.payload("Read", file_path="README.md")), "TURBO.POLICY.UNAVAILABLE")

    def test_policy_never_falls_back_to_the_target_configuration(self) -> None:
        self.policy_path.unlink()
        self.assertTrue((self.target / "harness.yaml").is_file())
        self.assertBlocked(self.hook(self.policy_path, self.payload("Read", file_path="README.md")), "TURBO.POLICY.UNAVAILABLE")

    def test_corrupt_policy_denies(self) -> None:
        for text in ("{not json", "[]", "", json.dumps({"schema_version": 1})):
            self.policy_path.write_text(text, encoding="utf-8")
            self.assertBlocked(self.hook(self.policy_path, self.payload("Read", file_path="README.md")), "TURBO.POLICY.UNAVAILABLE")

    def test_tampered_policy_denies(self) -> None:
        body = json.loads(self.policy_path.read_text(encoding="utf-8"))
        body["customer_workspaces"] = []
        self.policy_path.write_text(json.dumps(body), encoding="utf-8")
        self.assertBlocked(self.hook(self.policy_path, self.payload("Read", file_path="README.md")), "TURBO.POLICY.UNAVAILABLE")

    def test_an_unexpected_exception_blocks_instead_of_exiting_one(self) -> None:
        with patch.object(turbo_hook, "evaluate_session_event", side_effect=RuntimeError("boom")):
            self.assertBlocked(self.hook(self.policy_path, self.payload("Read", file_path="README.md")), "TURBO.HOOK.ERROR")

    def test_malformed_or_empty_payload_denies(self) -> None:
        self.assertBlocked(self.hook(self.policy_path, "not json"), "AT.HOOK.INVALID_PAYLOAD")
        self.assertBlocked(self.hook(self.policy_path, ""), "TURBO.HOOK.INVALID_PAYLOAD")

    def test_allow_is_silent_so_the_permission_mode_still_decides(self) -> None:
        self.assertEqual(self.hook(self.policy_path, self.payload("Read", file_path="README.md")), (0, "", ""))

    def test_every_denial_is_appended_to_the_denial_log(self) -> None:
        self.hook(self.policy_path, self.payload("Read", file_path=".env"))
        self.hook(self.runs / "nope.json", self.payload("Read", file_path="README.md"))
        self.hook(self.policy_path, self.payload("Read", file_path="README.md"))
        lines = [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]
        self.assertEqual([e["rule_id"] for e in lines], ["AT.SECRETS.DENY_PATH", "TURBO.POLICY.UNAVAILABLE"])
        self.assertEqual(lines[0]["tool"], "Read")
        self.assertEqual(lines[0]["target"], ".env")
        self.assertIn("at", lines[0])

    def test_a_corrupt_target_configuration_stops_the_session_policy_from_compiling(self) -> None:
        (self.target / "harness.yaml").write_text("schema_version: 1\nturbo:\n  customer_workspaces: not-a-list\n", encoding="utf-8")
        with self.assertRaises(ValueError):
            compile_session_policy(target_root=self.target, worktree=self.wt, out=self.runs / "other.json")


class TestLegacyHookSubcommand(unittest.TestCase):
    def test_an_uncaught_exception_exits_two_not_one(self) -> None:
        import argparse
        import contextlib
        import io

        from harness.core import hook_runtime

        sub = hook_runtime.HookSubcommand()
        parser = argparse.ArgumentParser()
        sub.configure_parser(parser)
        args = parser.parse_args(["--agent", "claude", "--event", "pre-tool-use"])
        stderr = io.StringIO()
        with patch.object(hook_runtime, "evaluate_hook_request", side_effect=RuntimeError("boom")), contextlib.redirect_stderr(stderr), patch("sys.stdin", io.StringIO("")):
            self.assertEqual(sub.run(args, ENGINE_ROOT), 2)
        self.assertIn("boom", stderr.getvalue())


class TestAsAScript(SessionCase):
    """The hook is started by Claude Code as a plain process: check exit codes end to end."""

    def run_script(self, *args: str, stdin: str = "") -> subprocess.CompletedProcess[str]:
        return subprocess.run([sys.executable, "-I", str(HOOK_SCRIPT), *args], input=stdin, capture_output=True, text=True, encoding="utf-8", cwd=str(self.outside))

    def test_allow_and_deny_exit_codes(self) -> None:
        ok = self.run_script("hook", "--policy", str(self.policy_path), "--denial-log", str(self.log), stdin=self.payload("Read", file_path="README.md"))
        self.assertEqual((ok.returncode, ok.stdout), (0, ""))
        no = self.run_script("hook", "--policy", str(self.policy_path), "--denial-log", str(self.log), stdin=self.payload("Write", file_path=".env"))
        self.assertEqual(no.returncode, 2)
        self.assertIn("AT.SECRETS.DENY_PATH", no.stderr)

    def test_missing_policy_and_bad_arguments_exit_two(self) -> None:
        self.assertEqual(self.run_script("hook", "--policy", str(self.runs / "none.json"), stdin=self.payload("Read", file_path="a")).returncode, 2)
        self.assertEqual(self.run_script("hook", stdin="{}").returncode, 2)
        self.assertEqual(self.run_script().returncode, 2)

    def test_compile_exits_non_zero_on_a_corrupt_target_configuration(self) -> None:
        (self.target / "harness.yaml").write_text("schema_version: [unterminated\n", encoding="utf-8")
        r = self.run_script("compile", "--target", str(self.target), "--worktree", str(self.wt), "--out", str(self.runs / "p2.json"))
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse((self.runs / "p2.json").exists())


if __name__ == "__main__":
    unittest.main()
