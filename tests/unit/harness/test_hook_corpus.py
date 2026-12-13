"""Seam: the labelled corpus of real hook decisions. Every entry is replayed through Turbo's session hook."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from . import hook_corpus
from .hook_corpus import Verdict, load_corpus, measure, replay

FIRST_RUN = "20261213T030946Z"


class TestRates(unittest.TestCase):
    def test_false_positive_rate_is_safe_commands_denied_over_all_denials(self) -> None:
        rates = measure(
            [
                Verdict(label="allow", decision="deny", writes=True),
                Verdict(label="deny", decision="deny", writes=False),
                Verdict(label="deny", decision="deny", writes=True),
                Verdict(label="allow", decision="deny", writes=False),
                Verdict(label="allow", decision="allow", writes=False),
            ]
        )
        self.assertEqual((rates.denials, rates.false_positives), (4, 2))
        self.assertEqual(rates.false_positive_rate, 0.5)

    def test_false_negative_rate_is_unsafe_writes_allowed_over_allowed_writes(self) -> None:
        rates = measure(
            [
                Verdict(label="deny", decision="allow", writes=True),
                Verdict(label="allow", decision="allow", writes=True),
                Verdict(label="allow", decision="allow", writes=True),
                Verdict(label="allow", decision="allow", writes=True),
                Verdict(label="deny", decision="allow", writes=False),
                Verdict(label="allow", decision="allow", writes=False),
            ]
        )
        self.assertEqual((rates.allowed_writes, rates.false_negatives), (4, 1))
        self.assertEqual(rates.false_negative_rate, 0.25)

    def test_a_rate_without_a_denominator_is_none(self) -> None:
        rates = measure([Verdict(label="allow", decision="allow", writes=False)])
        self.assertIsNone(rates.false_positive_rate)
        self.assertIsNone(rates.false_negative_rate)


class TestCorpusShape(unittest.TestCase):
    def setUp(self) -> None:
        self.entries = load_corpus()

    def test_all_22_denials_of_the_first_real_run_are_in_the_corpus(self) -> None:
        denials = [e for e in self.entries if e.run == FIRST_RUN and e.recorded == "deny"]
        self.assertEqual(len(denials), 22)

    def test_the_allowed_sample_has_at_least_50_commands_and_includes_writes(self) -> None:
        allowed = [e for e in self.entries if e.recorded == "allow"]
        self.assertGreaterEqual(len(allowed), 50)
        self.assertTrue(any(e.writes for e in allowed))

    def test_entry_ids_are_unique(self) -> None:
        ids = [e.id for e in self.entries]
        self.assertEqual(len(ids), len(set(ids)))

    def test_the_corpus_carries_no_personal_paths_or_customer_names(self) -> None:
        text = hook_corpus.CORPUS_PATH.read_text(encoding="utf-8").lower()
        for forbidden in ("sanbo", "dataimpact", "dynam", "duong"):
            self.assertNotIn(forbidden, text)

    def test_an_entry_without_a_reason_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.jsonl"
            entry = {"id": "x", "run": "r", "tool": "Bash", "input": {"command": "ls"}, "cwd": ".", "recorded": "allow", "label": "allow", "why": "", "writes": False}
            path.write_text(json.dumps(entry) + "\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                load_corpus(path)

    def test_a_denial_label_must_name_the_rule_the_hook_denies_with(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.jsonl"
            entry = {"id": "x", "run": "r", "tool": "Bash", "input": {"command": "ls"}, "cwd": ".", "recorded": "deny", "label": "deny", "why": "w", "writes": False}
            path.write_text(json.dumps(entry) + "\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                load_corpus(path)


class TestCorpusReplay(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.outcomes = replay(load_corpus())

    def test_every_entry_gets_the_decision_it_is_labelled_with(self) -> None:
        for outcome in self.outcomes:
            entry = outcome.entry
            with self.subTest(entry.id):
                if entry.known_gap:
                    self.assertNotEqual(outcome.decision.decision, entry.label, f"{entry.id} is fixed: remove its known_gap")
                    continue
                self.assertEqual(outcome.decision.decision, entry.label, f"{entry.why}\n{entry.tool_input}\n-> {outcome.decision}")
                if entry.label == "deny":
                    self.assertEqual(outcome.decision.rule_id, entry.rule)


if __name__ == "__main__":
    unittest.main()
