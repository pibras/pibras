#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.13.9"
# dependencies = [
#     "jsonschema[format]==4.26.0",
# ]
# ///

# ─── How to run ───
# Locked environment (CI; resolves every transitive dependency from uv.lock):
#      uv sync --frozen && uv run --frozen python scripts/validate_conformance.py
# Ad hoc, PEP 723 inline metadata (no project sync needed):
#      uv run scripts/validate_conformance.py
# ──────────────────
"""Executable conformance runner for the golden corpus in tests/golden/.

The runner is driven by tests/golden/conformance-cases.json. Every indexed case
must be executed by at least one executor:

* ``schema``       — fixture declares ``schema_ref``; ``payload`` is validated
                     against schema/mbras.schema.json (format assertions on);
* ``policy``       — fixture declares ``expected_decisions`` for an ExposurePolicy;
* ``projection``   — fixture declares ``projection_expectation`` (masking);
* ``schema-org``   — case validator: exporter + round-trip;
* ``survivorship`` — case validator: trust-tier / PII arbitration (§8.4);
* ``dedupe``       — case validator: normative score bands (§8.3);
* ``portal-feed``  — case validator: XML feed masking.

Negative cases (``expected_result: "invalid"``) must pin ``expected_error`` and
every violation they produce must contain it, so a negative fixture proves one
isolated failure mode instead of "anything failed".
"""

from __future__ import annotations

import json
import re
import sys
import xml.etree.ElementTree as ET
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

# Direct path execution (`uv run scripts/validate_conformance.py`) places only
# scripts/ on sys.path. Add the project root so the exporter is imported as a
# real module and the same import also works under test runners.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from jsonschema import Draft202012Validator

from scripts.export_schema_org import ExportError, export as export_schema_org
from scripts.export_schema_org import round_trip as schema_org_round_trip

type JsonPrimitive = bool | float | int | str | None
type JsonValue = JsonPrimitive | list[JsonValue] | dict[str, JsonValue]
type JsonObject = dict[str, JsonValue]

ROOT = Path(__file__).resolve().parents[1]
SCHEMA_PATH = ROOT / "schema" / "mbras.schema.json"
DDL_PATH = ROOT / "db" / "schema.sql"
GOLDEN_DIR = ROOT / "tests" / "golden"
CONFORMANCE_CASES_PATH = GOLDEN_DIR / "conformance-cases.json"

EXPECTED_RESULTS = frozenset({"valid", "invalid"})
JSON_VALIDATORS = frozenset({"schema-org", "survivorship", "dedupe"})
XML_VALIDATORS = frozenset({"portal-feed"})
VALIDATOR_REQUIRED_TAG = {
    "schema-org": "mappings",
    "survivorship": "ingestion",
    "dedupe": "dedupe",
    "portal-feed": "portal-feed",
}

# Normative dedupe bands (docs/PIBRAS-STANDARD-v0.2.md §8.3/§8.4, docs/entity-resolution.md).
DEDUPE_AUTO_MATCH_MIN = 0.95
DEDUPE_REVIEW_MIN = 0.75
DEDUPE_ENTITY_LEVELS = frozenset({"building", "unit", "property", "listing"})

# Survivorship (§8.4). Trust tiers: 1 = most trusted ... 6 = least (types TRUST_TIERS).
TRUST_TIER_MIN, TRUST_TIER_MAX = 1, 6
INTERNAL_TRUST_TIER = 2
PII_FIELDS = frozenset({"tax_id", "min_accepted_price", "owner", "owners", "email", "phone"})
PII_ENTITY_TYPES = frozenset({"party", "owner"})
REDACTED_MARKER = "<redacted"
STATE_PENDING_REVIEW = "pending_review"
STATE_DIRECT_APPLY = "direct_apply"
REASON_LOWER_TRUST = "lower_trust_source_requires_review"
REASON_EXTERNAL_PII = "external_source_cannot_write_pii_without_review"
REASON_INTERNAL_PII = "pii_requires_review"
REASON_TRUSTED_SOURCE = "equal_or_higher_trust_source"
MONEY_CURRENCIES = frozenset({"BRL", "USD", "EUR"})

# ExposurePolicy evaluation. Unknown condition keys fail closed (fixture error).
SUPPORTED_CONDITIONS = frozenset({"broker_is_assigned"})
WILDCARD = "*"

# Masking: when price is not visible, ANY digit or currency marker is a leak.
AMOUNT_LEAK = re.compile(r"\d|R\$|US\$|\$|€|\b(?:BRL|USD|EUR)\b")
# Single building_name contract (db/schema.sql property_public): the building
# name reveals the exact address, so it is masked under approximate as well as
# hidden. tests/postgres/property_public.sql asserts the same rule.
ADDRESS_MASKED_WHEN_APPROXIMATE = (
    "address.street",
    "address.number",
    "address.complement",
    "address.postal_code",
    "building_name",
)
LOCATION_MASKED_WHEN_HIDDEN = (
    *ADDRESS_MASKED_WHEN_APPROXIMATE,
    "address",
    "neighborhood",
    "neighborhood_id",
    "city",
    "state",
    "latitude",
    "longitude",
    "latitude_approx",
    "longitude_approx",
)

# Portal feed masking.
FEED_PRICE_DISPLAYS = frozenset({"visible", "on_request"})
FEED_ADDRESS_DISPLAYS = frozenset({"full", "approximate", "hidden"})
FEED_MASKED_WHEN_APPROXIMATE = ("Street", "Number", "Complement", "PostalCode", "BuildingName")
FEED_MASKED_WHEN_HIDDEN = (
    *FEED_MASKED_WHEN_APPROXIMATE,
    "Address",
    "Neighborhood",
    "City",
    "State",
    "Latitude",
    "Longitude",
)
FEED_PRICE_ELEMENT = "Price"
FEED_CURRENCY_AMOUNT = re.compile(r"(?:R\$|US\$|€|\b(?:BRL|USD|EUR)\b)\s*\d")

# Every executor that runs on the corpus must also prove it can fail.
EXECUTOR_NAMES = ("schema", "policy", "projection", "schema-org", "survivorship", "dedupe", "portal-feed")

DOLLAR_QUOTE = re.compile(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$")


@dataclass(frozen=True, slots=True)
class CheckFailure:
    path: Path
    message: str


class FixtureShapeError(Exception):
    """A fixture or index entry does not have the shape the runner requires."""

    def __init__(self, location: str, expected: str) -> None:
        super().__init__(f"{location}: expected {expected}")
        self.location = location
        self.expected = expected


@dataclass(frozen=True, slots=True)
class Case:
    case_id: str
    fixture_path: Path
    expected_result: str
    validator: str | None
    applies_to: tuple[str, ...]
    expected_error: str | None


@dataclass(frozen=True, slots=True)
class Context:
    schema: JsonObject
    root_validator: Draft202012Validator


type Executor = Callable[[Context, Path, JsonObject | None], list[str]]


# ─── JSON shape helpers ───────────────────────────────────────────────────


def load_json(path: Path) -> JsonValue:
    return json.loads(path.read_text(encoding="utf-8"))


def as_object(value: JsonValue, location: str) -> JsonObject:
    if isinstance(value, dict):
        return value
    raise FixtureShapeError(location=location, expected="JSON object")


def as_array(value: JsonValue, location: str) -> list[JsonValue]:
    if isinstance(value, list):
        return value
    raise FixtureShapeError(location=location, expected="JSON array")


def as_string(value: JsonValue, location: str) -> str:
    if isinstance(value, str):
        return value
    raise FixtureShapeError(location=location, expected="string")


def as_number(value: JsonValue, location: str) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    raise FixtureShapeError(location=location, expected="number")


def optional_string(value: JsonValue, location: str) -> str | None:
    if value is None:
        return None
    return as_string(value, location)


def string_list(value: JsonValue | None, location: str) -> list[str]:
    if value is None:
        return []
    return [as_string(item, f"{location}[]") for item in as_array(value, location)]


def relative(path: Path) -> Path:
    try:
        return path.relative_to(ROOT)
    except ValueError:
        return path


def require_envelope(envelope: JsonObject | None, path: Path) -> JsonObject:
    if envelope is None:
        raise FixtureShapeError(location=str(relative(path)), expected="JSON fixture envelope")
    return envelope


# ─── schema executor ──────────────────────────────────────────────────────


def schema_target(schema: JsonObject, schema_ref: str) -> JsonObject:
    prefix = "#/$defs/"
    if not schema_ref.startswith(prefix):
        raise FixtureShapeError(location="schema_ref", expected=f"{prefix}<Definition>")
    defs = as_object(schema["$defs"], "schema.$defs")
    name = schema_ref.removeprefix(prefix)
    if name not in defs:
        raise FixtureShapeError(location="schema_ref", expected=f"an existing definition, got {schema_ref!r}")
    return as_object(defs[name], f"schema.{schema_ref}")


def execute_schema(ctx: Context, path: Path, envelope: JsonObject | None) -> list[str]:
    envelope = require_envelope(envelope, path)
    location = str(relative(path))
    target = schema_target(ctx.schema, as_string(envelope.get("schema_ref"), f"{location}.schema_ref"))
    if "payload" not in envelope:
        raise FixtureShapeError(location=f"{location}.payload", expected="payload")
    validator = ctx.root_validator.evolve(schema=target)
    errors = sorted(validator.iter_errors(envelope["payload"]), key=lambda e: (e.json_path, e.message))
    return [f"schema {error.json_path}: {error.message}" for error in errors]


# ─── ExposurePolicy executor ──────────────────────────────────────────────


def field_matches(rule_field: str, requested_field: str) -> bool:
    return (
        rule_field == WILDCARD
        or rule_field == requested_field
        or requested_field.startswith(f"{rule_field}.")
    )


def conditions_match(conditions: JsonObject, subject_role: str) -> bool:
    """Evaluate supported conditions; unknown keys or values fail closed."""
    for key, value in conditions.items():
        if key not in SUPPORTED_CONDITIONS:
            raise FixtureShapeError(
                location=f"rule.conditions.{key}",
                expected=f"a supported condition {sorted(SUPPORTED_CONDITIONS)} (unknown conditions fail closed)",
            )
        if value is not True:
            raise FixtureShapeError(location=f"rule.conditions.{key}", expected="true")
        if subject_role != "broker":
            return False
    return True


def rule_matches(rule: JsonObject, subject_role: str, action: str, field: str) -> bool:
    actions = string_list(rule.get("actions"), "rule.actions")
    if action not in actions and WILDCARD not in actions:
        return False

    fields = string_list(rule.get("fields"), "rule.fields")
    if fields and not any(field_matches(rule_field, field) for rule_field in fields):
        return False

    # Empty roles and "*" are both wildcards, matching src/policy/evaluator.ts.
    roles = string_list(rule.get("roles"), "rule.roles")
    if roles and subject_role not in roles and WILDCARD not in roles:
        return False

    conditions = as_object(rule.get("conditions") or {}, "rule.conditions")
    return conditions_match(conditions, subject_role)


def rule_priority(rule: JsonObject) -> int:
    value = rule.get("priority")
    if isinstance(value, bool):
        return 0
    if isinstance(value, (int, float)):
        return int(value)
    return 0


def policy_rules(policy: JsonObject) -> list[JsonObject]:
    return [as_object(rule, "policy.rules[]") for rule in as_array(policy.get("rules") or [], "policy.rules")]


def evaluate_policy(policy: JsonObject, subject_role: str, action: str, field: str) -> tuple[str, str | None]:
    matches = [rule for rule in policy_rules(policy) if rule_matches(rule, subject_role, action, field)]
    if not matches:
        return as_string(policy.get("default_decision"), "policy.default_decision"), "default_decision"

    # Highest priority wins; within the top priority band, deny beats allow.
    top = max(rule_priority(rule) for rule in matches)
    top_rules = [rule for rule in matches if rule_priority(rule) == top]
    for effect in ("deny", "allow"):
        for rule in top_rules:
            if as_string(rule.get("effect"), "rule.effect") == effect:
                return effect, optional_string(rule.get("reason_code"), "rule.reason_code")
    return as_string(policy.get("default_decision"), "policy.default_decision"), "default_decision"


def unsupported_conditions(policy: JsonObject) -> list[str]:
    """Static fail-closed check: an unsupported condition would make a rule inert."""
    violations: list[str] = []
    for index, rule in enumerate(policy_rules(policy)):
        conditions = as_object(rule.get("conditions") or {}, f"policy.rules[{index}].conditions")
        for key, value in conditions.items():
            if key not in SUPPORTED_CONDITIONS:
                violations.append(f"policy rule[{index}] uses unsupported condition {key!r}; unknown conditions fail closed")
            elif value is not True:
                violations.append(f"policy rule[{index}] condition {key!r} must be true, got {value!r}")
    return violations


def execute_policy(ctx: Context, path: Path, envelope: JsonObject | None) -> list[str]:
    envelope = require_envelope(envelope, path)
    location = str(relative(path))
    policy = as_object(envelope.get("payload"), f"{location}.payload")
    violations = unsupported_conditions(policy)
    if violations:
        return violations

    for value in as_array(envelope.get("expected_decisions"), f"{location}.expected_decisions"):
        expected = as_object(value, "expected_decisions[]")
        subject_role = as_string(expected.get("subject_role"), "expected.subject_role")
        action = as_string(expected.get("action"), "expected.action")
        field = as_string(expected.get("field"), "expected.field")
        expected_decision = as_string(expected.get("decision"), "expected.decision")
        expected_reason = optional_string(expected.get("reason_code"), "expected.reason_code")
        decision, reason = evaluate_policy(policy, subject_role, action, field)
        if decision != expected_decision or reason != expected_reason:
            violations.append(
                f"policy {subject_role}:{action}:{field} expected {expected_decision}/{expected_reason}, got {decision}/{reason}"
            )
    return violations


# ─── projection (masking) executor ────────────────────────────────────────


def leaks_amount(value: JsonValue) -> bool:
    """Any number, digit or currency marker is a price leak when price is masked."""
    if value is None or isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return True
    if isinstance(value, str):
        return AMOUNT_LEAK.search(value) is not None
    if isinstance(value, list):
        return any(leaks_amount(item) for item in value)
    return any(leaks_amount(item) for item in value.values())


def is_price_key(key: str) -> bool:
    return "price" in key.lower() and not key.lower().endswith("_display")


def masked_location_keys(address_display: JsonValue) -> tuple[str, ...]:
    # Fail closed: anything other than an explicit full/approximate is hidden.
    if address_display == "full":
        return ()
    if address_display == "approximate":
        return ADDRESS_MASKED_WHEN_APPROXIMATE
    return LOCATION_MASKED_WHEN_HIDDEN


def exposed_keys(expectation: JsonObject, masked: str) -> list[str]:
    return [
        key
        for key, value in expectation.items()
        if value is not None and (key == masked or key.startswith(f"{masked}."))
    ]


def execute_projection(ctx: Context, path: Path, envelope: JsonObject | None) -> list[str]:
    """Make the masking contract executable for projection_expectation fixtures."""
    envelope = require_envelope(envelope, path)
    location = str(relative(path))
    expectation = as_object(envelope.get("projection_expectation"), f"{location}.projection_expectation")
    payload = as_object(envelope.get("payload"), f"{location}.payload")
    violations: list[str] = []

    price_display = payload.get("price_display")
    if price_display != "visible":
        for key, value in sorted(expectation.items()):
            if is_price_key(key) and leaks_amount(value):
                violations.append(f"projection price_display={price_display} but exposes price {key}={value!r}")

    address_display = payload.get("address_display")
    leaked = sorted({key for masked in masked_location_keys(address_display) for key in exposed_keys(expectation, masked)})
    violations.extend(
        f"projection address_display={address_display} but exposes {key}={expectation[key]!r}" for key in leaked
    )
    return violations


# ─── survivorship executor (§8.4) ─────────────────────────────────────────


def trust_tier(value: JsonValue, location: str) -> int:
    if isinstance(value, int) and not isinstance(value, bool) and TRUST_TIER_MIN <= value <= TRUST_TIER_MAX:
        return value
    raise FixtureShapeError(location=location, expected=f"integer trust tier {TRUST_TIER_MIN}..{TRUST_TIER_MAX}")


def touches_pii(entity_type: str, field_class: str | None, proposed: JsonObject) -> bool:
    return field_class == "pii" or entity_type in PII_ENTITY_TYPES or any(key in PII_FIELDS for key in proposed)


def arbitrate(current_tier: int, incoming_tier: int, pii: bool) -> tuple[str, str]:
    """Normative outcome: PII and lower-trust writes become pending_change, never overwrite."""
    if pii:
        reason = REASON_EXTERNAL_PII if incoming_tier > INTERNAL_TRUST_TIER else REASON_INTERNAL_PII
        return STATE_PENDING_REVIEW, reason
    if incoming_tier > current_tier:
        return STATE_PENDING_REVIEW, REASON_LOWER_TRUST
    return STATE_DIRECT_APPLY, REASON_TRUSTED_SOURCE


def unredacted_pii(current: JsonObject, proposed: JsonObject) -> list[str]:
    keys = sorted((set(current) & (PII_FIELDS | set(proposed))) - {"trust_tier"})
    return [
        f"survivorship current_snapshot carries unredacted PII {key!r}; fixtures must hold redacted markers"
        for key in keys
        if not (isinstance(current[key], str) and current[key].startswith(REDACTED_MARKER))
    ]


def money_violations(proposed: JsonObject) -> list[str]:
    violations: list[str] = []
    for key, value in sorted(proposed.items()):
        if not is_price_key(key):
            continue
        money = value if isinstance(value, dict) else {}
        amount, currency = money.get("amount"), money.get("currency")
        if set(money) != {"amount", "currency"} or not isinstance(amount, int) or isinstance(amount, bool) or currency not in MONEY_CURRENCIES:
            violations.append(f"survivorship proposed {key} must be Money {{amount: integer centavos, currency}}, got {value!r}")
    return violations


def outcome_violations(envelope: JsonObject, location: str, state: str, reason: str) -> list[str]:
    expected_state = as_string(envelope.get("expected_state"), f"{location}.expected_state")
    expected_reason = optional_string(envelope.get("expected_reason"), f"{location}.expected_reason")
    if expected_state != state and state == STATE_PENDING_REVIEW:
        return [f"survivorship {reason}: expected_state {expected_state!r} would overwrite directly; the write must become a pending_change"]
    if expected_state != state:
        return [f"survivorship expected_state {expected_state!r} but a trusted source applies directly ({reason})"]
    if expected_reason is not None and expected_reason != reason:
        return [f"survivorship expected_reason {expected_reason!r} but the normative reason is {reason!r}"]
    return []


def survivorship_conflict(envelope: JsonObject, location: str) -> list[str]:
    entity_type = as_string(envelope.get("entity_type"), f"{location}.entity_type")
    current = as_object(envelope.get("current_snapshot"), f"{location}.current_snapshot")
    proposed = as_object(envelope.get("proposed"), f"{location}.proposed")
    current_tier = trust_tier(current.get("trust_tier"), f"{location}.current_snapshot.trust_tier")
    incoming_tier = trust_tier(envelope.get("trust_tier"), f"{location}.trust_tier")
    field_class = optional_string(envelope.get("field_class"), f"{location}.field_class")

    violations: list[str] = []
    if not any(current.get(key) != value for key, value in proposed.items()):
        violations.append("survivorship proposed values do not conflict with current_snapshot; the case is vacuous")
    pii = touches_pii(entity_type, field_class, proposed)
    if pii:
        violations.extend(unredacted_pii(current, proposed))
    violations.extend(money_violations(proposed))
    state, reason = arbitrate(current_tier, incoming_tier, pii)
    violations.extend(outcome_violations(envelope, location, state, reason))
    return violations


def survivorship_import_row(envelope: JsonObject, location: str) -> list[str]:
    record = as_object(envelope.get("ingestion_record"), f"{location}.ingestion_record")
    change = as_object(envelope.get("pending_change"), f"{location}.pending_change")
    source = as_string(record.get("source_system"), f"{location}.ingestion_record.source_system")
    raw_payload = as_object(record.get("payload"), f"{location}.ingestion_record.payload")
    proposed = as_object(change.get("proposed"), f"{location}.pending_change.proposed")
    tier = trust_tier(change.get("trust_tier"), f"{location}.pending_change.trust_tier")
    state = as_string(change.get("state"), f"{location}.pending_change.state")
    as_string(change.get("entity_type"), f"{location}.pending_change.entity_type")

    violations: list[str] = []
    if change.get("source_system") != source:
        violations.append("survivorship pending_change.source_system differs from ingestion_record.source_system")
    if tier <= INTERNAL_TRUST_TIER:
        violations.append(f"survivorship import from {source} claims internal trust_tier {tier}; imported rows must be tier > {INTERNAL_TRUST_TIER}")
    if state != STATE_PENDING_REVIEW:
        violations.append(f"survivorship import row must create a pending_change in state {STATE_PENDING_REVIEW!r}, got {state!r}")
    if not proposed:
        violations.append("survivorship pending_change.proposed is empty")
    raw_keys = sorted(set(proposed) & set(raw_payload))
    if raw_keys:
        violations.append(f"survivorship pending_change.proposed copies raw source keys {raw_keys}; use canonical fields")
    violations.extend(money_violations(proposed))
    return violations


def execute_survivorship(ctx: Context, path: Path, envelope: JsonObject | None) -> list[str]:
    envelope = require_envelope(envelope, path)
    location = str(relative(path))
    if "ingestion_record" in envelope or "pending_change" in envelope:
        return survivorship_import_row(envelope, location)
    return survivorship_conflict(envelope, location)


# ─── dedupe executor (§8.3) ───────────────────────────────────────────────


def dedupe_decision(score: float) -> str:
    if score >= DEDUPE_AUTO_MATCH_MIN:
        return "auto_matched"
    if score >= DEDUPE_REVIEW_MIN:
        return "needs_review"
    return "confirmed_unique"


def dedupe_shape_violations(envelope: JsonObject, location: str) -> list[str]:
    level = as_string(envelope.get("entity_level"), f"{location}.entity_level")
    candidate_a = as_string(envelope.get("candidate_a"), f"{location}.candidate_a")
    candidate_b = as_string(envelope.get("candidate_b"), f"{location}.candidate_b")
    matched = set(string_list(envelope.get("matched_features"), f"{location}.matched_features"))
    missing = set(string_list(envelope.get("missing_features"), f"{location}.missing_features"))
    thresholds = as_object(envelope.get("thresholds"), f"{location}.thresholds")
    auto = as_number(thresholds.get("auto_matched"), f"{location}.thresholds.auto_matched")
    review = as_number(thresholds.get("manual_review_min"), f"{location}.thresholds.manual_review_min")

    violations: list[str] = []
    if level not in DEDUPE_ENTITY_LEVELS:
        violations.append(f"dedupe entity_level {level!r} not in {sorted(DEDUPE_ENTITY_LEVELS)}")
    if candidate_a == candidate_b:
        violations.append("dedupe candidate_a and candidate_b are the same record")
    if matched & missing:
        violations.append(f"dedupe features both matched and missing: {sorted(matched & missing)}")
    if (auto, review) != (DEDUPE_AUTO_MATCH_MIN, DEDUPE_REVIEW_MIN):
        violations.append(
            f"dedupe thresholds drift from the normative values: got auto_matched={auto}, manual_review_min={review}"
        )
    return violations


def execute_dedupe(ctx: Context, path: Path, envelope: JsonObject | None) -> list[str]:
    envelope = require_envelope(envelope, path)
    location = str(relative(path))
    score = as_number(envelope.get("score"), f"{location}.score")
    decision = as_string(envelope.get("decision"), f"{location}.decision")
    violations = dedupe_shape_violations(envelope, location)
    if not 0.0 <= score <= 1.0:
        return [*violations, f"dedupe score {score} outside [0, 1]"]
    normative = dedupe_decision(score)
    if decision != normative:
        violations.append(
            f"dedupe score {score} falls in the {normative} band (>= {DEDUPE_AUTO_MATCH_MIN} auto_matched; "
            f"{DEDUPE_REVIEW_MIN}..<{DEDUPE_AUTO_MATCH_MIN} needs_review; < {DEDUPE_REVIEW_MIN} confirmed_unique) "
            f"but decision is {decision!r}"
        )
    return violations


# ─── portal feed executor ─────────────────────────────────────────────────


def feed_price_leaks(listing: ET.Element, external_id: str) -> list[str]:
    """Same rule as the JSON projection: under a masked price, any price-named
    element carrying a digit or currency marker leaks, and any other element
    carrying a currency amount leaks."""
    violations: list[str] = []
    if listing.find(f".//{FEED_PRICE_ELEMENT}") is not None:
        violations.append(f"portal-feed listing {external_id} exposes Price without PriceDisplay=visible")
    for element in listing.iter():
        text = element.text or ""
        if element.tag in (FEED_PRICE_ELEMENT, "PriceDisplay"):
            continue
        if is_price_key(element.tag) and AMOUNT_LEAK.search(text):
            violations.append(
                f"portal-feed listing {external_id} exposes a price amount in <{element.tag}> without PriceDisplay=visible"
            )
        elif FEED_CURRENCY_AMOUNT.search(text):
            violations.append(
                f"portal-feed listing {external_id} exposes a monetary amount in <{element.tag}> without PriceDisplay=visible"
            )
    return violations


def feed_listing_violations(listing: ET.Element) -> list[str]:
    external_id = (listing.findtext(".//ExternalId") or "<unknown>").strip()
    price_display = (listing.findtext("PriceDisplay") or "").strip()
    address_display = (listing.findtext("AddressDisplay") or "").strip()
    violations: list[str] = []
    if price_display not in FEED_PRICE_DISPLAYS:
        violations.append(f"portal-feed listing {external_id} has missing/unknown PriceDisplay {price_display!r}")
    if address_display not in FEED_ADDRESS_DISPLAYS:
        violations.append(f"portal-feed listing {external_id} has missing/unknown AddressDisplay {address_display!r}")

    if price_display != "visible":
        violations.extend(feed_price_leaks(listing, external_id))

    if address_display == "full":
        masked: tuple[str, ...] = ()
    elif address_display == "approximate":
        masked = FEED_MASKED_WHEN_APPROXIMATE
    else:
        masked = FEED_MASKED_WHEN_HIDDEN  # fail closed on hidden/unknown
    violations.extend(
        f"portal-feed listing {external_id} exposes <{tag}> with AddressDisplay={address_display or '<missing>'}"
        for tag in masked
        if listing.find(f".//{tag}") is not None
    )
    return violations


def execute_portal_feed(ctx: Context, path: Path, envelope: JsonObject | None) -> list[str]:
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as exc:
        return [f"portal-feed malformed XML: {exc}"]
    listings = list(root.iter("Listing"))
    if not listings:
        return ["portal-feed contains no Listing element; an empty or re-enveloped feed proves nothing"]
    return [violation for listing in listings for violation in feed_listing_violations(listing)]


# ─── schema.org executor ──────────────────────────────────────────────────


def execute_schema_org(ctx: Context, path: Path, envelope: JsonObject | None) -> list[str]:
    envelope = require_envelope(envelope, path)
    location = str(relative(path))
    record = as_object(envelope.get("record"), f"{location}.record")
    try:
        document = export_schema_org(record)
    except ExportError as exc:
        return [f"schema-org exporter rejected record: {exc}"]

    violations = [f"schema-org round-trip mismatch: {mismatch}" for mismatch in schema_org_round_trip(record, document)]
    expected_price = optional_string(envelope.get("expected_price"), f"{location}.expected_price")
    if expected_price is None:
        return violations
    offers = document.get("offers")
    if not isinstance(offers, list) or not offers or not isinstance(offers[0], dict):
        violations.append("schema-org export produced no offers")
    elif offers[0].get("price") != expected_price:
        violations.append(f"schema-org expected exact price {expected_price!r}, got {offers[0].get('price')!r}")
    return violations


VALIDATOR_EXECUTORS: dict[str, Executor] = {
    "schema-org": execute_schema_org,
    "survivorship": execute_survivorship,
    "dedupe": execute_dedupe,
    "portal-feed": execute_portal_feed,
}


# ─── reference DDL (static privacy boundary) ──────────────────────────────


def quoted_end(sql: str, start: int) -> int:
    index = start + 1
    while index < len(sql):
        if sql[index] == "'":
            if sql.startswith("''", index):
                index += 2
                continue
            return index + 1
        index += 1
    return len(sql)


def block_comment_end(sql: str, start: int) -> int:
    depth, index = 0, start
    while index < len(sql):
        if sql.startswith("/*", index):
            depth, index = depth + 1, index + 2
        elif sql.startswith("*/", index):
            depth, index = depth - 1, index + 2
            if depth == 0:
                return index
        else:
            index += 1
    return len(sql)


def strip_sql_comments(sql: str) -> str:
    """Drop `--` and (nested) `/* */` comments, keeping string and dollar-quoted literals."""
    out: list[str] = []
    index = 0
    while index < len(sql):
        dollar = DOLLAR_QUOTE.match(sql, index) if sql[index] == "$" else None
        if sql[index] == "'":
            end = quoted_end(sql, index)
        elif dollar is not None:
            close = sql.find(dollar.group(0), dollar.end())
            end = len(sql) if close == -1 else close + len(dollar.group(0))
        elif sql.startswith("--", index):
            newline = sql.find("\n", index)
            index = len(sql) if newline == -1 else newline
            continue
        elif sql.startswith("/*", index):
            index = block_comment_end(sql, index)
            out.append(" ")
            continue
        else:
            end = index + 1
        out.append(sql[index:end])
        index = end
    return "".join(out)


def normalize_sql(sql: str) -> str:
    return " ".join(sql.split())


DDL_REQUIRED_TOKENS = {
    "base property table": "FROM property p",
    "base unit table": "JOIN unit u",
    "base building table": "LEFT JOIN building b",
    "explicit public exposure": "candidate.exposure_level = 'public'",
    "hidden address suppression": "l.address_display = 'hidden'",
    "approximate building_name suppression": (
        "CASE WHEN l.address_display = 'hidden' OR l.address_display = 'approximate' "
        "THEN NULL ELSE b.name END AS building_name"
    ),
    "latitude reduction": "round(COALESCE(u.addr_latitude, b.addr_latitude)::numeric, 2)",
    "longitude reduction": "round(COALESCE(u.addr_longitude, b.addr_longitude)::numeric, 2)",
    "unpublishable status filter": "p.property_status NOT IN ('draft', 'off_market', 'archived')",
}
DDL_FORBIDDEN_TOKENS = {
    "materialized property_full source": "FROM property_full",
    "exact latitude passthrough": "THEN pf.latitude",
    "exact longitude passthrough": "THEN pf.longitude",
}


def validate_public_projection_ddl(ddl_path: Path | None = None) -> list[CheckFailure]:
    """Protect the static privacy boundary consumed by public exporters.

    Comments are stripped first so a token quoted in a comment cannot satisfy a
    required check; whitespace is normalized so reformatting does not matter.
    ``ddl_path`` defaults to db/schema.sql; meta-tests pass a mutated copy.
    """
    path = DDL_PATH if ddl_path is None else ddl_path
    ddl = normalize_sql(strip_sql_comments(path.read_text(encoding="utf-8")))
    marker = "CREATE VIEW property_public AS"
    end_marker = "COMMENT ON VIEW property_public"
    if marker not in ddl or end_marker not in ddl:
        return [CheckFailure(path, "property_public view or comment is missing")]
    body = ddl.split(marker, 1)[1].split(end_marker, 1)[0]

    failures = [
        CheckFailure(path, f"property_public missing {name}")
        for name, token in DDL_REQUIRED_TOKENS.items()
        if normalize_sql(token) not in body
    ]
    failures.extend(
        CheckFailure(path, f"property_public contains forbidden {name}")
        for name, token in DDL_FORBIDDEN_TOKENS.items()
        if normalize_sql(token) in body
    )
    return failures


# ─── case index ───────────────────────────────────────────────────────────


def parse_case(raw_case: JsonValue) -> Case:
    case = as_object(raw_case, "conformance-cases[]")
    case_id = as_string(case.get("id"), "case.id")
    return Case(
        case_id=case_id,
        fixture_path=ROOT / as_string(case.get("fixture_path"), f"{case_id}.fixture_path"),
        expected_result=as_string(case.get("expected_result"), f"{case_id}.expected_result"),
        validator=optional_string(case.get("validator"), f"{case_id}.validator"),
        applies_to=tuple(string_list(case.get("applies_to"), f"{case_id}.applies_to")),
        expected_error=optional_string(case.get("expected_error"), f"{case_id}.expected_error"),
    )


def load_cases() -> list[Case]:
    return [parse_case(raw) for raw in as_array(load_json(CONFORMANCE_CASES_PATH), "conformance-cases")]


def load_envelope(path: Path) -> JsonObject | None:
    if path.suffix == ".json":
        return as_object(load_json(path), str(relative(path)))
    return None


def select_executors(case: Case, envelope: JsonObject | None) -> list[tuple[str, Executor]]:
    selected: list[tuple[str, Executor]] = []
    if envelope is not None:
        if "schema_ref" in envelope:
            selected.append(("schema", execute_schema))
        if "expected_decisions" in envelope:
            selected.append(("policy", execute_policy))
        if "projection_expectation" in envelope:
            selected.append(("projection", execute_projection))
    if case.validator in VALIDATOR_EXECUTORS:
        selected.append((case.validator, VALIDATOR_EXECUTORS[case.validator]))
    return selected


def resolve_expected_error(case: Case, envelope: JsonObject | None) -> str | None:
    fixture_error = None if envelope is None else optional_string(
        envelope.get("expected_error"), f"{relative(case.fixture_path)}.expected_error"
    )
    return case.expected_error or fixture_error


def validator_failures(case: Case) -> list[str]:
    if case.validator is None:
        return []
    allowed = XML_VALIDATORS if case.fixture_path.suffix == ".xml" else JSON_VALIDATORS
    if case.validator not in JSON_VALIDATORS | XML_VALIDATORS:
        return [f"{case.case_id} has unknown validator {case.validator!r}"]
    if case.validator not in allowed:
        return [f"{case.case_id} validator {case.validator!r} cannot execute a {case.fixture_path.suffix} fixture"]
    tag = VALIDATOR_REQUIRED_TAG[case.validator]
    if tag not in case.applies_to:
        return [f"{case.case_id} {case.validator} case must apply to {tag!r}"]
    return []


def expectation_failures(case: Case, envelope: JsonObject | None) -> list[str]:
    location = str(relative(case.fixture_path))
    failures: list[str] = []
    fixture_expected = None if envelope is None else optional_string(envelope.get("expected_result"), f"{location}.expected_result")
    if fixture_expected is not None and fixture_expected != case.expected_result:
        failures.append(f"fixture expected_result {fixture_expected!r} differs from case {case.expected_result!r}")

    fixture_error = None if envelope is None else optional_string(envelope.get("expected_error"), f"{location}.expected_error")
    if case.expected_error and fixture_error and case.expected_error != fixture_error:
        failures.append(f"case expected_error {case.expected_error!r} differs from fixture {fixture_error!r}")
    expected_error = case.expected_error or fixture_error
    if case.expected_result == "invalid" and not expected_error:
        failures.append("invalid case must pin a non-empty expected_error")
    if case.expected_result == "valid" and expected_error:
        failures.append("valid case must not declare expected_error")
    return failures


def fixture_failures(case: Case, envelope: JsonObject | None) -> list[str]:
    failures: list[str] = []
    if case.fixture_path.suffix == ".xml" and case.validator is None:
        failures.append("xml fixture must declare a portal-feed validator")
    if envelope is not None:
        location = str(relative(case.fixture_path))
        fixture_id = optional_string(envelope.get("id"), f"{location}.id")
        if fixture_id is not None and fixture_id != case.case_id:
            failures.append(f"fixture id {fixture_id!r} differs from case id {case.case_id!r}")
        if "schema" in case.applies_to and envelope.get("schema_ref") is None:
            failures.append("schema case must declare schema_ref")
        if case.validator == "schema-org" and envelope.get("record") is None:
            failures.append("schema-org case must declare record")
    if not select_executors(case, envelope):
        failures.append(
            f"{case.case_id} has no executor (needs schema_ref, expected_decisions, projection_expectation or validator)"
        )
    failures.extend(expectation_failures(case, envelope))
    return failures


def executor_coverage_failures(active: set[str], with_invalid: set[str]) -> list[CheckFailure]:
    """Each active executor needs a negative case, or it may silently accept everything."""
    return [
        CheckFailure(
            CONFORMANCE_CASES_PATH,
            f"executor {name!r} has no invalid case; every active executor must prove it can fail",
        )
        for name in EXECUTOR_NAMES
        if name in active and name not in with_invalid
    ]


def validate_case_index(cases: list[Case]) -> list[CheckFailure]:
    referenced: set[Path] = set()
    seen_ids: set[str] = set()
    failures: list[CheckFailure] = []
    active_executors: set[str] = set()
    executors_with_invalid: set[str] = set()

    for case in cases:
        if case.case_id in seen_ids:
            failures.append(CheckFailure(CONFORMANCE_CASES_PATH, f"duplicate case id {case.case_id!r}"))
        seen_ids.add(case.case_id)
        if case.fixture_path in referenced:
            failures.append(CheckFailure(CONFORMANCE_CASES_PATH, f"fixture referenced by multiple cases: {relative(case.fixture_path)}"))
        referenced.add(case.fixture_path)
        if case.expected_result not in EXPECTED_RESULTS:
            failures.append(CheckFailure(CONFORMANCE_CASES_PATH, f"{case.case_id} has unsupported expected_result {case.expected_result!r}"))
        failures.extend(CheckFailure(CONFORMANCE_CASES_PATH, message) for message in validator_failures(case))
        if case.fixture_path.parent != GOLDEN_DIR or not case.fixture_path.is_file():
            failures.append(CheckFailure(CONFORMANCE_CASES_PATH, f"{case.case_id} points to missing fixture {relative(case.fixture_path)}"))
            continue
        try:
            envelope = load_envelope(case.fixture_path)
        except (OSError, json.JSONDecodeError, FixtureShapeError) as exc:
            failures.append(CheckFailure(case.fixture_path, f"unreadable fixture: {exc}"))
            continue
        failures.extend(CheckFailure(case.fixture_path, message) for message in fixture_failures(case, envelope))
        names = {name for name, _ in select_executors(case, envelope)}
        active_executors |= names
        if case.expected_result == "invalid":
            executors_with_invalid |= names

    failures.extend(executor_coverage_failures(active_executors, executors_with_invalid))
    all_fixtures = {path for path in GOLDEN_DIR.iterdir() if path.name != CONFORMANCE_CASES_PATH.name}
    failures.extend(
        CheckFailure(orphan, "fixture is not referenced by conformance-cases.json")
        for orphan in sorted(all_fixtures - referenced)
    )
    return failures


# ─── execution ────────────────────────────────────────────────────────────


def judge(case: Case, expected_error: str | None, violations: list[str]) -> list[CheckFailure]:
    path = case.fixture_path
    if case.expected_result == "valid":
        return [CheckFailure(path, f"expected valid: {violation}") for violation in violations]
    if not violations:
        return [CheckFailure(path, "expected invalid, but every executor accepted the fixture")]
    if not expected_error:
        return [CheckFailure(path, "invalid case has no expected_error to pin its failure mode")]
    return [
        CheckFailure(path, f"rejected for an unexpected reason (expected_error {expected_error!r}): {violation}")
        for violation in violations
        if expected_error not in violation
    ]


@dataclass(frozen=True, slots=True)
class RunReport:
    failures: tuple[CheckFailure, ...]
    cases_run: int
    executor_runs: tuple[tuple[str, int], ...]

    @property
    def total_executor_runs(self) -> int:
        return sum(count for _, count in self.executor_runs)


def execute_case(ctx: Context, case: Case) -> tuple[list[CheckFailure], tuple[str, ...]]:
    """Run one case; return its failures and the names of the executors that ran."""
    if not case.fixture_path.is_file():
        return [], ()  # reported by validate_case_index
    try:
        envelope = load_envelope(case.fixture_path)
        selected = select_executors(case, envelope)
        violations = [
            violation
            for _, executor in selected
            for violation in executor(ctx, case.fixture_path, envelope)
        ]
        expected_error = resolve_expected_error(case, envelope)
    except FixtureShapeError as exc:
        return [CheckFailure(case.fixture_path, f"malformed fixture: {exc}")], ()
    except (OSError, json.JSONDecodeError):
        return [], ()  # reported by validate_case_index
    return judge(case, expected_error, violations), tuple(name for name, _ in selected)


def run_case(ctx: Context, case: Case) -> list[CheckFailure]:
    return execute_case(ctx, case)[0]


def build_context() -> Context:
    schema = as_object(load_json(SCHEMA_PATH), str(relative(SCHEMA_PATH)))
    Draft202012Validator.check_schema(schema)
    # FORMAT_CHECKER makes format assertions (uuid, date-time, email, uri) actually
    # fail validation instead of being silently treated as annotations.
    return Context(schema, Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER))


def run_report() -> RunReport:
    ctx = build_context()
    try:
        cases = load_cases()
    except (OSError, json.JSONDecodeError, FixtureShapeError) as exc:
        return RunReport((CheckFailure(CONFORMANCE_CASES_PATH, f"unreadable case index: {exc}"),), 0, ())

    failures = validate_case_index(cases)
    failures.extend(validate_public_projection_ddl())
    runs: dict[str, int] = {}
    for case in cases:
        case_failures, executed = execute_case(ctx, case)
        failures.extend(case_failures)
        for name in executed:
            runs[name] = runs.get(name, 0) + 1
    return RunReport(tuple(failures), len(cases), tuple(sorted(runs.items())))


def run() -> list[CheckFailure]:
    return list(run_report().failures)


def main() -> int:
    report = run_report()
    breakdown = ", ".join(f"{name}={count}" for name, count in report.executor_runs) or "none"
    print(
        f"conformance: {report.cases_run} cases, {report.total_executor_runs} executor runs "
        f"across {len(report.executor_runs)} executors ({breakdown})"
    )
    if report.cases_run == 0 or report.total_executor_runs == 0:
        print("FAIL: no conformance case or executor ran; an empty corpus proves nothing")
        return 1
    if not report.failures:
        print("PASS: conformance fixtures validated")
        return 0

    for failure in report.failures:
        print(f"FAIL {relative(failure.path)}: {failure.message}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
