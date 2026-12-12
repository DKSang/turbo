"""Parse a PBIR-Legacy report - one `report.json` holding everything.

Legacy packs the whole report into a single document, and stores the interesting parts as
JSON *strings* nested inside that JSON: a section's `config`, a visual container's `config`
and `query`, and every `filters` array. Each has to be decoded separately, and any one of
them can be malformed without the rest being affected - so a failure here costs one object
and a warning rather than the report.
"""
from __future__ import annotations

from pathlib import Path

from .detector import (FORMAT_LEGACY, PbirParseError, binding_of, read_json,
                       read_json_string, static_resources)
from .models import (FILTER_LEVEL_PAGE, FILTER_LEVEL_REPORT, FILTER_LEVEL_VISUAL,
                     ROLE_CONDITIONAL_FORMAT, ROLE_DRILL, ROLE_FILTER, ROLE_SORT,
                     ROLE_TOOLTIP, ROLE_VISUAL_FIELD, Bookmark, Evidence, Filter, Page,
                     ReportInventory, Visual)
from .reference_extractor import alias_map, extract, extract_projection

# `visibility: 1` is HiddenInViewMode. The page still renders through a bookmark or a drill
# action, so everything it references is a live dependency - which is exactly why the flag
# has to survive into the inventory rather than being used to skip the page.
HIDDEN_IN_VIEW_MODE = 1


def _report_file(report_dir: Path) -> Path:
    direct = report_dir / "report.json"
    if direct.exists():
        return direct
    for candidate in sorted(report_dir.glob("*/report.json")):
        return candidate
    raise PbirParseError(f"No report.json under {report_dir}")


def _filters(raw, level: str, evidence: Evidence, aliases: dict[str, str],
             inventory: ReportInventory) -> list[Filter]:
    decoded = read_json_string(raw)
    if decoded is None:
        if raw:
            inventory.warn("filter_config_unreadable",
                           f"a {level}-level filter block could not be decoded",
                           evidence.source_path)
        return []
    if not isinstance(decoded, list):
        return []

    out: list[Filter] = []
    for position, entry in enumerate(decoded):
        if not isinstance(entry, dict):
            continue
        filter_evidence = Evidence(page_id=evidence.page_id, visual_id=evidence.visual_id,
                                   source_path=evidence.source_path, role=ROLE_FILTER)
        out.append(Filter(
            name=str(entry.get("name") or f"{level}_filter_{position}"),
            level=level,
            filter_type=str(entry.get("type", "")),
            hidden=bool(entry.get("isHiddenInViewMode", False)),
            references=extract(entry.get("expression"), filter_evidence, aliases),
        ))
    return out


def _title_of(single: dict) -> str:
    """The literal a visual's title object holds, when the author set one."""
    for entry in ((single.get("objects") or {}).get("title") or []):
        properties = (entry or {}).get("properties") or {}
        literal = (((properties.get("text") or {}).get("expr") or {})
                   .get("Literal") or {}).get("Value")
        if literal:
            return str(literal).strip("'")
    return ""


def _legacy_projections(single: dict, prototype: dict, evidence: Evidence,
                        aliases: dict[str, str], inventory: ReportInventory,
                        source_path: str) -> list:
    """Join ``singleVisual.projections.<Well>[].queryRef`` to ``prototypeQuery.Select[].Name``.

    Legacy splits what enhanced PBIR keeps together: `projections` says which well a field
    sits in and names it by `queryRef`, while the expression itself lives in the
    `prototypeQuery.Select` list keyed by `Name`. Neither half is usable alone - the
    projection has no expression, and the Select entry has no well.

    Verified against this repository's artifacts: both formats agree on well names, on
    ordering, and on queryRef, which is what makes a cross-format equality test meaningful
    rather than a restatement of one parser.

    A queryRef with no matching Select entry raises a warning and is skipped rather than
    guessed at. Guessing would attach a well to the wrong field, and a well is about to be
    used to count what a page costs.
    """
    projections = single.get("projections")
    if not isinstance(projections, dict):
        return []

    by_name = {str(entry.get("Name")): entry
               for entry in (prototype.get("Select") or [])
               if isinstance(entry, dict) and entry.get("Name")}

    found: list = []
    unmatched: list[str] = []
    for well, entries in projections.items():
        if not isinstance(entries, list):
            continue
        for ordinal, projection in enumerate(entries):
            if not isinstance(projection, dict):
                continue
            query_ref = str(projection.get("queryRef") or "")
            select = by_name.get(query_ref)
            if select is None:
                if query_ref:
                    unmatched.append(f"{well}[{ordinal}]={query_ref}")
                continue
            found.extend(extract_projection(select, evidence, str(well), ordinal,
                                            query_ref=query_ref, aliases=aliases))

    if unmatched:
        inventory.warn(
            "projection_queryref_unmatched",
            f"{len(unmatched)} projection(s) name a queryRef with no entry in "
            f"prototypeQuery.Select: {', '.join(unmatched[:5])}. They are skipped rather "
            "than matched by position - attaching a well to the wrong field would be worse "
            "than leaving it unattached, because the well is used to count page cost.",
            source_path)
    return found


def _visual(container: dict, page: Page, source_path: str,
            inventory: ReportInventory) -> Visual:
    config = read_json_string(container.get("config"))
    if config is None:
        inventory.warn("visual_config_unreadable",
                       "a visualContainer config could not be decoded; its references are "
                       "not in this inventory", source_path)
        config = {}

    single = config.get("singleVisual") or {}
    prototype = single.get("prototypeQuery") or {}
    aliases = alias_map(prototype)

    visual = Visual(
        id=str(config.get("name") or f"visual_{len(page.visuals)}"),
        visual_type=str(single.get("visualType", "")),
        title=_title_of(single),
        page_id=page.id,
        x=float(container.get("x") or 0),
        y=float(container.get("y") or 0),
        z=float(container.get("z") or 0),
        width=float(container.get("width") or 0),
        height=float(container.get("height") or 0),
        source_path=source_path,
    )

    def evidence(role: str) -> Evidence:
        return Evidence(page_id=page.id, visual_id=visual.id, source_path=source_path,
                        role=role)

    # Each subtree is scanned separately so the reference records where it came from. Scanning
    # the whole config in one pass would find the same objects but lose that distinction.
    # Wells first: a projection carries which well the field sits in, which the Select list
    # cannot say. Only when that join produces nothing does the Select list get walked blind,
    # which is still correct for the references but leaves the well empty.
    references = _legacy_projections(single, prototype, evidence(ROLE_VISUAL_FIELD),
                                     aliases, inventory, source_path)
    if not references:
        references = extract(prototype.get("Select"), evidence(ROLE_VISUAL_FIELD), aliases)
    if not references:
        # Some visuals carry only projections, with no Select list.
        references = extract(single.get("projections"), evidence(ROLE_VISUAL_FIELD), aliases)

    references += extract(prototype.get("OrderBy"), evidence(ROLE_SORT), aliases)
    references += extract(single.get("sortDefinition"), evidence(ROLE_SORT), aliases)
    references += extract(single.get("objects"), evidence(ROLE_CONDITIONAL_FORMAT), aliases)
    references += extract((single.get("vcObjects") or {}).get("tooltip"),
                          evidence(ROLE_TOOLTIP), aliases)
    references += extract(single.get("drillFilterOtherVisuals") and None,
                          evidence(ROLE_DRILL), aliases)

    # One object referenced twice in one visual is one dependency, but keep the first
    # evidence so the reader is pointed at the most direct use.
    deduped: dict[tuple, object] = {}
    for reference in references:
        deduped.setdefault(reference.dedupe_key, reference)
    visual.references = list(deduped.values())  # type: ignore[arg-type]

    visual.filters = _filters(container.get("filters"), FILTER_LEVEL_VISUAL,
                              evidence(ROLE_FILTER), aliases, inventory)
    return visual


def _bookmarks(config: dict, source_path: str) -> list[Bookmark]:
    out: list[Bookmark] = []
    for entry in (config.get("bookmarks") or []):
        if isinstance(entry, dict):
            out.append(Bookmark(name=str(entry.get("name", "")),
                                display_name=str(entry.get("displayName", "")),
                                source_path=source_path))
    return out


def parse(report_dir: Path | str, extraction_method: str = "") -> ReportInventory:
    report_dir = Path(report_dir)
    report_file = _report_file(report_dir)
    relative = report_file.relative_to(report_dir).as_posix()

    inventory = ReportInventory(
        pbir_format=FORMAT_LEGACY,
        extraction_method=extraction_method,
        root=str(report_dir),
        name=report_dir.name.replace(".Report", ""),
        static_resources=static_resources(report_dir),
    )

    pbir_file = report_dir / "definition.pbir"
    if pbir_file.exists():
        kind, value, model_id, model_name = binding_of(read_json(pbir_file))
        inventory.binding_kind = kind
        inventory.binding_value = value
        inventory.semantic_model_id = model_id
        inventory.semantic_model_name = model_name
    else:
        inventory.warn("binding_missing",
                       "no definition.pbir, so the report's semantic model is unknown")

    data = read_json(report_file)
    if not isinstance(data, dict):
        raise PbirParseError(f"{report_file} does not hold a JSON object")

    report_config = read_json_string(data.get("config")) or {}
    inventory.bookmarks = _bookmarks(report_config, relative)
    inventory.report_filters = _filters(
        data.get("filters"), FILTER_LEVEL_REPORT,
        Evidence(source_path=relative, role=ROLE_FILTER), {}, inventory)

    sections = data.get("sections")
    if not isinstance(sections, list):
        inventory.warn("no_sections", "report.json holds no sections array", relative)
        sections = []

    active_index = report_config.get("activeSectionIndex")

    # The `sections` array is not in tab order - each section carries its own `ordinal`, and
    # the first page omits it because it is zero. Reading the array order instead gives a
    # page sequence that disagrees with both the portal and the enhanced export of the same
    # report, which is exactly the kind of format-specific leak Phase C exists to prevent.
    sections = sorted(
        (s for s in sections if isinstance(s, dict)),
        key=lambda s: (int(s.get("ordinal") or 0), str(s.get("name", ""))),
    )

    for ordinal, section in enumerate(sections, start=1):
        section_config = read_json_string(section.get("config")) or {}
        page = Page(
            id=str(section.get("name") or f"section_{ordinal}"),
            name=str(section.get("name", "")),
            display_name=str(section.get("displayName", "")),
            ordinal=ordinal,
            hidden=section_config.get("visibility") == HIDDEN_IN_VIEW_MODE,
            width=float(section.get("width") or 0),
            height=float(section.get("height") or 0),
            source_path=relative,
        )
        page.filters = _filters(section.get("filters"), FILTER_LEVEL_PAGE,
                                Evidence(page_id=page.id, source_path=relative,
                                         role=ROLE_FILTER), {}, inventory)
        for container in (section.get("visualContainers") or []):
            if isinstance(container, dict):
                page.visuals.append(_visual(container, page, relative, inventory))
        inventory.pages.append(page)

        if isinstance(active_index, int) and active_index == ordinal - 1:
            inventory.active_page = page.id

    return inventory
