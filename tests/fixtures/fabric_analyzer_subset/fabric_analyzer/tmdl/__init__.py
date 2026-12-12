"""Phase B - semantic-model parsing.

The pipeline, in order:

    reader     discover and safely read the TMDL documents
    parser     TMDL text -> a tree of blocks and properties
    normalizer that tree -> ModelInventory -> model_inventory.json
    dax        candidate references out of DAX expressions
    validator  ModelInventory -> parse_summary.json

`parse_model` runs all of it and is the only entry point most callers need.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import dax, models, normalizer, parser, reader, validator
from .models import ModelInventory
from .normalizer import SCHEMA_VERSION, build_inventory, to_dict
from .parser import ParsedDocument
from .reader import ModelSource, read_all
from .validator import ParseSummary, validate

__all__ = [
    "dax", "models", "normalizer", "parser", "reader", "validator",
    "ModelInventory", "ParseSummary", "ParseResult", "SCHEMA_VERSION",
    "parse_model", "build_inventory", "to_dict", "validate", "read_all",
]


@dataclass
class ParseResult:
    """Everything one run of Phase B produced."""

    source: ModelSource
    documents: list[ParsedDocument]
    inventory: ModelInventory
    summary: ParseSummary

    @property
    def ok(self) -> bool:
        return self.summary.ok

    def inventory_dict(self) -> dict[str, Any]:
        return to_dict(self.inventory)

    def summary_dict(self) -> dict[str, Any]:
        return self.summary.to_dict()


def parse_model(model_root: Path | str) -> ParseResult:
    """Read, parse, normalize and validate one `.SemanticModel` folder."""
    source = read_all(model_root)
    documents = parser.parse_source(source)
    inventory = build_inventory(source, documents)
    summary = validate(source, documents, inventory)
    return ParseResult(source=source, documents=documents, inventory=inventory,
                       summary=summary)
