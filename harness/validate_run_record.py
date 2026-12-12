"""Validate Turbo task run records (JSON) against evidence/schema/task-run-record.schema.json. Stdlib only.

Usage: python harness/validate_run_record.py FILE [FILE ...]   (exit 0: all valid, 1: some invalid, 2: unreadable)
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

_HARNESS_PARENT = str(Path(__file__).resolve().parent.parent)
if _HARNESS_PARENT not in sys.path:
    sys.path.insert(0, _HARNESS_PARENT)

from harness.core.layer1_arch.ssot_render import load_task_run_schema, validate_task_run_record


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: validate_run_record.py FILE [FILE ...]", file=sys.stderr)
        return 2
    schema = load_task_run_schema()
    status = 0
    for name in argv:
        try:
            record = json.loads(Path(name).read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as exc:
            print(f"{name}: cannot read: {exc}")
            return 2
        errors = validate_task_run_record(record, schema)
        if errors:
            status = 1
            print(f"{name}: INVALID")
            for err in errors:
                print(f"  {err}")
        else:
            print(f"{name}: OK")
    return status


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
