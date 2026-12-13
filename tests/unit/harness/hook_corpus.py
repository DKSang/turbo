"""Replay of the labelled hook decision corpus (`tests/fixtures/hook_corpus/corpus.jsonl`) through Turbo's session hook.

Run `python -m tests.unit.harness.hook_corpus` from the repository root to print the false-positive and
false-negative rates, as the hook was in the recorded runs and as it is today.
"""

from __future__ import annotations

import json
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

ENGINE_ROOT = Path(__file__).resolve().parents[3]
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))

from harness.core import turbo_hook
from harness.core.turbo_hook import Decision, compile_session_policy, load_session_policy

CORPUS_PATH = ENGINE_ROOT / "tests" / "fixtures" / "hook_corpus" / "corpus.jsonl"

DECISIONS = ("allow", "deny")
REQUIRED_FIELDS = ("id", "run", "tool", "input", "cwd", "recorded", "label", "why", "writes")
PLACEHOLDERS = ("worktree", "target", "lab", "scratchpad", "brain", "home")

CUSTOMER_ID = "99999999-cccc-4ccc-8ccc-999999999999"
TARGET_CONFIG = f"""\
schema_version: 1
project:
  name: corpus-target
extends:
  - builtin:base
anti_tamper:
  immutable_paths:
    - ".claude/**"
    - "harness.yaml"
  confirm_bash_patterns:
    - 'git\\s+push\\s+.*(main|release)'
  deny_bash_patterns:
    - 'git\\s+push\\s+.*(--force|--force-with-lease|\\s-f(\\s|$))'
    - 'git\\s+commit\\s+.*--no-verify'
turbo:
  customer_workspaces:
    - "{CUSTOMER_ID}"
    - "Contoso-UAT"
    - "Contoso-Prod"
"""


@dataclass(frozen=True)
class Entry:
    id: str
    run: str
    tool: str
    tool_input: dict[str, Any]
    cwd: str
    recorded: str
    label: str
    rule: str | None
    why: str
    writes: bool
    known_gap: str | None


@dataclass(frozen=True)
class Outcome:
    entry: Entry
    decision: Decision


@dataclass(frozen=True)
class Verdict:
    label: str
    decision: str
    writes: bool


@dataclass(frozen=True)
class Rates:
    denials: int
    false_positives: int
    allowed_writes: int
    false_negatives: int

    @property
    def false_positive_rate(self) -> float | None:
        return self.false_positives / self.denials if self.denials else None

    @property
    def false_negative_rate(self) -> float | None:
        return self.false_negatives / self.allowed_writes if self.allowed_writes else None


def measure(verdicts: Iterable[Verdict]) -> Rates:
    verdicts = list(verdicts)
    denied = [v for v in verdicts if v.decision == "deny"]
    allowed_writes = [v for v in verdicts if v.decision == "allow" and v.writes]
    return Rates(
        denials=len(denied),
        false_positives=sum(v.label == "allow" for v in denied),
        allowed_writes=len(allowed_writes),
        false_negatives=sum(v.label == "deny" for v in allowed_writes),
    )


def _entry_from(raw: dict[str, Any], where: str) -> Entry:
    missing = [f for f in REQUIRED_FIELDS if f not in raw]
    if missing:
        raise ValueError(f"{where}: missing {missing}")
    for field in ("recorded", "label"):
        if raw[field] not in DECISIONS:
            raise ValueError(f"{where}: {field} must be one of {DECISIONS}")
    if not str(raw["why"]).strip():
        raise ValueError(f"{where}: every label needs a reason in 'why'")
    rule = raw.get("rule")
    if raw["label"] == "deny" and not rule:
        raise ValueError(f"{where}: a deny label must name the 'rule' the hook denies with")
    if not isinstance(raw["input"], dict):
        raise ValueError(f"{where}: 'input' must be the tool input object")
    return Entry(
        id=raw["id"],
        run=raw["run"],
        tool=raw["tool"],
        tool_input=raw["input"],
        cwd=raw["cwd"],
        recorded=raw["recorded"],
        label=raw["label"],
        rule=rule,
        why=raw["why"],
        writes=bool(raw["writes"]),
        known_gap=raw.get("known_gap"),
    )


def load_corpus(path: Path = CORPUS_PATH) -> list[Entry]:
    entries = [
        _entry_from(json.loads(line), f"{path.name}:{number}")
        for number, line in enumerate(Path(path).read_text(encoding="utf-8").splitlines(), start=1)
        if line.strip()
    ]
    ids = [e.id for e in entries]
    if len(ids) != len(set(ids)):
        raise ValueError(f"{path.name}: duplicate entry ids")
    return entries


def _msys(path: Path) -> str:
    posix = path.as_posix()
    return f"/{posix[0].lower()}{posix[2:]}" if posix[1:2] == ":" else posix


def _expand(value: Any, roots: dict[str, str]) -> Any:
    if isinstance(value, str):
        for name, root in roots.items():
            value = value.replace("{" + name + "}", root)
        return value
    if isinstance(value, dict):
        return {k: _expand(v, roots) for k, v in value.items()}
    if isinstance(value, list):
        return [_expand(v, roots) for v in value]
    return value


def replay(entries: Iterable[Entry]) -> list[Outcome]:
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp).resolve()
        target = base / "target"
        worktree = target / ".sandcastle" / "worktrees" / "task-1"
        runs = target / ".turbo" / "runs" / "r1"
        roots = {name: base / name for name in PLACEHOLDERS}
        roots["target"] = target
        roots["worktree"] = worktree
        for directory in (*roots.values(), runs):
            directory.mkdir(parents=True, exist_ok=True)
        (target / "harness.yaml").write_text(TARGET_CONFIG, encoding="utf-8")
        policy_path = runs / "policy.json"
        compile_session_policy(target_root=target, worktree=worktree, out=policy_path, protect=[runs])
        policy = load_session_policy(policy_path)
        posix_roots = {name: path.as_posix() for name, path in roots.items()}
        posix_roots |= {f"{name}_msys": _msys(path) for name, path in roots.items()}
        outcomes = []
        for entry in entries:
            payload = json.dumps(
                {
                    "session_id": "corpus",
                    "cwd": str(worktree / entry.cwd),
                    "hook_event_name": "PreToolUse",
                    "tool_name": entry.tool,
                    "tool_input": _expand(entry.tool_input, posix_roots),
                }
            )
            outcomes.append(Outcome(entry, turbo_hook.evaluate_session_event(payload, policy)))
        return outcomes


def _percent(count: int, total: int) -> str:
    return f"{count}/{total} = {100 * count / total:.1f}%" if total else f"{count}/{total} = n/a"


def report(entries: list[Entry], outcomes: list[Outcome]) -> str:
    recorded = measure(Verdict(e.label, e.recorded, e.writes) for e in entries)
    current = measure(Verdict(o.entry.label, o.decision.decision, o.entry.writes) for o in outcomes)
    runs = sorted({e.run for e in entries})
    return "\n".join(
        [
            f"hook corpus: {len(entries)} entries from {len(runs)} run(s): {', '.join(runs)}",
            f"false-positive rate, hook as recorded: {_percent(recorded.false_positives, recorded.denials)} of denials",
            f"false-positive rate, hook today:       {_percent(current.false_positives, current.denials)} of denials",
            f"false-negative rate, hook as recorded: {_percent(recorded.false_negatives, recorded.allowed_writes)} of allowed writes",
            f"false-negative rate, hook today:       {_percent(current.false_negatives, current.allowed_writes)} of allowed writes",
        ]
    )


def main() -> int:
    entries = load_corpus()
    print(report(entries, replay(entries)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
