import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import test from "node:test"

import * as contracts from "../../types/mbras.ts"
import {
  AllowlistStatus,
  AssessmentStatus,
  AutomatedDecisionOutcome,
  DataSubjectRequest,
  DSARPropagationStatus,
  LegacyQualificationStatus,
  LegalBasisType,
  MediaAsset,
  Ownership,
  PropertyPublic,
  SharingEventStatus,
  ConformanceTestCase,
  ExposurePolicy,
  Money,
  AutomatedDecisionRecord,
  DSARPropagation,
  FieldAllowlist,
  LegacyImportQualification,
  LegalBasisAssessment,
  PartnerRelationship,
  ProcessingPurpose,
  SharingEvent,
  type ConformanceTestCase as ConformanceTestCaseValue,
  type ExposurePolicy as ExposurePolicyValue,
  type Money as MoneyValue,
} from "../../types/mbras.ts"

const UUID = "11111111-1111-4111-8111-111111111111"
const TIMESTAMP = "2026-07-10T00:00:00Z"

test("Money parses centavos when currency is canonical", () => {
  // Given: a canonical centavos money payload from the PIBRAS standard.
  const payload = { amount: 1_750_000_000, currency: "BRL" }

  // When: the TypeScript/Zod schema parses the payload.
  const parsed = Money.parse(payload)

  // Then: the observable parsed value preserves centavos and currency.
  const expected = { amount: 1_750_000_000, currency: "BRL" } satisfies MoneyValue
  assert.deepEqual(parsed, expected)
})

test("Money rejects fractional centavos", () => {
  // Given: a money payload with a fractional centavo amount.
  const payload = { amount: 10.5, currency: "BRL" }

  // When/Then: parsing fails because amount must be an integer.
  assert.throws(() => Money.parse(payload))
})

test("ExposurePolicy requires an explicit exposure decision", () => {
  // Given: a payload omitting default_decision and audit_sensitive_reads,
  // both of which the canonical JSON Schema lists as required.
  const payload = {
    id: UUID,
    tenant_id: null,
    resource_type: "listing",
    resource_id: null,
    exposure_level: "restricted",
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  }

  // When/Then: Zod rejects it exactly as the JSON Schema does. Supplying a
  // silent default here would let a payload pass the TypeScript SDK and fail
  // canonical validation, so exposure decisions must always be explicit.
  assert.throws(() => ExposurePolicy.parse(payload))
})

test("ExposurePolicy accepts an explicit deny policy and rejects unknown fields", () => {
  // Given: the same payload with every required exposure field stated.
  const payload = {
    id: UUID,
    tenant_id: null,
    resource_type: "listing",
    resource_id: null,
    exposure_level: "restricted",
    rules: [],
    requires_approval_for: [],
    allowed_channels: [],
    default_decision: "deny",
    audit_sensitive_reads: true,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  } satisfies ExposurePolicyValue

  // When: the schema parses the fully specified policy.
  const parsed = ExposurePolicy.parse(payload)

  // Then: it round-trips unchanged.
  assert.deepEqual(parsed, payload)

  // And: unknown fields are rejected, matching additionalProperties: false.
  assert.throws(() => ExposurePolicy.parse({ ...payload, unexpected_field: "x" }))
})

test("ConformanceTestCase defaults applies_to to an empty list", () => {
  // Given: the minimal conformance case index shape.
  const payload = {
    id: "money.centavos.expected",
    title: "Money is represented in centavos",
    version: "0.2",
    fixture_path: "tests/golden/money.centavos.expected.json",
    expected_result: "valid",
  }

  // When: the TypeScript/Zod schema parses the payload.
  const parsed = ConformanceTestCase.parse(payload)

  // Then: omitted applies_to becomes the deterministic empty list.
  const expected = {
    id: "money.centavos.expected",
    title: "Money is represented in centavos",
    version: "0.2",
    fixture_path: "tests/golden/money.centavos.expected.json",
    expected_result: "valid",
    applies_to: [],
  } satisfies ConformanceTestCaseValue
  assert.deepEqual(parsed, expected)
})

const privacyFixtures = [
  ["processing-purpose.valid.json", ProcessingPurpose],
  ["legal-basis-assessment.valid.json", LegalBasisAssessment],
  ["partner-relationship.active.json", PartnerRelationship],
  ["field-allowlist.active.json", FieldAllowlist],
  ["sharing-event.delivered.json", SharingEvent],
  ["dsar-propagation.fulfilled.json", DSARPropagation],
  ["automated-decision.reviewable.json", AutomatedDecisionRecord],
  ["legacy-import-qualification.approved.json", LegacyImportQualification],
] as const

for (const [fixtureName, contract] of privacyFixtures) {
  test(`privacy operations contract accepts ${fixtureName}`, () => {
    const fixtureUrl = new URL(`../golden/${fixtureName}`, import.meta.url)
    const fixture = JSON.parse(readFileSync(fixtureUrl, "utf8")) as { payload: unknown }
    assert.doesNotThrow(() => contract.parse(fixture.payload))
  })
}

test("FieldAllowlist rejects an empty field selection", () => {
  const fixtureUrl = new URL("../golden/field-allowlist.active.json", import.meta.url)
  const fixture = JSON.parse(readFileSync(fixtureUrl, "utf8")) as { payload: Record<string, unknown> }
  const payload = fixture.payload
  payload["allowed_fields"] = []
  assert.throws(() => FieldAllowlist.parse(payload))
})

test("SharingEvent rejects payload content outside the ledger contract", () => {
  const fixtureUrl = new URL("../golden/sharing-event.delivered.json", import.meta.url)
  const fixture = JSON.parse(readFileSync(fixtureUrl, "utf8")) as { payload: Record<string, unknown> }
  const payload = fixture.payload
  payload["payload"] = { cpf: "must-not-enter-ledger" }
  assert.throws(() => SharingEvent.parse(payload))
})

/* ------------------------------------------------------------------ *
 * Every golden fixture with schema_ref must agree with the Zod mirror
 * ------------------------------------------------------------------ */

type Parser = { safeParse: (value: unknown) => { success: boolean } }
type GoldenEnvelope = {
  schema_ref?: string
  expected_result?: string
  payload?: unknown
  expected_decisions?: unknown
  projection_expectation?: unknown
}

const goldenDir = new URL("../golden/", import.meta.url)
const zodByName = contracts as unknown as Record<string, Parser | undefined>

function readGolden(name: string): GoldenEnvelope {
  return JSON.parse(readFileSync(new URL(name, goldenDir), "utf8")) as GoldenEnvelope
}

function readPayload(name: string): Record<string, unknown> {
  return readGolden(name).payload as Record<string, unknown>
}

const schemaFixtures = readdirSync(goldenDir)
  .filter((name) => name.endsWith(".json") && name !== "conformance-cases.json")
  .map((name) => [name, readGolden(name)] as const)
  .filter(([, envelope]) => typeof envelope.schema_ref === "string")

test("golden fixtures with schema_ref are discovered", () => {
  // Sixteen fixtures carry schema_ref today; a silent drop to zero would make
  // the parametrised tests below vacuous.
  assert.ok(schemaFixtures.length >= 16, `only ${schemaFixtures.length} schema fixtures found`)
})

for (const [fixtureName, envelope] of schemaFixtures) {
  // Fixtures carrying expected_decisions or projection_expectation with
  // expected_result="invalid" test semantic policy/projection failures on a
  // schema-valid payload; pure schema-invalid fixtures omit both keys.
  const expectSchemaValid =
    envelope.expected_result === "valid" ||
    envelope.expected_decisions !== undefined ||
    envelope.projection_expectation !== undefined
  test(`Zod agrees with JSON Schema on ${fixtureName} (schema=${expectSchemaValid ? "valid" : "invalid"})`, () => {
    const definition = (envelope.schema_ref ?? "").replace("#/$defs/", "")
    const parser = zodByName[definition]
    assert.ok(parser, `types/mbras.ts exports no Zod schema named ${definition}`)
    const result = parser.safeParse(envelope.payload)
    assert.equal(result.success, expectSchemaValid)
  })
}

/* ------------------------------------------------------------------ *
 * Domain invariants mirrored from the JSON Schema and the DDL
 * ------------------------------------------------------------------ */

test("Money rejects negative centavos and values beyond the safe-integer range", () => {
  assert.throws(() => Money.parse({ amount: -1, currency: "BRL" }))
  assert.throws(() => Money.parse({ amount: Number.MAX_SAFE_INTEGER + 1, currency: "BRL" }))
  assert.deepEqual(Money.parse({ amount: 0, currency: "BRL" }), { amount: 0, currency: "BRL" })
})

const PROVENANCE = { source_system: "manual", trust_tier: 2, ingested_at: TIMESTAMP }
const AUDIT = { created_at: TIMESTAMP, updated_at: TIMESTAMP, version: 1, record_state: "active" }
const OTHER_UUID = "22222222-2222-4222-8222-222222222222"

function ownership(links: Record<string, string | null>): Record<string, unknown> {
  return { id: UUID, party_id: OTHER_UUID, ...links, provenance: PROVENANCE, audit: AUDIT }
}

test("Ownership enforces unit_id XOR property_id", () => {
  assert.doesNotThrow(() => Ownership.parse(ownership({ unit_id: OTHER_UUID })))
  assert.doesNotThrow(() => Ownership.parse(ownership({ property_id: OTHER_UUID, unit_id: null })))
  assert.throws(() => Ownership.parse(ownership({ unit_id: OTHER_UUID, property_id: OTHER_UUID })))
  assert.throws(() => Ownership.parse(ownership({})))
})

function mediaAsset(scope: string, links: Record<string, string>): Record<string, unknown> {
  return {
    id: UUID,
    scope,
    media_type: "photo",
    media_role: "gallery",
    url: "https://cdn.example.com/a.jpg",
    ...links,
    provenance: PROVENANCE,
    audit: AUDIT,
  }
}

test("MediaAsset carries listing_id and requires the link of its scope", () => {
  const parsed = MediaAsset.parse(mediaAsset("listing", { listing_id: OTHER_UUID }))
  assert.equal(parsed.listing_id, OTHER_UUID)
  assert.throws(() => MediaAsset.parse(mediaAsset("listing", { property_id: OTHER_UUID })))
  assert.throws(() => MediaAsset.parse(mediaAsset("building", {})))
})

test("DataSubjectRequest rejects fulfilled without fulfilled_at and due_at before requested_at", () => {
  const payload = readPayload("data-subject-request.deletion-fulfilled.json")
  assert.throws(() => DataSubjectRequest.parse({ ...payload, fulfilled_at: null }))
  assert.throws(() => DataSubjectRequest.parse({ ...payload, due_at: "2026-06-01T00:00:00Z" }))
})

test("LGPD status rules match the DDL CHECK constraints", () => {
  const event = readPayload("sharing-event.delivered.json")
  assert.throws(() => SharingEvent.parse({ ...event, status: "failed", failure_code: null }))
  assert.doesNotThrow(() => SharingEvent.parse({ ...event, status: "failed", failure_code: "timeout" }))

  const propagation = readPayload("dsar-propagation.fulfilled.json")
  assert.throws(() => DSARPropagation.parse({ ...propagation, fulfilled_at: null }))

  const allowlist = readPayload("field-allowlist.active.json")
  assert.throws(() => FieldAllowlist.parse({ ...allowlist, approved_by: null }))

  const assessment = readPayload("legal-basis-assessment.valid.json")
  assert.throws(() => LegalBasisAssessment.parse({ ...assessment, legal_basis: "legitimate_interest" }))
  assert.doesNotThrow(() =>
    LegalBasisAssessment.parse({ ...assessment, legal_basis: "legitimate_interest", balancing_test_ref: "lia://1" }),
  )

  const wave = readPayload("legacy-import-qualification.approved.json")
  assert.throws(() => LegacyImportQualification.parse({ ...wave, suppression_applied: false }))
})

test("PropertyPublic rejects restricted fields", () => {
  const row = {
    id: UUID, code: null, transaction_type: "sale", property_status: "available", availability: null,
    asking_price_amount: null, asking_price_currency: null, property_type: "apartment",
    usable_area_m2: 220, total_area_m2: null, bedrooms: 3, suites: null, bathrooms: null,
    parking_spaces: null, sun_orientation: null, view_type: null, city: "São Paulo", state: "SP",
    neighborhood_id: null, latitude_approx: -23.58, longitude_approx: -46.68, building_name: null,
    amenities: ["piscina"], updated_at: TIMESTAMP,
  }
  assert.doesNotThrow(() => PropertyPublic.parse(row))
  assert.throws(() => PropertyPublic.parse({ ...row, matricula: "12345" }))
})

/* ------------------------------------------------------------------ *
 * The seven LGPD governance enums are identical to the JSON Schema
 * ------------------------------------------------------------------ */

const jsonSchema = JSON.parse(
  readFileSync(new URL("../../schema/mbras.schema.json", import.meta.url), "utf8"),
) as { $defs: Record<string, { enum?: string[] }> }

const governanceEnums = [
  ["LegalBasisType", LegalBasisType],
  ["AssessmentStatus", AssessmentStatus],
  ["AllowlistStatus", AllowlistStatus],
  ["SharingEventStatus", SharingEventStatus],
  ["DSARPropagationStatus", DSARPropagationStatus],
  ["AutomatedDecisionOutcome", AutomatedDecisionOutcome],
  ["LegacyQualificationStatus", LegacyQualificationStatus],
] as const

for (const [name, zodEnum] of governanceEnums) {
  test(`LGPD enum ${name} matches the JSON Schema value set`, () => {
    const expected = [...(jsonSchema.$defs[name]?.enum ?? [])].sort()
    assert.ok(expected.length > 0, `schema has no enum ${name}`)
    assert.deepEqual([...zodEnum.options].sort(), expected)
  })
}

test("LGPD enums use the reconciled v0.2 vocabulary", () => {
  assert.ok(SharingEventStatus.options.includes("authorized"))
  assert.ok(LegalBasisType.options.includes("judicial_exercise"))
  assert.ok(AssessmentStatus.options.includes("revoked"))
  assert.ok(DSARPropagationStatus.options.includes("not_applicable"))
  assert.ok(AutomatedDecisionOutcome.options.includes("ranked"))
})
