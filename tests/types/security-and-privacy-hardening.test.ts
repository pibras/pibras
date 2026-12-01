/**
 * Eixo E3 — privacidade, ExposurePolicy, DSAR e segurança da API.
 *
 * Cada bloco reproduz um achado do parecer E3 (E3-01..E3-15) e falharia contra
 * o código anterior: allowlist vazia vazando PII, máscara parcial, approval
 * gate restrito a três canais, semântica de prioridade divergente do fixture
 * normativo, corpo HTTP sem limite e ausência de runtime de DSAR/retenção.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import {
  authorize,
  createPibrasApiServer,
  ExposurePolicyEvaluator,
  FeedDispatcher,
  GenericCSVMapper,
  HttpError,
  MAX_JSON_BODY_BYTES,
  parseJsonBody,
  PortalXMLGenerator,
  syncToTwentyCRM,
  TwentyCRMPolicyError,
  TwentyCRMSync,
  UnitMatcher,
} from "../../src/index.ts";
import {
  anonymizePartyRecord,
  computeSubjectRef,
  computeSubjectRefHash,
  createDataSubjectRequest,
  createSensitiveReadAuditEvent,
  evaluateAutomatedDecisionReview,
  evaluateRetention,
  executeAccessExport,
  executePortabilityExport,
  fulfillDeletionRequest,
  markIdentityVerified,
  planDsarPropagation,
  PrivacyValidationError,
  type SubjectSharingEvent,
} from "../../src/privacy/dsar-service.ts";
import type {
  AutomatedDecisionRecord,
  ChannelType,
  ExposurePolicy,
  MediaAsset,
  Owner,
  Party,
  PolicyAction,
  Property,
  RetentionPolicy,
  Unit,
} from "../../types/mbras.ts";
import { SharingEvent } from "../../types/mbras.ts";

const TS ="2026-06-19T12:00:00Z";
const NOW = new Date("2026-07-01T12:00:00Z");
const clock = { now: () => NOW };
const TENANT = "33333333-3333-4333-8333-333333333333";
const PARTY_ID = "55555555-5555-4555-8555-555555555555";
const PARTNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PARTNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PARTNER_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SYNTHETIC_CPF = "111.444.777-35";
const SYNTHETIC_EMAIL = "titular@example.com";

function policy(overrides: Partial<ExposurePolicy> = {}): ExposurePolicy {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    tenant_id: null,
    resource_type: "property",
    resource_id: null,
    exposure_level: "public",
    rules: [{ priority: 0, effect: "allow", actions: ["publish", "read"], fields: [], roles: ["*"], conditions: {}, reason_code: "publish_listing" }],
    requires_approval_for: [],
    allowed_channels: ["*"],
    default_decision: "deny",
    audit_sensitive_reads: true,
    created_at: TS,
    updated_at: TS,
    ...overrides,
  };
}

const provenance = {
  source_system: "kenlo" as const,
  source_record_id: "KENLO-42",
  source_url: "https://example.com/listing/42",
  trust_tier: 4 as const,
  ingested_at: TS,
  ingested_by: null,
  sync_batch_id: null,
  raw_payload_ref: "ingestion://raw-42",
};
const audit = { created_at: TS, updated_at: TS, created_by: null, updated_by: null, version: 1, record_state: "active" as const };

function leakyListing(): { property: Property; unit: Unit } {
  const mapped = GenericCSVMapper.mapRow({
    rua: "Rua Seridó", numero: "100", complemento: "Apto 201", bairro: "Jardim Europa",
    cidade: "São Paulo", uf: "SP", valor: 40000000, matricula: "123.456", titulo: "Cobertura Seridó",
  });
  const property = {
    ...mapped.property,
    min_accepted_price: { amount: 3_500_000_000, currency: "BRL" as const },
    owners: [{ owner_id: PARTY_ID, ownership_pct: 100, owner_role: "owner" as const, is_primary: true }],
    intelligence: { likely_objections: [], selling_arguments: [], demand_notes: "comprador já identificado" },
    commission_rate: 0.06,
    internal_notes: "proprietário aceita 10% abaixo",
  } as Property;
  const unit: Unit = {
    ...mapped.unit,
    address: {
      ...(mapped.unit.address ?? { country: "BR" }),
      postal_code: "01449-000",
      latitude: -23.583456,
      longitude: -46.681234,
      geo_precision: "exact",
      formatted: "Rua Seridó, 100, Apto 201 - Jardim Europa, São Paulo - SP, 01449-000",
    },
  };
  return { property, unit };
}

function media(overrides: Partial<MediaAsset>): MediaAsset {
  return {
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", scope: "property", media_type: "photo", media_role: "gallery",
    url: "https://cdn.example.com/a.jpg", storage_key: "property/x/a.jpg", is_cover: false, ai_tags: [],
    media_rights: "owned", visibility: "public", checksum: "abc", provenance, audit, ...overrides,
  };
}

const APPROVAL = { approved_by: "director-1", approved_at: TS, approval_scope: null };

/* ------------------------------------------------------------------ *
 * E3-03 — paridade com o fixture normativo, executada contra o TS
 * ------------------------------------------------------------------ */

interface GoldenDecision {
  subject_role: string;
  action: PolicyAction;
  field: string;
  decision: string;
  reason_code: string;
}
const golden = JSON.parse(
  readFileSync(new URL("../golden/exposure-policy.default-deny.json", import.meta.url), "utf8"),
) as { payload: ExposurePolicy; expected_decisions: GoldenDecision[] };

// O fixture descreve o "broker responsável" (docs/exposure-policy.md, casos mínimos):
// o fato de atribuição é fornecido explicitamente, nunca inferido do papel.
const GOLDEN_FACTS: Readonly<Record<string, Record<string, unknown>>> = { broker: { broker_is_assigned: true } };

test("E3-03: ExposurePolicyEvaluator reproduces all 5 golden expected_decisions", () => {
  assert.equal(golden.expected_decisions.length, 5);
  for (const expected of golden.expected_decisions) {
    const result = ExposurePolicyEvaluator.evaluate(golden.payload, {
      action: expected.action,
      channel_type: "crm",
      caller_role: expected.subject_role,
      field: expected.field,
      conditions: GOLDEN_FACTS[expected.subject_role] ?? {},
    });
    const label = `${expected.subject_role}:${expected.action}:${expected.field}`;
    assert.equal(result.decision, expected.decision, `${label} decision`);
    assert.equal(result.reason_code, expected.reason_code, `${label} reason_code`);
    assert.equal(result.applied_rule_ids.length > 0, expected.reason_code !== "default_decision", `${label} applied_rule_ids`);
  }
});

test("E3-03: priority 10 allow beats priority 0 deny and reports the applied rule id", () => {
  const result = ExposurePolicyEvaluator.evaluate(golden.payload, {
    action: "read", channel_type: "crm", caller_role: "director", field: "owner.tax_id",
  });
  assert.equal(result.decision, "allow");
  assert.deepEqual(result.applied_rule_ids, ["rules[2]"]);
});

test("E3-03: conditions fail closed for unassigned brokers and unknown condition keys", () => {
  const base = { action: "read" as const, channel_type: "crm" as const, caller_role: "broker", field: "address.street" };
  for (const conditions of [undefined, {}, { broker_is_assigned: false }, { broker_is_assigned: "true" }]) {
    const result = ExposurePolicyEvaluator.evaluate(golden.payload, { ...base, conditions });
    assert.equal(result.decision, "deny", `conditions=${JSON.stringify(conditions)}`);
    assert.equal(result.reason_code, "default_decision");
  }
  const unknownKey = policy({
    allowed_channels: ["crm"],
    rules: [{ priority: 0, effect: "allow", actions: ["read"], fields: [], roles: [], conditions: { tenant_is_vip: true }, reason_code: "vip" }],
  });
  const denied = ExposurePolicyEvaluator.evaluate(unknownKey, { action: "read", channel_type: "crm", caller_role: "broker", conditions: {} });
  assert.equal(denied.decision, "deny");
});

test("E3-03: tie-break is deny > needs_approval > mask > allow", () => {
  const tie = policy({
    rules: [
      { priority: 5, effect: "allow", actions: ["publish"], fields: [], roles: [], conditions: {}, reason_code: "allow_5" },
      { priority: 5, effect: "deny", actions: ["publish"], fields: [], roles: [], conditions: {}, reason_code: "deny_5" },
    ],
    requires_approval_for: ["publish"],
  });
  const tied = ExposurePolicyEvaluator.evaluate(tie, { action: "publish", channel_type: "portal", caller_role: "x" });
  assert.equal(tied.decision, "deny");
  assert.equal(tied.reason_code, "deny_5");

  const approval = ExposurePolicyEvaluator.evaluate(policy({ exposure_level: "restricted", requires_approval_for: ["publish"] }), {
    action: "publish", channel_type: "portal", caller_role: "x",
  });
  assert.equal(approval.decision, "needs_approval");
  assert.equal(approval.reason_code, "action_requires_approval");

  const masked = ExposurePolicyEvaluator.evaluate(policy({ exposure_level: "restricted" }), { action: "publish", channel_type: "portal", caller_role: "x" });
  assert.equal(masked.decision, "mask");
  assert.equal(masked.reason_code, "exposure_level_mask");
});

test("E3-03: golden policy is denied on a channel outside allowed_channels", () => {
  const result = ExposurePolicyEvaluator.evaluate(golden.payload, { action: "read", channel_type: "website", caller_role: "director", field: "owner.tax_id" });
  assert.equal(result.decision, "deny");
  assert.equal(result.reason_code, "channel_not_allowed");
});

/* ------------------------------------------------------------------ *
 * E3-01 — allowlist vazia e canais vazios falham fechado
 * ------------------------------------------------------------------ */

const SENSITIVE_PROPERTY_KEYS = ["min_accepted_price", "owners", "brokers", "intelligence", "provenance", "audit", "commission_rate", "internal_notes"];
const SENSITIVE_UNIT_KEYS = ["matricula", "dedupe_key", "normalized_address_key", "provenance", "audit"];

test("E3-01: allow rule without fields never projects sensitive fields to an external channel", () => {
  const { property, unit } = leakyListing();
  const projection = ExposurePolicyEvaluator.projectForChannel({
    property, unit, policy: policy(), context: { action: "publish", channel_type: "portal", caller_role: "portal_feed" },
  });
  assert.ok(projection);
  for (const key of SENSITIVE_PROPERTY_KEYS) assert.ok(!(key in projection.property), `property.${key} leaked`);
  for (const key of SENSITIVE_UNIT_KEYS) assert.ok(!(key in (projection.unit ?? {})), `unit.${key} leaked`);
  assert.equal(projection.property.headline, "Cobertura Seridó");
  assert.deepEqual(projection.property.asking_price, { amount: 4_000_000_000, currency: "BRL" });
});

test("E3-01: explicit allowlist cannot re-admit floor fields on external channels, only internally", () => {
  const { property } = leakyListing();
  const leakyAllow = policy({
    rules: [{ priority: 0, effect: "allow", actions: ["publish"], fields: ["headline", "min_accepted_price", "owners"], roles: [], conditions: {}, reason_code: null }],
  });
  const external = ExposurePolicyEvaluator.projectForChannel({ property, policy: leakyAllow, context: { action: "publish", channel_type: "portal", caller_role: "x" } });
  assert.deepEqual(Object.keys(external?.property ?? {}).sort(), ["headline", "id"]);
  const internal = ExposurePolicyEvaluator.projectForChannel({ property, policy: leakyAllow, context: { action: "publish", channel_type: "crm", caller_role: "x" } });
  assert.ok(internal?.property.min_accepted_price, "internal CRM keeps the explicitly allowed field");
});

test("E3-01: empty allowed_channels denies external channels unless exposure is public", () => {
  const { property } = leakyListing();
  for (const exposure_level of ["restricted", "confidential", "off_market"] as const) {
    const result = ExposurePolicyEvaluator.evaluate(policy({ exposure_level, allowed_channels: [] }), {
      action: "publish", channel_type: "landing_page", caller_role: "x",
    });
    assert.equal(result.decision, "deny", exposure_level);
    assert.equal(result.reason_code, "allowed_channels_undeclared");
  }
  const crm = ExposurePolicyEvaluator.evaluate(policy({ exposure_level: "confidential", allowed_channels: [] }), { action: "read", channel_type: "crm", caller_role: "x" });
  assert.equal(crm.decision, "allow");
  const publicSite = ExposurePolicyEvaluator.projectForChannel({ property, policy: policy({ allowed_channels: [] }), context: { action: "publish", channel_type: "website", caller_role: "x" } });
  assert.equal(publicSite?.evaluation.decision, "allow");
});

/* ------------------------------------------------------------------ *
 * E3-02 — máscara completa, gate e mídia em todo canal externo
 * ------------------------------------------------------------------ */

test("E3-02: restricted masking removes number, CEP and rounds coordinates, rebuilding formatted", () => {
  const { property, unit } = leakyListing();
  const projection = ExposurePolicyEvaluator.projectForChannel({
    property, unit, policy: policy({ exposure_level: "restricted" }), context: { action: "publish", channel_type: "website", caller_role: "x" },
  });
  const address = projection?.unit?.address;
  assert.equal(projection?.evaluation.decision, "mask");
  assert.equal(address?.street, "Rua Seridó");
  assert.equal(address?.number, null);
  assert.equal(address?.complement, null);
  assert.equal(address?.postal_code, null);
  assert.equal(address?.latitude, -23.58);
  assert.equal(address?.longitude, -46.68);
  assert.equal(address?.geo_precision, "approximate");
  assert.ok(!address?.formatted?.includes("100"), `formatted leaks the number: ${address?.formatted}`);
  assert.ok(!address?.formatted?.includes("01449"), "formatted leaks the CEP");
  assert.ok(!("dedupe_key" in (projection?.unit ?? {})));
});

test("E3-02: confidential masking hides street, coordinates and price on any external channel", () => {
  const { property, unit } = leakyListing();
  const projection = ExposurePolicyEvaluator.projectForChannel({
    property, unit, policy: policy({ exposure_level: "confidential" }), approval_record: APPROVAL,
    context: { action: "publish", channel_type: "landing_page", caller_role: "x" },
  });
  const address = projection?.unit?.address;
  assert.equal(projection?.evaluation.decision, "mask");
  assert.equal(address?.street, null);
  assert.equal(address?.latitude, null);
  assert.equal(address?.longitude, null);
  assert.ok(!address?.formatted?.includes("Seridó"), "formatted leaks the street");
  assert.equal(projection?.property.asking_price, undefined);
});

test("E3-02: approval gate covers every non-internal channel", () => {
  const { property, unit } = leakyListing();
  const channels: ChannelType[] = ["website", "portal", "paid_ad", "landing_page", "whatsapp", "email", "broker_network", "off_market_pdf"];
  for (const channel_type of channels) {
    const projection = ExposurePolicyEvaluator.projectForChannel({
      property, unit, policy: policy({ exposure_level: "off_market" }), context: { action: "publish", channel_type, caller_role: "x" },
    });
    assert.equal(projection?.evaluation.decision, "deny", channel_type);
    assert.equal(projection?.evaluation.reason_code, "approval_record_missing", channel_type);
    assert.ok(projection?.evaluation.reasons[0]?.includes("Ultra-luxury gate"));
    assert.deepEqual(projection?.property, {});
  }
});

test("E3-02/E3-04: approval_scope must cover the channel and approved_at must be a real past timestamp", () => {
  const { property } = leakyListing();
  const confidential = policy({ exposure_level: "confidential" });
  const project = (approval_record: typeof APPROVAL | { approved_by: string; approved_at: string; approval_scope: string | null }, channel_type: ChannelType) =>
    ExposurePolicyEvaluator.projectForChannel({ property, policy: confidential, approval_record, context: { action: "publish", channel_type, caller_role: "x" } });

  const mismatch = project({ ...APPROVAL, approval_scope: "portal_publication" }, "landing_page");
  assert.equal(mismatch?.evaluation.reason_code, "approval_scope_mismatch");
  assert.notEqual(project({ ...APPROVAL, approval_scope: "portal_publication" }, "portal")?.evaluation.decision, "deny");
  assert.equal(project({ ...APPROVAL, approved_at: "not-a-date" }, "portal")?.evaluation.reason_code, "approval_record_invalid");
  assert.equal(project({ ...APPROVAL, approved_at: "2999-01-01T00:00:00Z" }, "portal")?.evaluation.reason_code, "approval_record_invalid");
});

test("E3-02: external media requires public visibility, proven rights, https and no documents", () => {
  const { property } = leakyListing();
  const assets = [
    media({ id: "d0000000-0000-4000-8000-000000000001" }),
    media({ id: "d0000000-0000-4000-8000-000000000002", media_rights: "restricted" }),
    media({ id: "d0000000-0000-4000-8000-000000000003", visibility: "restricted" }),
    media({ id: "d0000000-0000-4000-8000-000000000004", visibility: "confidential" }),
    media({ id: "d0000000-0000-4000-8000-000000000005", media_type: "document" }),
    media({ id: "d0000000-0000-4000-8000-000000000006", url: "http://cdn.example.com/b.jpg" }),
  ];
  const paidAd = ExposurePolicyEvaluator.projectForChannel({ property, media_assets: assets, policy: policy(), context: { action: "publish", channel_type: "paid_ad", caller_role: "x" } });
  assert.deepEqual(paidAd?.media_assets.map((m) => m.id), ["d0000000-0000-4000-8000-000000000001"]);
  assert.ok(!("storage_key" in (paidAd?.media_assets[0] ?? {})), "storage_key is internal");
  assert.ok(!("provenance" in (paidAd?.media_assets[0] ?? {})), "provenance is internal");
  const crm = ExposurePolicyEvaluator.projectForChannel({ property, media_assets: assets, policy: policy(), context: { action: "publish", channel_type: "crm", caller_role: "x" } });
  assert.equal(crm?.media_assets.length, assets.length);
});

test("E3-02: projection never mutates the caller's entities", () => {
  const { property, unit } = leakyListing();
  const before = JSON.stringify({ property, unit });
  ExposurePolicyEvaluator.projectForChannel({ property, unit, policy: policy({ exposure_level: "confidential" }), approval_record: APPROVAL, context: { action: "publish", channel_type: "portal", caller_role: "x" } });
  assert.equal(JSON.stringify({ property, unit }), before);
});

/* ------------------------------------------------------------------ *
 * E3-10 / E3-11 — corpo HTTP, autenticação e erros
 * ------------------------------------------------------------------ */

function fakeRequest(chunks: Buffer[], headers: Record<string, string> = {}): IncomingMessage {
  const stream = Object.assign(new PassThrough(), { headers });
  setImmediate(() => {
    for (const chunk of chunks) stream.write(chunk);
    stream.end();
  });
  return stream as unknown as IncomingMessage;
}

async function rejectsWith(promise: Promise<unknown>, status: number, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof HttpError && error.status === status && error.code === code);
}

test("E3-11: parseJsonBody decodes multibyte UTF-8 split across chunks", async () => {
  const bytes = Buffer.from(JSON.stringify({ headline: "Cobertura ação €" }), "utf8");
  const split = bytes.indexOf(0xc3) + 1; // no meio do "ç"
  const body = await parseJsonBody<{ headline: string }>(fakeRequest([bytes.subarray(0, split), bytes.subarray(split)]));
  assert.equal(body.headline, "Cobertura ação €");
});

test("E3-10: parseJsonBody enforces the 1 MiB limit with 413", async () => {
  assert.equal(MAX_JSON_BODY_BYTES, 1_048_576);
  const chunk = Buffer.alloc(600_000, 0x20);
  await rejectsWith(parseJsonBody(fakeRequest([chunk, chunk])), 413, "PAYLOAD_TOO_LARGE");
  await rejectsWith(parseJsonBody(fakeRequest([], { "content-length": String(MAX_JSON_BODY_BYTES + 1) })), 413, "PAYLOAD_TOO_LARGE");
});

test("E3-11: parseJsonBody answers 400 for empty and malformed bodies", async () => {
  await rejectsWith(parseJsonBody(fakeRequest([])), 400, "EMPTY_BODY");
  await rejectsWith(parseJsonBody(fakeRequest([Buffer.from("{\"a\":")])), 400, "MALFORMED_JSON");
});

test("E3-11: authorize compares UTF-8 bytes and never throws on multibyte tokens", () => {
  const previous = process.env["PIBRAS_API_TOKEN"];
  process.env["PIBRAS_API_TOKEN"] = "tokén-seguro";
  try {
    // 12 unidades UTF-16 nos dois tokens, mas 12 vs 13 bytes: antes lançava RangeError (500).
    assert.equal("token-seguro".length, "tokén-seguro".length);
    const sameUtf16Length = authorize({ headers: { authorization: "Bearer token-seguro" } } as never);
    assert.equal(sameUtf16Length.ok === false && sameUtf16Length.status, 403);
    assert.equal(authorize({ headers: { authorization: "Bearer tokén-seguro" } } as never).ok, true);
  } finally {
    if (previous === undefined) delete process.env["PIBRAS_API_TOKEN"];
    else process.env["PIBRAS_API_TOKEN"] = previous;
  }
});

const TOKEN = "hardening-test-token";

test("E3-04/E3-10/E3-11: API validates input, sanitizes 500 and limits body size", async (t) => {
  process.env["PIBRAS_API_TOKEN"] = TOKEN;
  const server = createPibrasApiServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const post = (path: string, body: string) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body });

  try {
    const cases: Array<[string, string]> = [
      ["/api/v1/ingest/raw", "{not json"],
      ["/api/v1/ingest/raw", ""],
      ["/api/v1/ingest/raw", "[]"],
      ["/api/v1/ingest/kenlo", "{}"],
      ["/api/v1/ingest/zap-xml", JSON.stringify({ xml_item: "" })],
      ["/api/v1/feeds/portal", JSON.stringify({ format: "pibras" })],
      ["/api/v1/feeds/portal", JSON.stringify({ items: [{ property: { id: "p" }, policy: { exposure_level: "public" } }] })],
      ["/api/v1/feeds/portal", JSON.stringify({ items: [{ property: { id: "p" }, unit: { id: "u", usable_area_m2: "</LivingArea><Injected/>" }, policy: policy() }] })],
      ["/api/v1/policy/project", JSON.stringify({ property: { id: "p" }, policy: policy(), channel_type: "fax", caller_role: "x" })],
      ["/api/v1/policy/project", JSON.stringify({ property: { id: "p" }, policy: policy(), channel_type: "portal", caller_role: "" })],
      ["/api/v1/survivorship/arbitrate", JSON.stringify({ entity_type: "property", incoming_data: {} })],
    ];
    for (const [path, body] of cases) {
      const res = await post(path, body);
      assert.equal(res.status, 400, `${path} ${body.slice(0, 60)}`);
      const json = (await res.json()) as { success: boolean };
      assert.equal(json.success, false);
    }

    const { property, unit } = leakyListing();
    const projected = await post("/api/v1/policy/project", JSON.stringify({ property, unit, policy: policy(), channel_type: "portal", caller_role: "portal_feed" }));
    assert.equal(projected.status, 200);
    const data = ((await projected.json()) as { data: { property: Record<string, unknown>; unit: Record<string, unknown> } }).data;
    for (const key of SENSITIVE_PROPERTY_KEYS) assert.ok(!(key in data.property), `API leaked property.${key}`);
    for (const key of SENSITIVE_UNIT_KEYS) assert.ok(!(key in data.unit), `API leaked unit.${key}`);

    t.mock.method(console, "error", () => undefined);
    t.mock.method(UnitMatcher, "match", () => {
      throw new Error("secret-internal-detail at /srv/db");
    });
    const crashed = await post("/api/v1/dedupe/match", JSON.stringify({ incoming_unit: unit, existing_inventory: [] }));
    assert.equal(crashed.status, 500);
    const crashBody = await crashed.text();
    assert.ok(!crashBody.includes("secret-internal-detail"), "500 must not leak error.message");
    assert.match(crashBody, /"error_id"/);

    const oversized = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, method: "POST", path: "/api/v1/ingest/raw", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "Content-Length": String(MAX_JSON_BODY_BYTES + 1) } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
          req.destroy();
        },
      );
      req.on("error", reject);
      req.flushHeaders();
    });
    assert.equal(oversized, 413);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/* ------------------------------------------------------------------ *
 * E3-06 — runtime de DSAR, propagação, anonimização e retenção
 * ------------------------------------------------------------------ */

function deletionRequest() {
  return createDataSubjectRequest(
    { tenant_id: TENANT, party_id: PARTY_ID, request_type: "deletion", requested_at: TS, processing_purpose: "portfolio_management" },
    clock,
  );
}

test("E3-06: createDataSubjectRequest enforces the 15-day LGPD deadline", () => {
  const request = deletionRequest();
  assert.equal(request.status, "received");
  assert.equal(request.due_at, "2026-07-04T12:00:00.000Z");
  const invalid = (overrides: Record<string, unknown>, code: string) =>
    assert.throws(
      () => createDataSubjectRequest({ tenant_id: TENANT, party_id: PARTY_ID, request_type: "deletion", requested_at: TS, ...overrides }, clock),
      (error: unknown) => error instanceof PrivacyValidationError && error.code === code,
    );
  invalid({ due_at: "2026-07-05T12:00:00Z" }, "due_at_exceeds_lgpd_deadline");
  invalid({ due_at: "2026-06-18T12:00:00Z" }, "due_at_not_after_request");
  invalid({ requested_at: "2026-08-01T00:00:00Z" }, "requested_at_in_future");
  invalid({ requested_at: "ontem" }, "invalid_timestamp");
  invalid({ party_id: null }, "subject_not_identified");
  invalid({ tenant_id: "not-a-uuid" }, "schema_violation");
});

test("E3-06: planDsarPropagation targets every partner that received the subject's data", () => {
  const pepper = "pepper-for-tests-only-0123456789";
  const subject = computeSubjectRefHash(TENANT, SYNTHETIC_CPF, pepper);
  assert.equal(subject, computeSubjectRefHash(TENANT, ` ${SYNTHETIC_CPF} `, pepper));
  assert.notEqual(subject, computeSubjectRefHash(TENANT, SYNTHETIC_CPF, `${pepper}x`));
  assert.throws(() => computeSubjectRefHash(TENANT, SYNTHETIC_CPF, "short"), PrivacyValidationError);

  const event = (id: string, partner: string, overrides: Partial<SubjectSharingEvent> = {}): SubjectSharingEvent => ({
    id, tenant_id: TENANT, partner_relationship_id: partner, processing_purpose_id: PARTY_ID, legal_basis_assessment_id: PARTY_ID,
    field_allowlist_id: PARTY_ID, field_allowlist_version: 1, shared_fields: ["lead.id"], record_count: 1, payload_digest: "sha256:x",
    status: "delivered", correlation_id: "c", occurred_at: TS, failure_code: null, subject_ref_hash: subject, ...overrides,
  });
  const events = [
    event("e0000000-0000-4000-8000-000000000001", PARTNER_A),
    event("e0000000-0000-4000-8000-000000000002", PARTNER_A),
    event("e0000000-0000-4000-8000-000000000003", PARTNER_B, { status: "blocked" }),
    event("e0000000-0000-4000-8000-000000000004", PARTNER_B, { tenant_id: PARTY_ID }),
    event("e0000000-0000-4000-8000-000000000005", PARTNER_B, { subject_ref_hash: "other-subject" }),
    event("e0000000-0000-4000-8000-000000000006", PARTNER_C, { subject_ref_hash: null }),
  ];

  const pending = deletionRequest();
  assert.throws(
    () => planDsarPropagation({ request: pending, subject_ref_hash: subject, sharing_events: events }, clock),
    (error: unknown) => error instanceof PrivacyValidationError && error.code === "identity_not_verified",
  );

  const request = markIdentityVerified(pending);
  const plan = planDsarPropagation({ request, subject_ref_hash: subject, sharing_events: events, partner_relationship_ids: [PARTNER_C] }, clock);
  assert.equal(plan.action, "delete");
  assert.deepEqual(plan.propagations.map((p) => p.partner_relationship_id), [PARTNER_A, PARTNER_C]);
  assert.deepEqual(plan.matched_sharing_event_ids.sort(), [
    "e0000000-0000-4000-8000-000000000001", "e0000000-0000-4000-8000-000000000002", "e0000000-0000-4000-8000-000000000006",
  ]);
  for (const propagation of plan.propagations) {
    assert.equal(propagation.status, "pending");
    assert.equal(propagation.data_subject_request_id, request.id);
    assert.equal(propagation.due_at, request.due_at);
  }

  const access = markIdentityVerified(createDataSubjectRequest({ tenant_id: TENANT, party_id: PARTY_ID, request_type: "access", requested_at: TS }, clock));
  assert.deepEqual(planDsarPropagation({ request: access, subject_ref_hash: subject, sharing_events: events }, clock).propagations, []);
});

function party(): Party {
  return {
    id: PARTY_ID, tenant_id: TENANT, party_type: "individual", name: "Maria Exemplo", legal_name: "Maria Exemplo da Silva",
    tax_id: SYNTHETIC_CPF, email: SYNTHETIC_EMAIL, phone: "+55 11 90000-0000", whatsapp: "+55 11 90000-0000",
    address: { street: "Rua Exemplo", number: "1", country: "BR" }, legal_basis: "contract", processing_purpose: "portfolio_management",
    retention_policy_id: null, data_subject_request_ids: [], provenance, audit,
  };
}

test("E3-06: anonymizePartyRecord removes PII and keeps evidence free of personal values", () => {
  const original = party();
  const { record, evidence, audit_event } = anonymizePartyRecord(original, { actor: "dpo@tenant", data_subject_request_id: PARTNER_A }, clock);
  assert.equal(record.name, "Titular anonimizado");
  for (const key of ["legal_name", "tax_id", "email", "phone", "whatsapp"] as const) assert.equal(record[key], null, key);
  assert.ok(!("address" in record));
  assert.equal(record.provenance.source_record_id, null);
  assert.equal(record.provenance.raw_payload_ref, null);
  assert.equal(record.audit.version, 2);
  assert.deepEqual(record.data_subject_request_ids, [PARTNER_A]);
  assert.equal(record.legal_basis, "contract", "non-personal governance fields survive");
  assert.ok(evidence.cleared_fields.includes("tax_id") && evidence.cleared_fields.includes("address"));
  const trail = JSON.stringify({ evidence, audit_event });
  for (const pii of [SYNTHETIC_CPF, SYNTHETIC_EMAIL, "Maria", "Rua Exemplo", "KENLO-42"]) assert.ok(!trail.includes(pii), `evidence leaks ${pii}`);
  assert.equal(original.tax_id, SYNTHETIC_CPF, "input is not mutated");

  const owner: Owner = {
    id: PARTNER_B, owner_type: "individual", name: "João Exemplo", tax_id: SYNTHETIC_CPF, email: SYNTHETIC_EMAIL,
    marketing_consent: true, notes: "prefere contato à noite", provenance, audit,
  };
  const anonymizedOwner = anonymizePartyRecord(owner, { actor: "dpo@tenant" }, clock).record;
  assert.equal(anonymizedOwner.marketing_consent, false);
  assert.equal(anonymizedOwner.notes, null);
  assert.equal(anonymizedOwner.tax_id, null);
});

test("E3-06: fulfillDeletionRequest marks the DSAR fulfilled with proof and rejects unsafe calls", () => {
  const request = markIdentityVerified(deletionRequest());
  const done = fulfillDeletionRequest({ request, records: [party()], actor: "dpo@tenant" }, clock);
  assert.equal(done.request.status, "fulfilled");
  assert.equal(done.request.fulfilled_at, NOW.toISOString());
  assert.equal(done.request.resolution_action, "anonymize");
  assert.equal(done.request.audit_log_ref, `auditlog:dsar:${request.id}`);
  assert.deepEqual(done.request.affected_record_ids, [PARTY_ID]);
  assert.equal(done.anonymized_records[0]?.tax_id, null);
  assert.equal(done.audit_events.length, 1);
  assert.equal(done.fulfilled_late, false);

  const late = fulfillDeletionRequest({ request, records: [party()], actor: "dpo@tenant", resolution_action: "delete" }, { now: () => new Date("2026-07-10T00:00:00Z") });
  assert.deepEqual(late.deleted_record_ids, [PARTY_ID]);
  assert.equal(late.audit_events[0]?.change_type, "delete");
  assert.equal(late.fulfilled_late, true);

  const code = (fn: () => unknown, expected: string) =>
    assert.throws(fn, (error: unknown) => error instanceof PrivacyValidationError && error.code === expected);
  code(() => fulfillDeletionRequest({ request, records: [{ ...party(), id: PARTNER_C }], actor: "dpo" }, clock), "record_not_linked_to_request");
  code(() => fulfillDeletionRequest({ request: deletionRequest(), records: [party()], actor: "dpo" }, clock), "identity_not_verified");
  code(() => fulfillDeletionRequest({ request: done.request, records: [party()], actor: "dpo" }, clock), "request_not_actionable");
  code(() => fulfillDeletionRequest({ request: { ...request, request_type: "access" }, records: [], actor: "dpo" }, clock), "not_a_deletion_request");
  code(() => fulfillDeletionRequest({ request, records: [party()], actor: " " }, clock), "missing_field");
});

const retentionPolicy: RetentionPolicy = {
  id: "88888888-8888-4888-8888-888888888888", tenant_id: TENANT, name: "Retenção de dados de titular — 5 anos",
  legal_basis: "legal_obligation", processing_purpose: "portfolio_management", retention_period_days: 1825,
  action_on_expiry: "anonymize", applies_to: ["party.tax_id", "party.phone", "document"], created_at: TS, updated_at: TS,
};

test("E3-06: evaluateRetention selects expired records, honours legal_hold and scope", () => {
  const expired = "2020-01-01T00:00:00Z";
  const result = evaluateRetention(retentionPolicy, [
    { id: "r1", entity_type: "party", retention_started_at: expired },
    { id: "r2", entity_type: "party", retention_started_at: expired, legal_hold: true },
    { id: "r3", entity_type: "party", retention_started_at: "2026-01-01T00:00:00Z" },
    { id: "r4", entity_type: "document", retention_started_at: expired },
    { id: "r5", entity_type: "listing", retention_started_at: expired },
    { id: "r6", entity_type: "party", retention_started_at: expired, tenant_id: PARTY_ID },
    { id: "r7", entity_type: "party", retention_started_at: "sem data" },
  ], clock);
  const outcome = Object.fromEntries(result.decisions.map((d) => [d.record_id, d.outcome]));
  assert.deepEqual(outcome, { r1: "eligible", r2: "legal_hold", r3: "retained", r4: "eligible", r5: "not_applicable", r6: "not_applicable", r7: "review_required" });
  assert.deepEqual(result.eligible.map((d) => [d.record_id, d.action, d.fields]), [["r1", "anonymize", ["tax_id", "phone"]], ["r4", "anonymize", []]]);
  assert.throws(() => evaluateRetention({ ...retentionPolicy, legal_basis: null }, [], clock), PrivacyValidationError);
});

test("E3-06: evaluateAutomatedDecisionReview guarantees review for material decisions", () => {
  const record = JSON.parse(readFileSync(new URL("../golden/automated-decision.reviewable.json", import.meta.url), "utf8")).payload as AutomatedDecisionRecord;
  const ok = evaluateAutomatedDecisionReview({ record, material_effect: true, review_available: true });
  assert.equal(ok.review_available, true);
  assert.equal(ok.compliant, true);

  const forced = evaluateAutomatedDecisionReview({ record, material_effect: true, review_available: false });
  assert.equal(forced.review_available, true, "material effect always exposes review");
  assert.equal(forced.compliant, false);
  assert.ok(forced.violations.includes("review_unavailable_for_material_decision"));

  const broken = evaluateAutomatedDecisionReview({
    record: { ...record, review_status: "completed", review_request_ref: null, explanation_ref: null, reviewed_at: null },
    material_effect: true,
  });
  assert.deepEqual(broken.violations.sort(), ["explanation_ref_missing", "review_request_ref_missing", "reviewed_at_missing"]);
  assert.equal(evaluateAutomatedDecisionReview({ record, material_effect: false }).review_required, false);
});

test("E3-06: createSensitiveReadAuditEvent audits reads without copying the value", () => {
  const event = createSensitiveReadAuditEvent(
    { policy: { audit_sensitive_reads: true }, entity_type: "owner", entity_id: PARTY_ID, field: "tax_id", actor: "broker-7" },
    clock,
  );
  assert.ok(event);
  assert.equal(event.change_type, "read");
  assert.equal(event.old_value, null);
  assert.equal(event.new_value, null);
  assert.equal(event.occurred_at, NOW.toISOString());
  assert.equal(createSensitiveReadAuditEvent({ policy: { audit_sensitive_reads: false }, entity_type: "owner", entity_id: PARTY_ID, field: "tax_id", actor: "broker-7" }), null);
  assert.throws(
    () => createSensitiveReadAuditEvent({ policy: { audit_sensitive_reads: true }, entity_type: "owner", entity_id: PARTY_ID, field: "tax_id", actor: "" }),
    PrivacyValidationError,
  );
});

/* ------------------------------------------------------------------ *
 * R3-01 — price_display / address_display do Listing e coordenada pública
 * ------------------------------------------------------------------ */

const portal = { action: "publish" as const, channel_type: "portal" as const, caller_role: "portal_feed" };

test("R3-01: listing price_display and address_display drive the projection even at public level", () => {
  const { property, unit } = leakyListing();
  const project = (listing: Parameters<typeof ExposurePolicyEvaluator.projectForChannel>[0]["listing"]) =>
    ExposurePolicyEvaluator.projectForChannel({ property, unit, policy: policy(), listing, context: portal });

  const onRequest = project({ price_display: "on_request", address_display: "full" });
  assert.equal(onRequest?.property.asking_price, undefined);
  assert.equal(onRequest?.evaluation.decision, "mask");
  assert.equal(onRequest?.evaluation.reason_code, "listing_display_mask");
  assert.ok(onRequest?.evaluation.masked_fields.includes("rent_price"));
  assert.equal(onRequest?.unit?.address?.number, "100");
  assert.equal(onRequest?.unit?.address?.latitude, -23.583456, "explicit full keeps the exact coordinate");
  assert.equal(project({ price_display: "hidden" })?.property.asking_price, undefined);

  const approximate = project({ price_display: "visible", address_display: "approximate" });
  const near = approximate?.unit?.address;
  assert.deepEqual(approximate?.property.asking_price, { amount: 4_000_000_000, currency: "BRL" });
  assert.equal(near?.street, "Rua Seridó");
  for (const key of ["number", "complement", "postal_code"] as const) assert.equal(near?.[key], null, key);
  assert.deepEqual([near?.latitude, near?.longitude], [-23.58, -46.68]);
  assert.ok(!near?.formatted?.includes("100") && !near?.formatted?.includes("01449"), `formatted leaks: ${near?.formatted}`);
  assert.ok(!("unit_number" in (approximate?.unit ?? {})), "unit number identifies the exact address");

  const hidden = project({ address_display: "hidden" });
  for (const key of ["street", "number", "neighborhood_raw", "neighborhood_id", "latitude", "longitude", "city", "formatted"] as const) {
    assert.equal(hidden?.unit?.address?.[key], null, `hidden address keeps ${key}`);
  }
  assert.deepEqual(hidden?.display, { price_display: "visible", address_display: "hidden" });
  const stricter = project({ exposure_level: "restricted" });
  assert.equal(stricter?.unit?.address?.number, null, "listing exposure_level only hardens the policy");
});

test("R3-01: public exposure never emits exact coordinates by default; the internal CRM still does", () => {
  const { property, unit } = leakyListing();
  const site = ExposurePolicyEvaluator.projectForChannel({ property, unit, policy: policy(), context: portal });
  assert.deepEqual([site?.unit?.address?.latitude, site?.unit?.address?.longitude], [-23.58, -46.68]);
  assert.equal(site?.unit?.address?.geo_precision, "approximate");
  const crm = ExposurePolicyEvaluator.projectForChannel({ property, unit, policy: policy(), context: { ...portal, channel_type: "crm" } });
  assert.equal(crm?.unit?.address?.latitude, -23.583456);
});

test("R3-01/R4-04/R4-14: feed XML derives display from the listing, omits zero prices and keeps zero counts", () => {
  const { property, unit } = leakyListing();
  const masked = [{ property, unit, policy: policy(), listing: { price_display: "on_request" as const, address_display: "hidden" as const } }];
  const pibras = PortalXMLGenerator.generatePibrasXml(masked);
  assert.ok(pibras.includes("<PriceDisplay>on_request</PriceDisplay>") && pibras.includes("<AddressDisplay>hidden</AddressDisplay>"));
  for (const leak of ["<Price>", "<Neighborhood>", "<City>"]) assert.ok(!pibras.includes(leak), `pibras emits ${leak}`);
  const zap = PortalXMLGenerator.generateZapXml(masked);
  for (const leak of ["<PrecoVenda>", "<Logradouro>", "<Numero>", "<Bairro>", "<Cidade>"]) assert.ok(!zap.includes(leak), `zap emits ${leak}`);

  const free = [{ property: { ...property, asking_price: { amount: 0, currency: "BRL" as const } }, unit: { ...unit, bedrooms: 0, suites: 0, parking_spaces: 0 }, policy: policy() }];
  const zero = PortalXMLGenerator.generatePibrasXml(free);
  assert.ok(!zero.includes("<Price>") && zero.includes("<PriceDisplay>on_request</PriceDisplay>"), "price 0 is not a price");
  const zapZero = PortalXMLGenerator.generateZapXml(free);
  for (const count of ["<QtdDormitorios>0</QtdDormitorios>", "<QtdSuites>0</QtdSuites>", "<QtdVagas>0</QtdVagas>"]) assert.ok(zapZero.includes(count), count);

  const denyAll = PortalXMLGenerator.generatePibrasXmlReport(free, "portal", "portal_feed", { allowed_fields: [] });
  assert.ok(denyAll.emitted_fields.every((field) => ["id", "code", "transaction_type"].includes(field)), denyAll.emitted_fields.join());
  assert.ok(!denyAll.xml.includes("<Title>"), "explicit empty allowlist denies every non-structural field");
});

test("R3-01: the TS generator reproduces tests/golden/portal-feed.valid.xml from a masked listing", () => {
  const mapped = GenericCSVMapper.mapRow({ rua: "Rua Joaquim Floriano", numero: "820", bairro: "Itaim Bibi", cidade: "São Paulo", valor: 9000000, titulo: "Cobertura duplex no Itaim" });
  const item = { property: { ...mapped.property, code: "MB18495" }, unit: mapped.unit, policy: policy(), listing: { price_display: "on_request" as const, address_display: "approximate" as const } };
  const xml = PortalXMLGenerator.generatePibrasXml([item], "portal", "portal_feed", { namespace: "mbras", allowed_fields: ["headline", "asking_price", "address.neighborhood_raw"] });
  const golden = readFileSync(new URL("../golden/portal-feed.valid.xml", import.meta.url), "utf8").trim();
  assert.equal(xml, golden);
});

/* ------------------------------------------------------------------ *
 * R3-09 — allowlist externa interseccionada com o conjunto público
 * ------------------------------------------------------------------ */

test("R3-09: an allow rule cannot leak external_ids, exclusivity_until or last_price_change_at externally", () => {
  const { property } = leakyListing();
  const enriched = { ...property, external_ids: [{ namespace: "kenlo", key: "codigo", value: "KENLO-42" }], exclusivity_until: "2027-01-01", last_price_change_at: TS } as Property;
  const fields = ["headline", "external_ids", "exclusivity_until", "last_price_change_at"];
  const leaky = policy({ rules: [{ priority: 0, effect: "allow", actions: ["publish"], fields, roles: [], conditions: {}, reason_code: null }] });
  const external = ExposurePolicyEvaluator.projectForChannel({ property: enriched, policy: leaky, context: portal });
  assert.deepEqual(Object.keys(external?.property ?? {}).sort(), ["headline", "id"]);
  const internal = ExposurePolicyEvaluator.projectForChannel({ property: enriched, policy: leaky, context: { ...portal, channel_type: "crm" } });
  assert.ok(internal?.property.external_ids, "the internal CRM profile keeps the explicitly allowed field");
});

/* ------------------------------------------------------------------ *
 * R3-07 / R3-10 — mídia em rascunho, host reservado e ledger do dispatcher
 * ------------------------------------------------------------------ */

test("R3-07: draft media and reserved hosts never leave the hub", () => {
  const { property } = leakyListing();
  const assets = [
    media({ id: "d1000000-0000-4000-8000-000000000001" }),
    media({ id: "d1000000-0000-4000-8000-000000000002", audit: { ...audit, record_state: "draft" } }),
    media({ id: "d1000000-0000-4000-8000-000000000003", url: "https://media.pibras.invalid/x.jpg" }),
    media({ id: "d1000000-0000-4000-8000-000000000004", url: "https://localhost/x.jpg" }),
  ];
  const external = ExposurePolicyEvaluator.projectForChannel({ property, media_assets: assets, policy: policy(), context: portal });
  assert.deepEqual(external?.media_assets.map((m) => m.id), ["d1000000-0000-4000-8000-000000000001"]);
  const internal = ExposurePolicyEvaluator.projectForChannel({ property, media_assets: assets, policy: policy(), context: { ...portal, channel_type: "crm" } });
  assert.equal(internal?.media_assets.length, 3, "only the draft is withheld internally");
});

const GOVERNANCE = {
  tenant_id: TENANT, partner_relationship_id: PARTNER_A, processing_purpose_id: PARTY_ID, legal_basis_assessment_id: PARTNER_B,
  field_allowlist_id: PARTNER_C, field_allowlist_version: 2, allowed_fields: ["headline", "asking_price", "address", "media_assets"],
};

test("R3-10: the dispatcher keeps the caller correlation_id and records unconfirmed delivery as authorized", () => {
  const { property, unit } = leakyListing();
  const dispatch = (extra: Record<string, unknown>) =>
    FeedDispatcher.dispatch({ ...GOVERNANCE, channel_type: "portal", items: [{ property, unit, policy: policy() }], ...extra });
  const first = dispatch({ correlation_id: "batch-42", delivery_confirmed: false });
  assert.equal(first.sharing_event.status, "authorized");
  assert.equal(first.sharing_event.correlation_id, "batch-42");
  assert.equal(dispatch({ correlation_id: "batch-42" }).sharing_event.correlation_id, "batch-42", "retries reuse the idempotency key");
  assert.equal(dispatch({}).sharing_event.status, "delivered");
  assert.throws(() => dispatch({ correlation_id: " " }), TypeError);
});

/* ------------------------------------------------------------------ *
 * R3-02 — sync do Twenty CRM governado por política + SharingEvent
 * ------------------------------------------------------------------ */

test("R3-02: syncToTwentyCRM masks address, CEP and unlicensed photos and records a SharingEvent", () => {
  const { property, unit } = leakyListing();
  const assets = [
    media({ id: "d2000000-0000-4000-8000-000000000001" }),
    media({ id: "d2000000-0000-4000-8000-000000000002", media_rights: "restricted" }),
    media({ id: "d2000000-0000-4000-8000-000000000003", audit: { ...audit, record_state: "draft" } }),
  ];
  const send = [{ priority: 0, effect: "allow" as const, actions: ["send" as const], fields: [], roles: [], conditions: {}, reason_code: null }];
  const restricted = policy({ exposure_level: "restricted", allowed_channels: ["crm"], rules: send });
  const synced = syncToTwentyCRM({ property, unit, media_assets: assets, policy: restricted, governance: GOVERNANCE });
  assert.ok(synced.payload);
  assert.equal(synced.payload.street, "Rua Seridó");
  for (const key of ["number", "complement", "postalCode", "status"]) assert.equal(synced.payload[key], undefined, `CRM receives ${key}`);
  assert.equal(synced.payload.city, "São Paulo", "`address` in the allowlist covers the non-masked address fields");
  assert.equal(synced.payload.askingPriceAmount, 4_000_000_000);
  assert.deepEqual(synced.payload.photos?.map((photo) => photo.url), ["https://cdn.example.com/a.jpg"]);
  const event = synced.sharing_event;
  assert.equal(event.status, "delivered");
  assert.equal(event.record_count, 1);
  assert.equal(event.field_allowlist_version, 2);
  assert.match(event.payload_digest, /^sha256:[0-9a-f]{64}$/);
  SharingEvent.parse(event);
  assert.ok(event.shared_fields.includes("address.street") && !event.shared_fields.includes("address.number"));
  assert.ok(!JSON.stringify(synced.payload).includes("KENLO-42") && !JSON.stringify(synced.payload).includes("01449"));

  const confidential = policy({ exposure_level: "confidential", allowed_channels: ["crm"], rules: send });
  const denied = syncToTwentyCRM({ property, unit, policy: confidential, governance: GOVERNANCE });
  assert.equal(denied.payload, null);
  assert.equal(denied.sharing_event.status, "blocked");
  assert.equal(denied.sharing_event.failure_code, "POLICY_DENIED");
  SharingEvent.parse(denied.sharing_event);
  assert.equal(denied.evaluation?.reason_code, "approval_record_missing");
  assert.throws(() => TwentyCRMSync.toTwentyCRM({ property, unit, policy: confidential }), TwentyCRMPolicyError);
  assert.equal(TwentyCRMSync.toTwentyCRM({ property, unit, policy: restricted }).number, undefined);
  assert.throws(() => syncToTwentyCRM({ property, unit, policy: restricted, governance: { ...GOVERNANCE, allowed_fields: [] } }), TypeError);
});

/* ------------------------------------------------------------------ *
 * R3-03 — DSAR: chave normalizada, verificação, propagação e acesso
 * ------------------------------------------------------------------ */

const PEPPER = "pepper-for-tests-only-0123456789";

test("R3-03: formatted and digit-only CPF/CNPJ hash to the same subject reference", () => {
  assert.equal(computeSubjectRefHash(TENANT, SYNTHETIC_CPF, PEPPER), computeSubjectRefHash(TENANT, "11144477735", PEPPER));
  assert.equal(computeSubjectRefHash(TENANT, "11.222.333/0001-81", PEPPER), computeSubjectRefHash(TENANT, "11222333000181", PEPPER));
  assert.equal(computeSubjectRefHash(TENANT, " Titular@Example.COM ", PEPPER), computeSubjectRefHash(TENANT, SYNTHETIC_EMAIL, PEPPER));
  const ref = computeSubjectRef(TENANT, SYNTHETIC_CPF, PEPPER, { pepper_id: "pepper-2026-12" });
  assert.deepEqual({ pepper_id: ref.pepper_id, key_kind: ref.key_kind }, { pepper_id: "pepper-2026-12", key_kind: "cpf" });
  assert.equal(ref.subject_ref_hash, computeSubjectRefHash(TENANT, "11144477735", PEPPER));
});

test("R3-03: verification is recorded and pending propagation blocks fulfilled", () => {
  const code = (fn: () => unknown, expected: string) =>
    assert.throws(fn, (error: unknown) => error instanceof PrivacyValidationError && error.code === expected);
  const verified = markIdentityVerified(deletionRequest(), { verified_by: "dpo-7", verified_at: "2026-06-20T10:00:00Z" }, clock);
  assert.equal(verified.status, "in_progress");
  assert.match(verified.notes ?? "", /verified_by=dpo-7; verified_at=2026-06-20T10:00:00\.000Z/);
  code(() => markIdentityVerified(deletionRequest(), { verified_by: "dpo-7", verified_at: "2026-08-01T00:00:00Z" }, clock), "verified_at_in_future");
  code(() => markIdentityVerified(deletionRequest(), { verified_by: " " }, clock), "missing_field");

  const subject = computeSubjectRefHash(TENANT, SYNTHETIC_CPF, PEPPER);
  const plan = planDsarPropagation({ request: verified, subject_ref_hash: subject, sharing_events: [], partner_relationship_ids: [PARTNER_A, PARTNER_B] }, clock);
  const partial = fulfillDeletionRequest({ request: verified, records: [party()], actor: "dpo", propagations: plan.propagations }, clock);
  assert.equal(partial.outcome, "partially_fulfilled");
  assert.equal(partial.request.status, "in_progress");
  assert.equal(partial.request.fulfilled_at, null);
  assert.deepEqual(partial.outstanding_propagation_ids.sort(), plan.propagations.map((p) => p.id).sort());
  assert.equal(partial.anonymized_records[0]?.tax_id, null, "local anonymisation still runs");

  const closed = plan.propagations.map((p, i) => ({ ...p, status: i === 0 ? "fulfilled" as const : "not_applicable" as const, fulfilled_at: NOW.toISOString() }));
  const failed = closed.map((p, i) => (i === 0 ? { ...p, status: "failed" as const, failure_code: "PARTNER_TIMEOUT" } : p));
  assert.equal(fulfillDeletionRequest({ request: partial.request, records: [party()], actor: "dpo", propagations: failed }, clock).outcome, "partially_fulfilled");
  const done = fulfillDeletionRequest({ request: partial.request, records: [party()], actor: "dpo", propagations: closed }, clock);
  assert.equal(done.outcome, "fulfilled");
  assert.equal(done.request.status, "fulfilled");
  const foreign = [{ ...closed[0]!, data_subject_request_id: PARTNER_C }];
  code(() => fulfillDeletionRequest({ request: partial.request, records: [party()], actor: "dpo", propagations: foreign }, clock), "propagation_not_linked_to_request");
});

test("R3-03: access and portability exports carry only the subject's own data", () => {
  const subject = computeSubjectRefHash(TENANT, SYNTHETIC_CPF, PEPPER);
  const shared = (id: string, partner: string, ref: string): SubjectSharingEvent => ({
    id, tenant_id: TENANT, partner_relationship_id: partner, processing_purpose_id: PARTY_ID, legal_basis_assessment_id: PARTY_ID,
    field_allowlist_id: PARTY_ID, field_allowlist_version: 1, shared_fields: ["lead.id"], record_count: 1, payload_digest: "sha256:x",
    status: "delivered", correlation_id: id, occurred_at: TS, failure_code: null, subject_ref_hash: ref,
  });
  const events = [shared("e1000000-0000-4000-8000-000000000001", PARTNER_A, subject), shared("e1000000-0000-4000-8000-000000000002", PARTNER_B, "other-subject")];
  const record = { ...party(), notes: "irmão Pedro Terceiro também quer visitar" } as unknown as Party;
  const verify = (request_type: "access" | "portability") =>
    markIdentityVerified(createDataSubjectRequest({ tenant_id: TENANT, party_id: PARTY_ID, request_type, requested_at: TS }, clock));

  const access = executeAccessExport({ request: verify("access"), records: [record], actor: "dpo", sharing_events: events, subject_ref_hash: subject }, clock);
  assert.equal(access.request.status, "fulfilled");
  assert.equal(access.records[0]?.["tax_id"], SYNTHETIC_CPF);
  for (const key of ["notes", "provenance", "audit"]) assert.ok(!(key in (access.records[0] ?? {})), `export leaks ${key}`);
  assert.deepEqual(access.sharing.map((s) => s.partner_relationship_id), [PARTNER_A]);
  const serialized = JSON.stringify(access);
  for (const thirdParty of ["Pedro Terceiro", "KENLO-42", "other-subject"]) assert.ok(!serialized.includes(thirdParty), thirdParty);
  assert.equal(access.audit_events[0]?.change_type, "read");

  const portability = executePortabilityExport({ request: verify("portability"), records: [record], actor: "dpo" }, clock);
  assert.equal(portability.format, "pibras.dsar.portability.v1");
  assert.deepEqual(portability.sharing, []);
  assert.throws(() => executeAccessExport({ request: verify("portability"), records: [record], actor: "dpo" }, clock), PrivacyValidationError);
  assert.throws(() => executeAccessExport({ request: verify("access"), records: [{ ...record, id: PARTNER_C }], actor: "dpo" }, clock), PrivacyValidationError);
});

/* ------------------------------------------------------------------ *
 * R3-05 — auditoria de leitura sensível conectada ao avaliador
 * ------------------------------------------------------------------ */

test("R3-05: audited policies emit read events for authorized sensitive reads, never the values", () => {
  const director = policy({ allowed_channels: ["crm"], rules: [{ priority: 0, effect: "allow", actions: ["read"], fields: [], roles: ["director"], conditions: {}, reason_code: null }] });
  const read = (field: string, overrides: Partial<ExposurePolicy> = {}, caller_role = "director") =>
    ExposurePolicyEvaluator.evaluate({ ...director, ...overrides }, { action: "read", channel_type: "crm", caller_role, field, entity_id: PARTY_ID, actor: "director-9" });

  const events = read("owner.tax_id").audit_events ?? [];
  assert.equal(events.length, 1);
  assert.deepEqual([events[0]?.field, events[0]?.change_type, events[0]?.actor, events[0]?.entity_id], ["owner.tax_id", "read", "director-9", PARTY_ID]);
  assert.equal(events[0]?.new_value, null);
  assert.equal(read("headline").audit_events, undefined, "non-sensitive reads are not audited");
  assert.equal(read("owner.tax_id", {}, "intern").audit_events, undefined, "denied reads are not audited as reads");
  assert.equal(read("owner.tax_id", { audit_sensitive_reads: false }).audit_events, undefined);

  const { property, unit } = leakyListing();
  const projection = ExposurePolicyEvaluator.projectForChannel({ property, unit, policy: policy(), context: { action: "read", channel_type: "crm", caller_role: "broker" } });
  const fields = (projection?.audit_events ?? []).map((event) => event.field);
  for (const field of ["min_accepted_price", "owners", "internal_notes", "matricula", "address.number"]) assert.ok(fields.includes(field), field);
  assert.ok(!JSON.stringify(projection?.audit_events).includes("aceita 10%"), "audit events never copy values");
});
