"""Documentation-governance gates.

Three promises the documents made only in prose, now executable:

1. Every breaking and additive change listed in PIBRAS-RFC-001 has a matching
   section in the v0.1.0 -> v0.2 migration guide (`B1`..`B5`, `A1`..`A5`).
2. Every tracked file falls under a path rule of `licenses/APPLICABILITY.md`
   other than the catch-all, so no file is licensed by default.
3. The mandatory community files exist and are not empty.

These tests read documents only. They never write, and they need `git` only for
the licence-coverage check (skipped when the tree is not a git checkout).
"""

from __future__ import annotations

import re
import subprocess
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
RFC_PATH = ROOT / "docs" / "rfcs" / "accepted-001-v0.2-reconciliation.md"
GUIDE_PATH = ROOT / "docs" / "migrations" / "v0.1.0-to-v0.2.md"
APPLICABILITY_PATH = ROOT / "licenses" / "APPLICABILITY.md"

BREAKING_IDS = ("B1", "B2", "B3", "B4", "B5")
ADDITIVE_IDS = ("A1", "A2", "A3", "A4", "A5")
EXPECTED_RULE_COUNT = 16
MIN_SECTION_LINES = 5
MIN_ROW_SIMILARITY = 0.75

REQUIRED_COMMUNITY_FILES = (
    "LICENSE",
    "NOTICE",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "CODE_OF_CONDUCT.md",
    "MAINTAINERS.md",
    "CHANGELOG.md",
)

# New governance files and the licence rule that must cover each of them.
# Checked by path, so it holds before the files are tracked by git.
EXPECTED_RULE_BY_PATH = {
    "NOTICE": 3,
    "CODE_OF_CONDUCT.md": 15,
    ".github/CODEOWNERS": 10,
    ".github/PULL_REQUEST_TEMPLATE.md": 10,
}


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


# --------------------------------------------------------------------------
# 1. RFC-001 -> migration guide
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class RfcItem:
    kind: str  # "breaking" | "additive"
    text: str


@dataclass(frozen=True)
class GuideRow:
    item: str
    classification: str
    labels: tuple[str, ...]


def normalize(text: str) -> str:
    """Drop Markdown backticks and collapse whitespace for comparison."""
    return re.sub(r"\s+", " ", text.replace("`", "")).strip().casefold()


def table_rows_after(lines: list[str], heading_prefix: str) -> list[list[str]]:
    """Return the cells of each data row of the first table after a heading."""
    start = next((i for i, line in enumerate(lines) if line.startswith(heading_prefix)), None)
    if start is None:
        return []
    rows: list[list[str]] = []
    in_table = False
    for line in lines[start + 1 :]:
        if line.startswith("|"):
            in_table = True
            cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
            rows.append(cells)
        elif in_table:
            break
    # Drop the header row and the `|---|---|` separator row.
    return [row for row in rows[2:] if row and not set("".join(row)) <= set("-: ")]


def rfc_items() -> list[RfcItem]:
    lines = read_text(RFC_PATH).splitlines()
    items = [RfcItem("breaking", row[0]) for row in table_rows_after(lines, "### Breaking")]
    items += [RfcItem("additive", row[0]) for row in table_rows_after(lines, "### Aditivas")]
    return items


def guide_traceability_rows() -> list[GuideRow]:
    """Rows of section 0 of the guide: `| RFC item | classification | [Bn](#anchor) |`."""
    text = read_text(GUIDE_PATH)
    start = text.index("## 0. Rastreabilidade")
    end = text.index("\n## 1.", start)
    rows: list[GuideRow] = []
    for line in text[start:end].splitlines():
        if not line.startswith("|") or "](#" not in line:
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        labels = tuple(re.findall(r"\[([AB]\d(?:\.[a-z])?)\]\(#", cells[-1]))
        rows.append(GuideRow(item=cells[0], classification=cells[1], labels=labels))
    return rows


def guide_headings() -> dict[str, str]:
    """Map section label (`B1`, `B5.a`, `A3`) to the body of that section."""
    text = read_text(GUIDE_PATH)
    pattern = re.compile(r"^#{3,4}\s+([AB]\d(?:\.[a-z])?)\b.*$", re.MULTILINE)
    matches = list(pattern.finditer(text))
    sections: dict[str, str] = {}
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
        sections[match.group(1)] = text[match.end() : end]
    return sections


def leading_clause(text: str) -> str:
    """Text up to the first comma that is not inside a Markdown code span."""
    in_code = False
    for index, char in enumerate(text):
        if char == "`":
            in_code = not in_code
        elif char == "," and not in_code:
            return text[:index]
    return text


def similarity(left: str, right: str) -> float:
    """Best of the whole-text and leading-clause similarity (RFC rows add trailing detail)."""
    whole = SequenceMatcher(None, normalize(left), normalize(right)).ratio()
    clause = SequenceMatcher(None, normalize(leading_clause(left)), normalize(leading_clause(right))).ratio()
    return max(whole, clause)


def section_text(sections: dict[str, str], label: str) -> str:
    """Body of a section plus its sub-sections (`B5` includes `B5.a`, `B5.b`, `B5.c`)."""
    parts = [body for name, body in sections.items() if name == label or name.startswith(f"{label}.")]
    return "\n".join(parts)


def test_rfc_tables_are_parsed_and_not_empty() -> None:
    items = rfc_items()
    assert [item.kind for item in items].count("breaking") == 5, "RFC-001 lists 5 breaking changes"
    assert [item.kind for item in items].count("additive") == 6, "RFC-001 lists 6 additive changes"


@pytest.mark.parametrize("label", BREAKING_IDS + ADDITIVE_IDS)
def test_every_breaking_and_additive_change_has_a_guide_section(label: str) -> None:
    sections = guide_headings()
    assert label in sections, f"{GUIDE_PATH.name} has no heading for {label}"
    body_lines = [line for line in section_text(sections, label).splitlines() if line.strip()]
    assert len(body_lines) >= MIN_SECTION_LINES, f"section {label} is a stub ({len(body_lines)} lines)"


def test_each_rfc_item_maps_to_one_guide_row_with_a_real_section() -> None:
    items = rfc_items()
    rows = guide_traceability_rows()
    assert len(rows) >= len(items), "guide section 0 has fewer rows than RFC-001 has items"
    headings = guide_headings()

    used: set[int] = set()
    unmatched: list[str] = []
    for item in items:
        scored = sorted(
            ((similarity(item.text, row.item), index) for index, row in enumerate(rows) if index not in used),
            reverse=True,
        )
        best_score, best_index = scored[0] if scored else (0.0, -1)
        if best_score < MIN_ROW_SIMILARITY:
            unmatched.append(f"{item.kind}: {item.text!r} (best similarity {best_score:.2f})")
            continue
        used.add(best_index)
        row = rows[best_index]
        expected_class = "breaking" if item.kind == "breaking" else "aditiva"
        assert expected_class in normalize(row.classification), (
            f"{item.text!r} is {item.kind} in the RFC but {row.classification!r} in the guide"
        )
        assert row.labels, f"guide row {row.item!r} links to no section"
        for label in row.labels:
            assert label in headings, f"guide row {row.item!r} links to missing section {label}"

    assert not unmatched, "RFC-001 items without a guide row:\n" + "\n".join(unmatched)


# --------------------------------------------------------------------------
# 2. Licence coverage of every tracked file
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class LicenceRule:
    number: int
    patterns: tuple[re.Pattern[str], ...]
    is_catch_all: bool

    def matches(self, path: str) -> bool:
        return any(pattern.fullmatch(path) for pattern in self.patterns)


def glob_to_regex(glob: str) -> re.Pattern[str]:
    """Translate the map's path globs. `**` crosses directories, `*` does not."""
    out: list[str] = []
    index = 0
    while index < len(glob):
        if glob.startswith("**/", index):
            out.append("(?:.*/)?")
            index += 3
        elif glob.startswith("**", index):
            out.append(".*")
            index += 2
        elif glob[index] == "*":
            out.append("[^/]*")
            index += 1
        elif glob[index] == "?":
            out.append("[^/]")
            index += 1
        else:
            out.append(re.escape(glob[index]))
            index += 1
    return re.compile("".join(out))


def licence_rules() -> list[LicenceRule]:
    text = read_text(APPLICABILITY_PATH)
    section = text[text.index("## Path rules") : text.index("## Changes in the 2026-12-01 revision")]
    rules: list[LicenceRule] = []
    for line in section.splitlines():
        match = re.match(r"^\|\s*(\d+)\s*\|\s*(.*?)\s*\|\s*[^|]*\|\s*[^|]*\|$", line)
        if not match:
            continue
        cell = re.sub(r"\([^)]*\)", "", match.group(2))  # drop prose in parentheses
        globs = re.findall(r"`([^`]+)`", cell)
        rules.append(
            LicenceRule(
                number=int(match.group(1)),
                patterns=tuple(glob_to_regex(glob) for glob in globs),
                is_catch_all=not globs,
            )
        )
    return rules


def first_rule(rules: list[LicenceRule], path: str) -> int:
    return next(rule.number for rule in rules if rule.is_catch_all or rule.matches(path))


def tracked_files() -> list[str]:
    try:
        result = subprocess.run(
            ["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, check=True
        )
    except (OSError, subprocess.CalledProcessError):
        pytest.skip("not a git checkout; cannot list tracked files")
    return [name for name in result.stdout.decode("utf-8").split("\0") if name]


def test_licence_map_has_sixteen_ordered_rules_ending_in_a_catch_all() -> None:
    rules = licence_rules()
    assert [rule.number for rule in rules] == list(range(1, EXPECTED_RULE_COUNT + 1))
    assert rules[-1].is_catch_all, "rule 16 must be the catch-all"
    assert not any(rule.is_catch_all for rule in rules[:-1]), "only the last rule may be a catch-all"


def test_every_tracked_file_matches_a_rule_other_than_the_catch_all() -> None:
    rules = licence_rules()
    uncovered = [
        path
        for path in tracked_files()
        if (Path(ROOT / path).exists() or Path(ROOT / path).is_symlink())
        and first_rule(rules, path) == EXPECTED_RULE_COUNT
    ]
    assert not uncovered, (
        "files reaching the catch-all (rule 16); update licenses/APPLICABILITY.md:\n"
        + "\n".join(sorted(uncovered))
    )


@pytest.mark.parametrize(("path", "rule_number"), sorted(EXPECTED_RULE_BY_PATH.items()))
def test_governance_files_are_covered_by_the_documented_rule(path: str, rule_number: int) -> None:
    assert first_rule(licence_rules(), path) == rule_number


# --------------------------------------------------------------------------
# 3. Mandatory community files
# --------------------------------------------------------------------------


@pytest.mark.parametrize("name", REQUIRED_COMMUNITY_FILES)
def test_required_community_file_exists_and_is_not_empty(name: str) -> None:
    path = ROOT / name
    assert path.is_file(), f"{name} is missing"
    assert read_text(path).strip(), f"{name} is empty"
