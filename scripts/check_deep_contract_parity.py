#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.13.9"
# dependencies = [
#     "PyYAML==6.0.3",
# ]
# ///
"""Deep contract parity: JSON Schema x Zod x Postgres DDL (x OpenAPI version).

`check_contract_parity.py` pins six narrow historical rules. This checker
compares the three hand-maintained contracts structurally, so a green run means
the layers actually agree:

  DEEP-VER  one standard version in schema, Zod header, DDL header and OpenAPI;
  DEEP-ENUM every shared enum has the same value set in schema, Zod and SQL,
            and no enum exists in only one layer without an explicit waiver;
  DEEP-MNY  Money is integer centavos >= 0 within the safe-integer range in all
            three layers; every SQL *_amount column uses the money_amount domain;
  DEEP-ENT  every core and v0.2 governance entity exists in all three layers,
            and every schema object is mapped to storage or explicitly embedded;
  DEEP-TS   Zod object fields, requiredness, nullability, strictness and enum
            references match the JSON Schema for every entity, and every
            schema object is found in the Zod module (no silent skip);
  DEEP-SQL  LGPD governance entities plus AutomatedDecisionRecord,
            DataSubjectRequest and RetentionPolicy are persistible column by
            column: every contract field has a column, every column is in the
            contract (or is a declared storage-only column that is nullable or
            has a DEFAULT), required <-> NOT NULL, and SQL types are
            compatible; public views match their schema;
  DEEP-PII  minimum x-pii coverage, and public projections expose no PII.

The red side of every rule family is pinned by tests/contracts/test_deep_parity.py,
which mutates a copy of the contracts and asserts the exact DEEP-* IDs.

Usage:
    uv run scripts/check_deep_contract_parity.py [--root DIR] [--format text|json]

Exit code 1 when any finding is emitted, 0 otherwise.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

import yaml

SCHEMA_PATH = "schema/mbras.schema.json"
TYPES_PATH = "types/mbras.ts"
SQL_PATH = "db/schema.sql"
OPENAPI_PATH = "openapi.yaml"
MAX_SAFE_INTEGER = 2**53 - 1

# Schema enum -> SQL type when the snake_case name differs.
SQL_ENUM_ALIASES = {
    "DataSubjectRequestType": "dsar_request_type",
    "DataSubjectRequestStatus": "dsar_status",
}
# SQL enums with no canonical-contract counterpart, and why.
SQL_ONLY_ENUMS = {
    "lead_stage": "commercial event table lead_interest is DDL-only",
    "visit_status": "commercial event table visit is DDL-only",
    "offer_status": "Offer is still an RFC draft (docs/rfcs/draft-offer-fsm.md)",
}
# SQL enums that mirror an inline schema enum: sql type -> (definition, property).
INLINE_SQL_ENUMS = {"media_scope": ("MediaAsset", "scope")}

# Every schema object must be mapped to a table/view here or embedded below.
ENTITY_STORAGE = {
    "Organization": "organization", "Tenant": "tenant", "User": '"user"',
    "Building": "building", "Unit": "unit", "Property": "property",
    "PropertyIntelligence": "property_intelligence", "Listing": "listing",
    "Owner": "owner", "Party": "party", "Ownership": "ownership",
    "Broker": "broker", "PublicationChannel": "publication_channel",
    "MediaAsset": "media_asset", "Document": "document",
    "ExposureRule": "exposure_rule", "ExposurePolicy": "exposure_policy",
    "DataSubjectRequest": "data_subject_request",
    "RetentionPolicy": "retention_policy", "ImportSource": "import_source",
    "ImportBatch": "import_batch", "ImportMapping": "import_mapping",
    "AuditEvent": "audit_log", "ConformanceTestCase": "conformance_test_case",
    "Neighborhood": "neighborhood", "Geography": "geography",
    "ExternalId": "property_external_id", "PropertyOwnerLink": "property_owners",
    "PropertyBrokerLink": "property_brokers",
    "ProcessingPurpose": "processing_purpose",
    "LegalBasisAssessment": "legal_basis_assessment",
    "PartnerRelationship": "partner_relationship",
    "FieldAllowlist": "field_allowlist_contract",
    "FieldAllowlistItem": "field_allowlist_item",
    "SharingEvent": "sharing_event", "DSARPropagation": "dsar_propagation",
    "AutomatedDecisionRecord": "automated_decision",
    "LegacyImportQualification": "legacy_import_qualification",
    "PropertyPublic": "property_public",
}
EMBEDDED_DEFS = {
    "Money": "<field>_amount money_amount + <field>_currency columns",
    "Provenance": "src_* / trust_tier / ingested_* columns",
    "DataQuality": "data_quality JSONB column",
    "AuditStamp": "created_at / updated_at / version / record_state columns",
    "Address": "addr_* columns",
    "ExposurePolicyRule": "exposure_policy.rules JSONB",
    "UnitPublic": "API projection of unit; no dedicated view",
}


@dataclass(frozen=True, slots=True)
class FieldSpec:
    """How a contract entity is stored across one or more tables."""

    tables: tuple[str, ...]
    renames: dict[str, str] = field(default_factory=dict)
    storage_only: frozenset[str] = frozenset({"version"})
    contract_only: frozenset[str] = frozenset()
    trigger_filled: frozenset[str] = frozenset()
    # Storage-only join keys filled from the entity's own identity or parent
    # (e.g. field_allowlist_version.allowlist_id); exempt from DEEP-SQL-007.
    derived: frozenset[str] = frozenset()


# Persisted LGPD entities must be storable exactly as the API carries them.
# storage_only lists DDL columns with no contract field; they must be nullable
# or carry a DEFAULT (DEEP-SQL-007), otherwise a valid payload cannot be stored.
GOVERNANCE_FIELDS = {
    "AutomatedDecisionRecord": FieldSpec(
        ("automated_decision",),
        renames={"sole_automated": "solely_automated", "decided_at": "occurred_at"},
        # Art. 20 review bookkeeping kept in the DDL; promoting these columns to
        # the contract is a normative change (RFC_PROCESS.md).
        storage_only=frozenset({
            "reason_codes", "materially_affects_subject", "review_available",
            "review_requested_at", "reviewed_by", "final_outcome",
        }),
    ),
    "DataSubjectRequest": FieldSpec(
        ("data_subject_request",),
        storage_only=frozenset({"version", "created_at", "updated_at"}),
    ),
    "RetentionPolicy": FieldSpec(("retention_policy",)),
    "ProcessingPurpose": FieldSpec(("processing_purpose",)),
    "LegalBasisAssessment": FieldSpec(("legal_basis_assessment",)),
    "PartnerRelationship": FieldSpec(("partner_relationship",)),
    "SharingEvent": FieldSpec(("sharing_event",)),
    "DSARPropagation": FieldSpec(("dsar_propagation",)),
    "LegacyImportQualification": FieldSpec(("legacy_import_qualification",)),
    "FieldAllowlistItem": FieldSpec(
        ("field_allowlist_item",),
        storage_only=frozenset({"allowlist_version_id"}),
        derived=frozenset({"allowlist_version_id"}),
    ),
    "FieldAllowlist": FieldSpec(
        ("field_allowlist", "field_allowlist_version"),
        renames={"version": "version_number"},
        storage_only=frozenset({"allowlist_id"}),
        derived=frozenset({"allowlist_id"}),
        contract_only=frozenset({"items"}),
        trigger_filled=frozenset({"tenant_id"}),
    ),
}
PUBLIC_VIEWS = {"PropertyPublic": "property_public", "FieldAllowlist": "field_allowlist_contract"}
VIEW_CONTRACT_ONLY = {"FieldAllowlist": frozenset({"items"})}

PII_FIELDS = ("tax_id", "email", "phone", "whatsapp", "address", "notes")
REQUIRED_PII = {
    "Owner": PII_FIELDS,
    "Party": PII_FIELDS,
    "Property": ("min_accepted_price",),
    "Organization": ("tax_id",),
}
PUBLIC_PROJECTIONS = ("PropertyPublic", "UnitPublic")
FORBIDDEN_PUBLIC_FIELDS = frozenset(
    {"matricula", "min_accepted_price", "owners", "intelligence", "latitude", "longitude",
     "dedupe_key", "normalized_address_key", "unit_number", "tower", "floor", "street", "number"}
) | frozenset(PII_FIELDS)

SQL_BUILTINS = {"UUID", "TEXT", "INTEGER", "SMALLINT", "BIGINT", "BOOLEAN", "NUMERIC",
                "TIMESTAMPTZ", "DATE", "JSONB", "REAL", "DOUBLE PRECISION", "CHAR"}
SQL_CONSTRAINT_WORDS = {"CHECK", "UNIQUE", "PRIMARY", "FOREIGN", "CONSTRAINT", "EXCLUDE"}


@dataclass(frozen=True, slots=True)
class Finding:
    rule: str
    message: str


@dataclass(frozen=True, slots=True)
class Column:
    name: str
    sql_type: str
    not_null: bool
    has_default: bool


@dataclass(frozen=True, slots=True)
class Contracts:
    schema: dict
    ts: str
    sql: str
    openapi: dict

    @property
    def defs(self) -> dict:
        return self.schema.get("$defs", {})


# --------------------------------------------------------------------------- #
# Parsing
# --------------------------------------------------------------------------- #

def split_top_level(text: str) -> list[str]:
    """Split on commas outside parentheses and single-quoted strings."""
    parts: list[str] = []
    depth, quoted, current = 0, False, []
    for char in text:
        if char == "'":
            quoted = not quoted
        elif not quoted and char == "(":
            depth += 1
        elif not quoted and char == ")":
            depth -= 1
        elif not quoted and depth == 0 and char == ",":
            parts.append("".join(current).strip())
            current = []
            continue
        current.append(char)
    if "".join(current).strip():
        parts.append("".join(current).strip())
    return parts


def strip_sql_comments(text: str) -> str:
    return re.sub(r"--[^\n]*", "", text)


def parse_column(item: str) -> Column | None:
    match = re.match(r'("?\w+"?)\s+(.*)', item, re.DOTALL)
    if match is None or match.group(1).upper() in SQL_CONSTRAINT_WORDS:
        return None
    name, rest = match.group(1).strip('"'), match.group(2)
    type_match = re.match(r"(DOUBLE PRECISION|\w+(?:\(\d+\))?)(\[\])?", rest)
    if type_match is None:
        return None
    base = re.sub(r"\(\d+\)$", "", type_match.group(1))
    base = base.upper() if base.upper() in SQL_BUILTINS else base
    head = re.split(r"\bCHECK\b", rest)[0].upper()
    return Column(
        name=name,
        sql_type=base + (type_match.group(2) or ""),
        not_null="NOT NULL" in head or "PRIMARY KEY" in head,
        has_default="DEFAULT" in head or "GENERATED" in head,
    )


def sql_tables(sql: str) -> dict[str, dict[str, Column]]:
    tables: dict[str, dict[str, Column]] = {}
    for match in re.finditer(r'CREATE TABLE ("?\w+"?)\s*\((.*?)\n\);', sql, re.DOTALL):
        columns = [parse_column(item) for item in split_top_level(strip_sql_comments(match.group(2)))]
        tables[match.group(1)] = {col.name: col for col in columns if col is not None}
    return tables


def sql_views(sql: str) -> dict[str, list[str]]:
    views: dict[str, list[str]] = {}
    # Tolerates view options, e.g. CREATE VIEW v WITH (security_barrier = true) AS.
    pattern = r"CREATE (?:MATERIALIZED )?VIEW (\w+)(?:\s+WITH\s*\([^)]*\))?\s+AS\s*SELECT(.*?)\nFROM\s"
    for match in re.finditer(pattern, sql, re.DOTALL):
        names = []
        for expr in split_top_level(strip_sql_comments(match.group(2))):
            alias = re.search(r"\bAS\s+(\w+)\s*$", expr, re.IGNORECASE)
            names.append(alias.group(1) if alias else re.search(r"(\w+)\s*$", expr).group(1))
        views[match.group(1)] = names
    return views


def sql_enums(sql: str) -> dict[str, list[str]]:
    return {
        m.group(1): re.findall(r"'([^']*)'", m.group(2))
        for m in re.finditer(r"CREATE TYPE (\w+)\s+AS ENUM \((.*?)\);", sql, re.DOTALL)
    }


def ts_enums(ts: str) -> dict[str, list[str]]:
    return {
        m.group(1): re.findall(r'"([^"]*)"', m.group(2))
        for m in re.finditer(r"export const (\w+) = z\.enum\(\[(.*?)\]\)", ts, re.DOTALL)
    }


def ts_fields(body: str) -> dict[str, str]:
    pattern = r"^  (\w+):\s*(.+?),?\s*(?://.*)?$"
    return {m.group(1): m.group(2) for m in re.finditer(pattern, body, re.MULTILINE)}


def ts_objects(ts: str) -> dict[str, dict]:
    pattern = r"export const (\w+) = (?:z\.object|(\w+)\.extend)\(\{(.*?)\n\}\)([^;]*);"
    raw = {m.group(1): (m.group(2), m.group(3), m.group(4)) for m in re.finditer(pattern, ts, re.DOTALL)}
    objects: dict[str, dict] = {}
    for name, (base, body, modifiers) in raw.items():
        fields = dict(ts_fields(raw[base][1])) if base in raw else {}
        fields.update(ts_fields(body))
        objects[name] = {"fields": fields, "modifiers": modifiers}
    return objects


def header_version(text: str) -> str | None:
    match = re.search(r"Versão (\d+\.\d+\.\d+)", text)
    return match.group(1) if match else None


# --------------------------------------------------------------------------- #
# Schema helpers
# --------------------------------------------------------------------------- #

def snake(name: str) -> str:
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", "_", name).lower()


def sql_enum_name(schema_enum: str) -> str:
    return SQL_ENUM_ALIASES.get(schema_enum, snake(schema_enum))


def schema_enums(defs: dict) -> dict[str, list[str]]:
    return {name: d["enum"] for name, d in defs.items() if isinstance(d, dict) and "enum" in d}


def schema_objects(defs: dict) -> dict[str, dict]:
    return {name: d for name, d in defs.items() if isinstance(d, dict) and d.get("type") == "object"}


def ref_name(prop: dict) -> str | None:
    """Definition name referenced directly or through anyOf/oneOf [ref, null]."""
    candidates = [prop] + list(prop.get("anyOf", [])) + list(prop.get("oneOf", []))
    for candidate in candidates:
        ref = candidate.get("$ref") if isinstance(candidate, dict) else None
        if isinstance(ref, str) and ref.startswith("#/$defs/"):
            return ref.removeprefix("#/$defs/")
    return None


def schema_nullable(prop: dict) -> bool:
    kind = prop.get("type")
    if isinstance(kind, list) and "null" in kind:
        return True
    alternatives = list(prop.get("anyOf", [])) + list(prop.get("oneOf", []))
    if any(isinstance(alt, dict) and alt.get("type") == "null" for alt in alternatives):
        return True
    return not ({"type", "$ref", "anyOf", "oneOf", "enum", "const"} & prop.keys())


def schema_kind(prop: dict) -> str | None:
    kind = prop.get("type")
    if isinstance(kind, list):
        kinds = [k for k in kind if k != "null"]
        return kinds[0] if len(kinds) == 1 else None
    return kind


# --------------------------------------------------------------------------- #
# Checks
# --------------------------------------------------------------------------- #

def check_versions(c: Contracts) -> list[Finding]:
    versions = {
        SCHEMA_PATH: c.schema.get("version"),
        TYPES_PATH: header_version(c.ts),
        SQL_PATH: header_version(c.sql),
        OPENAPI_PATH: str(c.openapi.get("info", {}).get("version")),
    }
    if len(set(versions.values())) == 1:
        return []
    return [Finding("DEEP-VER-001", f"standard version differs across artifacts: {versions}")]


def compare_values(rule: str, label: str, left: tuple[str, list[str]], right: tuple[str, list[str]]) -> list[Finding]:
    missing = sorted(set(left[1]) - set(right[1]))
    extra = sorted(set(right[1]) - set(left[1]))
    if not missing and not extra:
        return []
    return [Finding(rule, f"{label}: {right[0]} missing {missing} and has extra {extra} vs {left[0]}")]


def check_enums(c: Contracts) -> list[Finding]:
    findings: list[Finding] = []
    schema_e, ts_e, sql_e = schema_enums(c.defs), ts_enums(c.ts), sql_enums(c.sql)
    mapped_sql: set[str] = set(INLINE_SQL_ENUMS)
    for name, values in sorted(schema_e.items()):
        if name not in ts_e:
            findings.append(Finding("DEEP-ENUM-001", f"enum {name} missing in {TYPES_PATH}"))
        else:
            findings += compare_values("DEEP-ENUM-002", name, (SCHEMA_PATH, values), (TYPES_PATH, ts_e[name]))
        sql_name = sql_enum_name(name)
        mapped_sql.add(sql_name)
        if sql_name not in sql_e:
            findings.append(Finding("DEEP-ENUM-003", f"enum {name} has no SQL type {sql_name} in {SQL_PATH}"))
        else:
            findings += compare_values("DEEP-ENUM-004", f"{name}/{sql_name}", (SCHEMA_PATH, values), (SQL_PATH, sql_e[sql_name]))
    for name in sorted(set(ts_e) - set(schema_e)):
        findings.append(Finding("DEEP-ENUM-005", f"Zod enum {name} has no JSON Schema counterpart"))
    for sql_name in sorted(set(sql_e) - mapped_sql - set(SQL_ONLY_ENUMS)):
        findings.append(Finding("DEEP-ENUM-006", f"SQL enum {sql_name} has no JSON Schema counterpart or waiver"))
    for sql_name, (entity, prop) in sorted(INLINE_SQL_ENUMS.items()):
        inline = c.defs.get(entity, {}).get("properties", {}).get(prop, {}).get("enum", [])
        findings += compare_values("DEEP-ENUM-004", f"{entity}.{prop}/{sql_name}", (SCHEMA_PATH, inline), (SQL_PATH, sql_e.get(sql_name, [])))
    return findings


def check_money_layers(c: Contracts) -> list[Finding]:
    findings: list[Finding] = []
    amount = c.defs.get("Money", {}).get("properties", {}).get("amount", {})
    if amount.get("type") != "integer" or amount.get("minimum") != 0 or amount.get("maximum") != MAX_SAFE_INTEGER:
        findings.append(Finding("DEEP-MNY-001", f"{SCHEMA_PATH} Money.amount must be integer with minimum 0 and maximum {MAX_SAFE_INTEGER}"))
    ts_amount = ts_objects(c.ts).get("Money", {}).get("fields", {}).get("amount", "")
    if not all(token in ts_amount for token in (".int()", ".min(0)", ".max(Number.MAX_SAFE_INTEGER)")):
        findings.append(Finding("DEEP-MNY-002", f"{TYPES_PATH} Money.amount must be .int().min(0).max(Number.MAX_SAFE_INTEGER), got {ts_amount!r}"))
    domain = re.search(r"CREATE DOMAIN money_amount AS BIGINT\s+CHECK \((.*?)\);", c.sql, re.DOTALL)
    if domain is None or "VALUE >= 0" not in domain.group(1) or str(MAX_SAFE_INTEGER) not in domain.group(1):
        findings.append(Finding("DEEP-MNY-003", f"{SQL_PATH} must define DOMAIN money_amount AS BIGINT CHECK (VALUE >= 0 AND VALUE <= {MAX_SAFE_INTEGER})"))
    for table, columns in sorted(sql_tables(c.sql).items()):
        for col in columns.values():
            if (col.name == "amount" or col.name.endswith("_amount")) and col.sql_type != "money_amount":
                findings.append(Finding("DEEP-MNY-004", f"{table}.{col.name} is {col.sql_type}; monetary columns must use money_amount"))
    return findings


def check_money_fields(c: Contracts) -> list[Finding]:
    findings: list[Finding] = []
    price_like = re.compile(r"(^|_)(price|fee)($|_)")
    for entity, definition in sorted(schema_objects(c.defs).items()):
        props = definition.get("properties", {})
        for name, prop in props.items():
            if name.endswith("_amount"):
                ok = schema_kind(prop) == "integer" and prop.get("minimum") == 0 and prop.get("maximum") == MAX_SAFE_INTEGER
                if not ok or name.removesuffix("_amount") + "_currency" not in props:
                    findings.append(Finding("DEEP-MNY-005", f"{entity}.{name} must be integer 0..{MAX_SAFE_INTEGER} paired with a _currency field"))
            elif price_like.search(name) and not name.endswith(("_at", "_display", "_currency")) and ref_name(prop) != "Money":
                findings.append(Finding("DEEP-MNY-006", f"{entity}.{name} looks monetary but does not $ref Money"))
    return findings


def check_entities(c: Contracts) -> list[Finding]:
    findings: list[Finding] = []
    objects = ts_objects(c.ts)
    tables, views = sql_tables(c.sql), sql_views(c.sql)
    for entity, storage in sorted(ENTITY_STORAGE.items()):
        if entity not in schema_objects(c.defs):
            findings.append(Finding("DEEP-ENT-001", f"entity {entity} missing in {SCHEMA_PATH}"))
        if entity not in objects:
            findings.append(Finding("DEEP-ENT-002", f"entity {entity} missing in {TYPES_PATH}"))
        if storage not in tables and storage not in views:
            findings.append(Finding("DEEP-ENT-003", f"entity {entity} has no table/view {storage} in {SQL_PATH}"))
    for entity in sorted(set(schema_objects(c.defs)) - set(ENTITY_STORAGE) - set(EMBEDDED_DEFS)):
        findings.append(Finding("DEEP-ENT-004", f"schema object {entity} is neither mapped to storage nor declared embedded"))
    return findings


def ts_is_optional(expr: str) -> bool:
    return any(token in expr for token in (".optional()", ".nullish()", ".default("))


def ts_is_nullable(expr: str) -> bool:
    if expr.startswith(("z.unknown()", "z.any()")):
        return True
    return any(token in expr for token in (".nullish()", ".nullable()"))


def check_ts_field(entity: str, name: str, prop: dict, required: bool, expr: str) -> list[Finding]:
    findings: list[Finding] = []
    where = f"{entity}.{name}"
    if required and ts_is_optional(expr):
        findings.append(Finding("DEEP-TS-003", f"{where} is required in schema but optional in Zod ({expr})"))
    if not required and not ts_is_optional(expr):
        findings.append(Finding("DEEP-TS-004", f"{where} is optional in schema but required in Zod ({expr})"))
    if schema_nullable(prop) != ts_is_nullable(expr):
        findings.append(Finding("DEEP-TS-005", f"{where} nullability differs (schema nullable={schema_nullable(prop)}, Zod: {expr})"))
    ref = ref_name(prop)
    if ref is not None and not expr.startswith(ref):
        findings.append(Finding("DEEP-TS-006", f"{where} references {ref} in schema but Zod uses {expr}"))
    if "enum" in prop and sorted(re.findall(r'"([^"]*)"', expr)) != sorted(prop["enum"]):
        findings.append(Finding("DEEP-TS-007", f"{where} inline enum differs between schema and Zod"))
    return findings


def check_ts_parity(c: Contracts) -> list[Finding]:
    findings: list[Finding] = []
    objects = ts_objects(c.ts)
    for entity, definition in sorted(schema_objects(c.defs).items()):
        block = objects.get(entity)
        if block is None:
            # A parser miss must not turn into a silent green.
            findings.append(Finding("DEEP-TS-009", f"schema object {entity} has no parseable z.object in {TYPES_PATH}"))
            continue
        props, fields = definition.get("properties", {}), block["fields"]
        for name in sorted(set(props) - set(fields)):
            findings.append(Finding("DEEP-TS-001", f"{entity}.{name} exists in schema but not in Zod"))
        for name in sorted(set(fields) - set(props)):
            findings.append(Finding("DEEP-TS-002", f"{entity}.{name} exists in Zod but not in schema"))
        required = set(definition.get("required", []))
        for name in sorted(set(props) & set(fields)):
            findings += check_ts_field(entity, name, props[name], name in required, fields[name])
        if definition.get("additionalProperties") is False and ".strict()" not in block["modifiers"]:
            findings.append(Finding("DEEP-TS-008", f"{entity} forbids additional properties but Zod is not .strict()"))
    return findings


def expected_sql_types(prop: dict, defs: dict) -> set[str]:
    ref = ref_name(prop)
    if ref is not None:
        return {sql_enum_name(ref)} if "enum" in defs.get(ref, {}) else {"JSONB"}
    kind, fmt = schema_kind(prop), prop.get("format")
    if kind == "array":
        item = prop.get("items", {})
        item_ref = ref_name(item)
        if item_ref is not None and "enum" in defs.get(item_ref, {}):
            return {sql_enum_name(item_ref) + "[]"}
        return {"UUID[]"} if item.get("format") == "uuid" else {"TEXT[]", "JSONB"}
    by_kind = {
        "integer": {"INTEGER", "SMALLINT", "BIGINT", "money_amount"},
        "number": {"NUMERIC", "DOUBLE PRECISION", "REAL"},
        "boolean": {"BOOLEAN"},
        "object": {"JSONB"},
    }
    if kind == "string":
        return {"uuid": {"UUID"}, "date-time": {"TIMESTAMPTZ"}, "date": {"DATE"}}.get(fmt, {"TEXT", "CHAR"})
    return by_kind.get(kind, set())


def merged_columns(spec: FieldSpec, tables: dict[str, dict[str, Column]]) -> dict[str, Column]:
    """Columns of the entity; the first table owns the id."""
    merged: dict[str, Column] = {}
    for index, table in enumerate(spec.tables):
        for name, col in tables.get(table, {}).items():
            if index > 0 and name == "id":
                continue
            merged.setdefault(name, col)
    return merged


def check_sql_entity(entity: str, spec: FieldSpec, c: Contracts, tables: dict) -> list[Finding]:
    definition = c.defs.get(entity, {})
    props, required = definition.get("properties", {}), set(definition.get("required", []))
    columns = merged_columns(spec, tables)
    findings: list[Finding] = []
    contract_to_column = {name: spec.renames.get(name, name) for name in set(props) - spec.contract_only}
    for name, column_name in sorted(contract_to_column.items()):
        col = columns.get(column_name)
        if col is None:
            findings.append(Finding("DEEP-SQL-001", f"{entity}.{name} has no column {column_name} in {'+'.join(spec.tables)}"))
            continue
        if name in required and not col.not_null:
            findings.append(Finding("DEEP-SQL-003", f"{entity}.{name} is required but {column_name} is nullable"))
        allowed = expected_sql_types(props[name], c.defs)
        if allowed and col.sql_type not in allowed:
            findings.append(Finding("DEEP-SQL-005", f"{entity}.{name} expects SQL {sorted(allowed)} but {column_name} is {col.sql_type}"))
    mapped = set(contract_to_column.values()) | spec.storage_only
    for column_name, col in sorted(columns.items()):
        if column_name not in mapped:
            findings.append(Finding("DEEP-SQL-002", f"{'+'.join(spec.tables)}.{column_name} is not part of contract {entity}"))
            continue
        if column_name in spec.storage_only - spec.derived and col.not_null and not col.has_default:
            findings.append(Finding("DEEP-SQL-007", f"storage-only column {column_name} of {entity} is NOT NULL without DEFAULT; contract payloads cannot be persisted"))
            continue
        contract_name = next((k for k, v in contract_to_column.items() if v == column_name), None)
        silent_required = col.not_null and not col.has_default and column_name not in spec.trigger_filled
        if contract_name is not None and silent_required and contract_name not in required:
            findings.append(Finding("DEEP-SQL-004", f"{entity}.{contract_name} is optional but {column_name} is NOT NULL without DEFAULT"))
    return findings


def check_sql_parity(c: Contracts) -> list[Finding]:
    tables, views = sql_tables(c.sql), sql_views(c.sql)
    findings: list[Finding] = []
    for entity, spec in sorted(GOVERNANCE_FIELDS.items()):
        findings += check_sql_entity(entity, spec, c, tables)
    for entity, view in sorted(PUBLIC_VIEWS.items()):
        props = set(c.defs.get(entity, {}).get("properties", {})) - VIEW_CONTRACT_ONLY.get(entity, frozenset())
        columns = set(views.get(view, []))
        if props != columns:
            findings.append(Finding("DEEP-SQL-006", f"view {view} columns differ from {entity}: missing {sorted(props - columns)}, extra {sorted(columns - props)}"))
    return findings


def check_pii(c: Contracts) -> list[Finding]:
    findings: list[Finding] = []
    for entity, names in sorted(REQUIRED_PII.items()):
        props = c.defs.get(entity, {}).get("properties", {})
        for name in names:
            if props.get(name, {}).get("x-pii") is not True:
                findings.append(Finding("DEEP-PII-001", f"{entity}.{name} must be annotated x-pii: true"))
    for entity in PUBLIC_PROJECTIONS:
        leaked = sorted(set(c.defs.get(entity, {}).get("properties", {})) & FORBIDDEN_PUBLIC_FIELDS)
        if leaked:
            findings.append(Finding("DEEP-PII-002", f"public projection {entity} exposes restricted fields {leaked}"))
    return findings


CHECKS = (check_versions, check_enums, check_money_layers, check_money_fields,
          check_entities, check_ts_parity, check_sql_parity, check_pii)


def load_contracts(root: Path) -> Contracts:
    return Contracts(
        schema=json.loads((root / SCHEMA_PATH).read_text(encoding="utf-8")),
        ts=(root / TYPES_PATH).read_text(encoding="utf-8"),
        sql=(root / SQL_PATH).read_text(encoding="utf-8"),
        openapi=yaml.safe_load((root / OPENAPI_PATH).read_text(encoding="utf-8")),
    )


def run(root: Path) -> list[Finding]:
    missing = [p for p in (SCHEMA_PATH, TYPES_PATH, SQL_PATH, OPENAPI_PATH) if not (root / p).is_file()]
    if missing:
        return [Finding("DEEP-000", f"missing contract file {path}") for path in missing]
    contracts = load_contracts(root)
    return [finding for check in CHECKS for finding in check(contracts)]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", default=str(Path(__file__).resolve().parents[1]), help="contract root directory")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    args = parser.parse_args()
    findings = run(Path(args.root).resolve())
    if args.format == "json":
        report = {"check": "deep-contract-parity", "status": "red" if findings else "green",
                  "findings": [{"rule": f.rule, "message": f.message} for f in findings]}
        json.dump(report, sys.stdout, indent=2, ensure_ascii=False)
        sys.stdout.write("\n")
    else:
        for f in findings:
            print(f"FAIL {f.rule}: {f.message}")
        print(f"{'PASS' if not findings else 'FAIL'}: deep contract parity ({len(findings)} findings, {len(CHECKS)} check groups)")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
