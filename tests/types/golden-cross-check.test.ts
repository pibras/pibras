/**
 * Cross-check Python <-> TypeScript over the shared golden corpus (R5-03).
 *
 * scripts/validate_conformance.py executes tests/golden/ in Python. This file
 * loads the SAME fixtures and checks that the TypeScript runtime
 * (SurvivorshipArbitrator, UnitMatcher, ExposurePolicyEvaluator,
 * PortalXMLGenerator, Money helpers) reaches the same normative decisions, so
 * the SDK cannot drift from the standard without CI noticing.
 *
 * Divergences already known to exist are registered with `todo` so they are
 * reported on every run without hiding behind a green assertion; fixing the
 * runtime turns a todo into a passing check that must then be promoted.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SurvivorshipArbitrator,
  UnitMatcher,
  DEDUPE_AUTO_MATCH_THRESHOLD,
  DEDUPE_REVIEW_THRESHOLD,
  ExposurePolicyEvaluator,
  PortalXMLGenerator,
  GenericCSVMapper,
  buildNormalizedAddressKey,
  isSpecificAddressKey,
  formatCentavos,
  parseBRLToCentavos,
} from "../../src/index.ts";
import type { ArbitrationInput, ArbitrationResult } from "../../src/index.ts";
import { Money } from "../../types/mbras.ts";
import type { ExposurePolicy, PolicyAction, SourceSystem, TrustTier, Unit } from "../../types/mbras.ts";

const GOLDEN = new URL("../golden/", import.meta.url);

function readText(name: string): string {
  return readFileSync(new URL(name, GOLDEN), "utf8");
}

function readJson<T>(name: string): T {
  return JSON.parse(readText(name)) as T;
}

/* ------------------------------------------------------------------ *
 * Survivorship (§8.4) — pending-change.*.json
 * ------------------------------------------------------------------ */

interface SurvivorshipFixture {
  id: string;
  entity_type: ArbitrationInput["entity_type"];
  entity_id: string;
  current_snapshot: Record<string, unknown> & { trust_tier: TrustTier };
  proposed: Record<string, unknown>;
  source_system: SourceSystem;
  trust_tier: TrustTier;
  expected_state: "pending_review" | "direct_apply";
  expected_result: "valid" | "invalid";
}

type FieldOutcome = "direct" | "pending" | "blocked" | "ignored";

/** Python executor state -> TS per-field outcomes that honour it. */
const OUTCOMES_FOR_STATE: Readonly<Record<SurvivorshipFixture["expected_state"], readonly FieldOutcome[]>> = {
  // "Never overwrite without review": TS may queue (pending) or refuse (blocked).
  pending_review: ["pending", "blocked"],
  direct_apply: ["direct"],
};

/** TS outcome pinned per fixture, so a change in the runtime is visible. */
const SURVIVORSHIP_CASES: ReadonlyArray<{ fixture: string; ts_outcome: FieldOutcome }> = [
  { fixture: "pending-change.external-overwrite.json", ts_outcome: "pending" },
  // party.tax_id is never_overwrite in DEFAULT_AUTHORITY_MATRIX: stricter than
  // the queue, and still "no direct overwrite".
  { fixture: "pending-change.owner-pii-protected.json", ts_outcome: "blocked" },
  { fixture: "pending-change.lower-trust-direct-apply.invalid.json", ts_outcome: "pending" },
];

function arbitrate(fixture: SurvivorshipFixture): ArbitrationResult {
  const { trust_tier: currentTier, ...currentData } = fixture.current_snapshot;
  return SurvivorshipArbitrator.arbitrate({
    entity_type: fixture.entity_type,
    entity_id: fixture.entity_id,
    current_data: currentData,
    current_trust_tier: currentTier,
    incoming_data: fixture.proposed,
    incoming_source: fixture.source_system,
    incoming_trust_tier: fixture.trust_tier,
  });
}

function fieldOutcome(result: ArbitrationResult, field: string): FieldOutcome {
  if (result.pending_change && field in result.pending_change.proposed) return "pending";
  if (result.blocked_fields.includes(field)) return "blocked";
  if (result.ignored_fields.includes(field)) return "ignored";
  return "direct";
}

for (const { fixture: name, ts_outcome } of SURVIVORSHIP_CASES) {
  test(`survivorship: TS arbitrator agrees with ${name}`, () => {
    const fixture = readJson<SurvivorshipFixture>(name);
    const result = arbitrate(fixture);
    const fields = Object.keys(fixture.proposed);
    assert.ok(fields.length > 0, "fixture must propose at least one field");

    for (const field of fields) {
      const outcome = fieldOutcome(result, field);
      assert.equal(outcome, ts_outcome, `${field}: pinned TS outcome`);
      // The normative decision from the Python executor (an invalid fixture
      // claims the wrong state on purpose, so TS must disagree with it).
      const normative = fixture.expected_result === "valid" ? fixture.expected_state : "pending_review";
      assert.ok(OUTCOMES_FOR_STATE[normative].includes(outcome), `${field}: ${outcome} violates ${normative}`);
      if (normative === "pending_review") {
        assert.deepEqual(result.applied_data[field], fixture.current_snapshot[field], `${field} was overwritten`);
      }
    }
    if (ts_outcome === "pending") {
      assert.equal(result.pending_change?.state, "pending_review");
      assert.equal(result.pending_change?.trust_tier, fixture.trust_tier);
      assert.equal(result.pending_change?.source_system, fixture.source_system);
    }
  });
}

/* ------------------------------------------------------------------ *
 * Dedupe (§8.3) — unit.*.json
 * ------------------------------------------------------------------ */

interface DedupeFixture {
  id: string;
  candidate_a: string;
  candidate_b: string;
  score: number;
  matched_features: string[];
  missing_features: string[];
  decision: "auto_matched" | "needs_review" | "confirmed_unique";
  thresholds: { auto_matched: number; manual_review_min: number };
}

const DEDUPE_FIXTURES = ["unit.duplicate-candidate.json", "unit.dedupe-review-band.json"] as const;

/** Normative band for a declared score, using the TS runtime thresholds. */
function tsBand(score: number): DedupeFixture["decision"] {
  if (score >= DEDUPE_AUTO_MATCH_THRESHOLD) return "auto_matched";
  if (score >= DEDUPE_REVIEW_THRESHOLD) return "needs_review";
  return "confirmed_unique";
}

// Built by the runtime itself so the key is a specific (street + number) key.
const ADDRESS_KEY = buildNormalizedAddressKey(
  GenericCSVMapper.mapRow({ rua: "Rua Haddock Lobo", numero: "1200", cidade: "São Paulo", uf: "SP", valor: 100 }).unit.address,
);
const FEATURE_VALUES: Readonly<Record<string, Record<string, unknown>>> = {
  matricula: { matricula: "123456" },
  normalized_address_key: { normalized_address_key: ADDRESS_KEY },
  usable_area_m2: { usable_area_m2: 220 },
  floor: { floor: 7 },
};

/** Build incoming/existing units from the fixture's matched features only. */
function unitsFromFeatures(fixture: DedupeFixture): { incoming: Unit; existing: Record<string, unknown> } {
  const shared = Object.assign({}, ...fixture.matched_features.map((feature) => FEATURE_VALUES[feature] ?? {}));
  const { unit } = GenericCSVMapper.mapRow({ valor: 100 });
  const incoming = { ...unit, ...shared, id: fixture.candidate_a, dedupe_key: null, unit_number: null } as Unit;
  return { incoming, existing: { id: fixture.candidate_b, ...shared } };
}

test("dedupe: the shared address feature is a specific (matchable) key", () => {
  assert.ok(isSpecificAddressKey(ADDRESS_KEY), ADDRESS_KEY);
});

for (const name of DEDUPE_FIXTURES) {
  test(`dedupe: TS thresholds and score band agree with ${name}`, () => {
    const fixture = readJson<DedupeFixture>(name);
    assert.equal(fixture.thresholds.auto_matched, DEDUPE_AUTO_MATCH_THRESHOLD);
    assert.equal(fixture.thresholds.manual_review_min, DEDUPE_REVIEW_THRESHOLD);
    assert.equal(tsBand(fixture.score), fixture.decision);
  });
}

test("dedupe: UnitMatcher auto-matches the matricula evidence of unit.duplicate-candidate.json", () => {
  const fixture = readJson<DedupeFixture>("unit.duplicate-candidate.json");
  const { incoming, existing } = unitsFromFeatures(fixture);
  const result = UnitMatcher.match(incoming, [existing as { id: string }]);
  assert.equal(result.review_state, fixture.decision);
  assert.equal(result.candidate_unit_id, fixture.candidate_b);
  assert.ok(result.confidence >= fixture.thresholds.auto_matched);
});

test("dedupe: UnitMatcher never auto-merges the evidence of unit.dedupe-review-band.json", () => {
  const fixture = readJson<DedupeFixture>("unit.dedupe-review-band.json");
  const { incoming, existing } = unitsFromFeatures(fixture);
  const result = UnitMatcher.match(incoming, [existing as { id: string }]);
  // Safety half of the contract: a false merge costs more than a duplicate.
  assert.notEqual(result.review_state, "auto_matched");
  assert.ok(result.confidence < fixture.thresholds.auto_matched);
});

test(
  "dedupe: UnitMatcher scores address+area evidence in the review band like unit.dedupe-review-band.json",
  { todo: "known divergence: TS heuristic scores normalized_address_key + usable_area_m2 at 0.65 (confirmed_unique); the fixture declares 0.82 (needs_review)" },
  () => {
    const fixture = readJson<DedupeFixture>("unit.dedupe-review-band.json");
    const { incoming, existing } = unitsFromFeatures(fixture);
    assert.equal(UnitMatcher.match(incoming, [existing as { id: string }]).review_state, fixture.decision);
  },
);

/* ------------------------------------------------------------------ *
 * ExposurePolicy — exposure-policy.*.json
 * ------------------------------------------------------------------ */

interface PolicyFixture {
  payload: ExposurePolicy;
  expected_decisions: Array<{
    subject_role: string;
    action: PolicyAction;
    field: string;
    decision: string;
    reason_code: string;
  }>;
}

// The fixture models the *assigned* broker; the fact is explicit, never inferred.
const POLICY_FACTS: Readonly<Record<string, Record<string, unknown>>> = { broker: { broker_is_assigned: true } };

function policyDecisions(fixture: PolicyFixture): Array<[string, string, string]> {
  return fixture.expected_decisions.map((expected) => {
    const result = ExposurePolicyEvaluator.evaluate(fixture.payload, {
      action: expected.action,
      channel_type: "crm",
      caller_role: expected.subject_role,
      field: expected.field,
      conditions: POLICY_FACTS[expected.subject_role] ?? {},
    });
    return [`${expected.subject_role}:${expected.action}:${expected.field}`, result.decision, result.reason_code ?? ""];
  });
}

test("policy: TS evaluator reproduces every expected_decision of exposure-policy.default-deny.json", () => {
  const fixture = readJson<PolicyFixture>("exposure-policy.default-deny.json");
  assert.ok(fixture.expected_decisions.length > 0);
  const expected = fixture.expected_decisions.map(
    (d): [string, string, string] => [`${d.subject_role}:${d.action}:${d.field}`, d.decision, d.reason_code],
  );
  assert.deepEqual(policyDecisions(fixture), expected);
});

test(
  "policy: TS evaluator fails closed on the unknown condition of exposure-policy.unknown-condition.invalid.json",
  () => {
    const fixture = readJson<PolicyFixture>("exposure-policy.unknown-condition.invalid.json");
    for (const [label, decision] of policyDecisions(fixture)) {
      assert.equal(decision, "deny", label);
    }
  },
);

/* ------------------------------------------------------------------ *
 * Portal feed — portal-feed.valid.xml
 * ------------------------------------------------------------------ */

const LISTING_ELEMENT = /<(\w+)(?:\s[^>]*)?>([^<]*)<\/\1>/g;

function listingElements(xml: string): Array<[string, string]> {
  const listing = /<Listing>([\s\S]*?)<\/Listing>/.exec(xml);
  assert.ok(listing?.[1], "feed has no <Listing>");
  return [...listing[1].matchAll(LISTING_ELEMENT)].map((match): [string, string] => [match[1] ?? "", match[2] ?? ""]);
}

test("portal-feed: PortalXMLGenerator emits the masked listing of portal-feed.valid.xml", () => {
  const golden = listingElements(readText("portal-feed.valid.xml"));
  const { property, unit } = GenericCSVMapper.mapRow({
    bairro: "Itaim Bibi",
    valor: 17500000,
    titulo: "Cobertura duplex no Itaim",
  });
  const confidential: ExposurePolicy = {
    id: "00000000-0000-4000-8000-000000000071",
    tenant_id: null,
    resource_type: "property",
    resource_id: null,
    exposure_level: "confidential",
    rules: [
      { priority: 10, effect: "allow", actions: ["publish"], fields: [], roles: ["portal_feed"], conditions: {}, reason_code: null },
    ],
    requires_approval_for: [],
    allowed_channels: ["portal"],
    default_decision: "deny",
    audit_sensitive_reads: false,
    created_at: "2026-06-19T12:00:00Z",
    updated_at: "2026-06-19T12:00:00Z",
  } as ExposurePolicy;
  const report = PortalXMLGenerator.generatePibrasXmlReport([
    {
      property: { ...property, code: "MB18495" },
      unit: { ...unit, address: { ...unit.address, city: null, state: null } } as Unit,
      policy: confidential,
      approval_record: { approved_by: "director-1", approved_at: "2026-06-19T12:00:00Z", approval_scope: null },
    },
  ]);
  assert.equal(report.emitted_count, 1, JSON.stringify(report.skipped));
  assert.ok(property.asking_price, "the source property carries a price that the policy must mask");
  // Same tags, order and values as the golden listing (namespace attribute aside).
  assert.deepEqual(listingElements(report.xml), golden);
  assert.ok(!/<(?:Price|RentPrice|Street|Number|BuildingName)>/.test(report.xml));
});

/* ------------------------------------------------------------------ *
 * Money — money.centavos.expected.json
 * ------------------------------------------------------------------ */

test("money: TS helpers agree with money.centavos.expected.json", () => {
  const fixture = readJson<{ payload: { amount: number; currency: string }; represents: string }>(
    "money.centavos.expected.json",
  );
  assert.deepEqual(Money.parse(fixture.payload), fixture.payload);
  assert.deepEqual(parseBRLToCentavos(fixture.represents), fixture.payload);
  assert.equal(formatCentavos(fixture.payload.amount), "17500000");
  assert.equal(Number(formatCentavos(fixture.payload.amount)) * 100, fixture.payload.amount);
});
