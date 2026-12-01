"""Red-proof for scripts/check_deep_contract_parity.py.

Each case copies the real contracts (JSON Schema, Zod, DDL, OpenAPI) into a
temporary root, applies ONE isolated mutation and requires the checker to fail
with exactly the expected DEEP-* rule IDs. The unmutated copy must be green, so
a red result is caused by the mutation and nothing else.
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
CHECKER = REPO_ROOT / "scripts" / "check_deep_contract_parity.py"
CONTRACT_FILES = ("schema/mbras.schema.json", "types/mbras.ts", "db/schema.sql", "openapi.yaml")
DDL = REPO_ROOT / "db" / "schema.sql"
MIGRATION = REPO_ROOT / "db" / "migrations" / "v0.1.0-to-v0.2" / "001_reconcile.sql"
# Objects the migration copies verbatim from the reference DDL.
COPIED_FUNCTIONS = ("enforce_ownership_total", "record_property_history", "reject_append_only_change")


@dataclass(frozen=True, slots=True)
class Mutation:
    case_id: str
    path: str
    old: str
    new: str
    expected: tuple[str, ...]


MUTATIONS = (
    Mutation(
        "sql-enum-missing-value",
        "db/schema.sql",
        "AS ENUM ('insert','update','delete','read');",
        "AS ENUM ('insert','update','delete');",
        ("DEEP-ENUM-004",),
    ),
    Mutation(
        "zod-enum-missing-value",
        "types/mbras.ts",
        'z.enum(["insert", "update", "delete", "read"])',
        'z.enum(["insert", "update", "delete"])',
        ("DEEP-ENUM-002",),
    ),
    Mutation(
        "sql-column-missing",
        "db/schema.sql",
        "  subject_ref_hash TEXT CHECK (subject_ref_hash <> ''),\n  request_type",
        "  request_type",
        ("DEEP-SQL-001",),
    ),
    Mutation(
        "sql-not-null-broken",
        "db/schema.sql",
        "retention_period_days INTEGER NOT NULL CHECK (retention_period_days >= 0),\n  action_on_expiry",
        "retention_period_days INTEGER CHECK (retention_period_days >= 0),\n  action_on_expiry",
        ("DEEP-SQL-003",),
    ),
    Mutation(
        "zod-strict-removed",
        "types/mbras.ts",
        "}).strict();\n\nexport const ImportSource",
        "});\n\nexport const ImportSource",
        ("DEEP-TS-008",),
    ),
    Mutation(
        "money-without-minimum",
        "schema/mbras.schema.json",
        '"amount": { "type": "integer", "minimum": 0, "maximum": 9007199254740991,',
        '"amount": { "type": "integer", "maximum": 9007199254740991,',
        ("DEEP-MNY-001",),
    ),
    Mutation(
        "version-divergent",
        "openapi.yaml",
        "\n  version: 0.2.0\n",
        "\n  version: 0.2.1\n",
        ("DEEP-VER-001",),
    ),
    Mutation(
        "zod-required-made-optional",
        "types/mbras.ts",
        "  due_at: datetime,\n  fulfilled_at: datetime.nullish(),\n  legal_basis",
        "  due_at: datetime.optional(),\n  fulfilled_at: datetime.nullish(),\n  legal_basis",
        ("DEEP-TS-003",),
    ),
    Mutation(
        "sql-rename-broken",
        "db/schema.sql",
        "  input_categories TEXT[] NOT NULL DEFAULT '{}',",
        "  input_category_list TEXT[] NOT NULL DEFAULT '{}',",
        ("DEEP-SQL-001", "DEEP-SQL-002"),
    ),
    Mutation(
        "storage-only-not-null-without-default",
        "db/schema.sql",
        "  reason_codes    TEXT[] NOT NULL DEFAULT '{}',",
        "  reason_codes    TEXT[] NOT NULL,",
        ("DEEP-SQL-007",),
    ),
    Mutation(
        "public-view-leaks-column",
        "db/schema.sql",
        "  l.updated_at AS updated_at\nFROM property p",
        "  l.updated_at AS updated_at,\n  u.matricula\nFROM property p",
        ("DEEP-SQL-006",),
    ),
)


def copy_contracts(root: Path) -> Path:
    for relative in CONTRACT_FILES:
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(REPO_ROOT / relative, target)
    return root


def apply_mutation(root: Path, mutation: Mutation) -> None:
    target = root / mutation.path
    text = target.read_text(encoding="utf-8")
    occurrences = text.count(mutation.old)
    assert occurrences == 1, f"{mutation.case_id}: anchor found {occurrences} times in {mutation.path}"
    target.write_text(text.replace(mutation.old, mutation.new), encoding="utf-8")


def run_checker(root: Path) -> tuple[int, dict]:
    # sys.executable is the uv.lock-pinned interpreter running pytest. A bare
    # `uv run <script>` honours the PEP 723 header and resolves an ephemeral
    # environment outside the lock file.
    proc = subprocess.run(
        [sys.executable, str(CHECKER), "--root", str(root), "--format", "json"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
        check=False,
    )
    assert proc.stdout, f"checker produced no output: {proc.stderr}"
    return proc.returncode, json.loads(proc.stdout)


def test_unmutated_copy_is_green(tmp_path: Path) -> None:
    code, report = run_checker(copy_contracts(tmp_path))
    assert code == 0, report
    assert report["status"] == "green"
    assert report["findings"] == []


def test_mutation_ids_are_unique() -> None:
    ids = [mutation.case_id for mutation in MUTATIONS]
    assert len(ids) == len(set(ids))
    assert len(MUTATIONS) >= 6


def normalized(sql: str) -> str:
    return " ".join(sql.split())


def function_source(sql: str, name: str) -> str:
    pattern = rf"CREATE OR REPLACE FUNCTION {name}\(\) RETURNS trigger AS \$\$(.*?)\$\$ LANGUAGE plpgsql;"
    match = re.search(pattern, sql, re.DOTALL)
    assert match is not None, f"function {name} not found"
    return normalized(match.group(1))


def view_source(sql: str, name: str) -> str:
    match = re.search(rf"VIEW {name} AS\s*(SELECT.*?);\n", sql, re.DOTALL)
    assert match is not None, f"view {name} not found"
    return normalized(match.group(1))


@pytest.mark.parametrize("name", COPIED_FUNCTIONS)
def test_migration_function_matches_reference_ddl(name: str) -> None:
    ddl, migration = DDL.read_text(encoding="utf-8"), MIGRATION.read_text(encoding="utf-8")
    assert function_source(migration, name) == function_source(ddl, name)


def test_migration_public_view_matches_reference_ddl() -> None:
    ddl, migration = DDL.read_text(encoding="utf-8"), MIGRATION.read_text(encoding="utf-8")
    assert view_source(migration, "property_public") == view_source(ddl, "property_public")
    for sql in (ddl, migration):
        assert "ALTER VIEW property_public SET (security_barrier = true);" in sql
        assert "GRANT SELECT ON mbras.property_public TO pibras_public_reader;" in sql


@pytest.mark.parametrize("mutation", MUTATIONS, ids=lambda m: m.case_id)
def test_mutation_turns_checker_red_with_exact_ids(tmp_path: Path, mutation: Mutation) -> None:
    root = copy_contracts(tmp_path)
    apply_mutation(root, mutation)
    code, report = run_checker(root)
    assert code == 1, f"{mutation.case_id} must make the checker red: {report}"
    assert report["status"] == "red"
    got = sorted(finding["rule"] for finding in report["findings"])
    assert got == sorted(mutation.expected), report["findings"]
