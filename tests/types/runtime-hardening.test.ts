/**
 * Runtime hardening regressions for the E4 review (motor runtime TypeScript).
 * Each block names the finding it pins. The expectations encode the defects
 * identified by reading the code at 5411f62 (e.g. "R$ 1.500.000" -> 150
 * centavos, divergent units auto-merged at 0.95, ":u:na" keys matched at 0.98).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseBRLToCentavos,
  GenericCSVMapper,
  KenloMapper,
  ZapXMLMapper,
  XmlInputError,
  MAX_XML_INPUT_BYTES,
  UnitMatcher,
  buildUnitDedupeKey,
  isMatchableDedupeKey,
  normalizeUnitToken,
  normalizeStreetNumber,
  normalizeUF,
  parseMatricula,
  classifyPropertyType,
  classifyTransactionType,
  computeAverageHash,
  hammingDistance,
  isVisualMatch,
  LOW_VARIANCE_HASH,
  DeadLetterQueue,
  DLQTransitionError,
  PollingScheduler,
  PollingLockError,
  SurvivorshipArbitrator,
  isAuthorized,
  resolveFieldAuthority,
  DEFAULT_AUTHORITY_MATRIX,
  TwentyCRMSync,
  FeedDispatcher,
  PortalXMLGenerator,
  FEED_NAMESPACE,
  MediaUploader,
  MediaUploadError,
  MediaProcessor,
  ProcessingJobStateError,
  PibrasCLI,
  parseCsvContent,
  runPibrasCli,
} from "../../src/index.ts";
import type { ExposurePolicy, Provenance } from "../../types/mbras.ts";
import { TRUST_TIERS } from "../../types/mbras.ts";

const NOW = "2026-01-01T00:00:00.000Z";

function publicPolicy(overrides: Partial<ExposurePolicy> = {}): ExposurePolicy {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    tenant_id: null,
    resource_type: "property",
    resource_id: null,
    exposure_level: "public",
    rules: [
      { priority: 10, effect: "allow", actions: ["publish"], fields: [], roles: ["portal_feed"], conditions: {}, reason_code: null },
    ],
    requires_approval_for: [],
    allowed_channels: ["portal"],
    default_decision: "deny",
    audit_sensitive_reads: false,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as ExposurePolicy;
}

const PROVENANCE: Provenance = {
  source_system: "mbras_internal",
  source_record_id: null,
  source_url: null,
  trust_tier: 1,
  ingested_at: NOW,
  ingested_by: "test",
  sync_batch_id: null,
  raw_payload_ref: null,
};

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pibras-hardening-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * E4-03 — parser monetário por string/inteiro.
 * ------------------------------------------------------------------ */

test("E4-03: parseBRLToCentavos parses BRL/US formats exactly", () => {
  const cases: Array<[unknown, number]> = [
    ["R$ 1.500.000", 150_000_000],
    ["R$ 1.500.000,00", 150_000_000],
    ["1500000.50", 150_000_050],
    ["1.500,5", 150_050],
    ["1,500,000.50", 150_000_050],
    ["R$ 18.500.000,00", 1_850_000_000],
    ["1.500", 150_000],
    [",50", 50],
    [12_000_000, 1_200_000_000],
    [1500.5, 150_050],
    [0.1 + 0.2, 30],
  ];
  for (const [input, amount] of cases) {
    assert.deepEqual(parseBRLToCentavos(input), { amount, currency: "BRL" }, `input ${JSON.stringify(input)}`);
  }
});

test("E4-03: parseBRLToCentavos rejects negatives, text, ambiguity and overflow (never NaN)", () => {
  const rejected: unknown[] = [
    "-0,50", "R$ -1.000,00", "Consulte, preço", "abc", "", "1.50.00", "1500.000", "1.",
    "99999999999999999", NaN, Infinity, -1, Number.MAX_SAFE_INTEGER, {}, true,
  ];
  for (const input of rejected) {
    assert.equal(parseBRLToCentavos(input), undefined, `input ${String(input)} must be rejected`);
  }
});

/* ------------------------------------------------------------------ *
 * E4-01 / E4-05 — matcher nunca funde unidades distintas.
 * ------------------------------------------------------------------ */

const LUMA = Array.from({ length: 64 }, (_, i) => (i % 3 === 0 ? 180 : 60));

function haddockUnit(unidade: string | undefined) {
  return GenericCSVMapper.mapRow({
    rua: "Rua Haddock Lobo", numero: "595", bairro: "Cerqueira César", cidade: "São Paulo", uf: "SP",
    ...(unidade ? { unidade } : {}),
    area_util: 120, dormitorios: 3, vagas: 2, condominio: "R$ 2.500,00", iptu: "R$ 6.000,00",
  }).unit;
}

function similarCandidate(id: string, unitNumber: string | null, addressKey: string | null | undefined) {
  return {
    id,
    normalized_address_key: addressKey,
    unit_number: unitNumber,
    usable_area_m2: 120,
    bedrooms: 3,
    parking_spaces: 2,
    iptu_annual_amount: 600_000,
    condo_fee_amount: 250_000,
    media_checksums: [computeAverageHash(LUMA)],
  };
}

test("E4-01: divergent unit numbers at one address never auto-merge", () => {
  const unit = haddockUnit("Apto 71");
  const incoming = Object.assign({ ...unit }, { media_checksums: [computeAverageHash(LUMA)] });
  const result = UnitMatcher.match(incoming, [similarCandidate("unit-82", "82", unit.normalized_address_key)]);

  assert.notEqual(result.review_state, "auto_matched");
  assert.ok(result.confidence < 0.75, `confidence ${result.confidence} must stay below the review band`);
  assert.equal(result.review_state, "confirmed_unique");
  assert.equal(result.candidate_unit_id, null, "confirmed_unique must not point to a candidate");
  assert.ok(result.match_reasons.some((r) => r.includes("unit_number diverges")));
});

test("E4-01: heuristic match without unit confirmation stops at needs_review", () => {
  const unit = haddockUnit(undefined);
  const incoming = Object.assign({ ...unit }, { media_checksums: [computeAverageHash(LUMA)] });
  const result = UnitMatcher.match(incoming, [similarCandidate("unit-71", "71", unit.normalized_address_key)]);
  assert.equal(result.review_state, "needs_review");
  assert.ok(result.confidence < 0.95);
});

test("E4-01/E4-04: same unit written differently across sources still matches", () => {
  const unit = haddockUnit("Apto 71");
  const result = UnitMatcher.match(unit, [similarCandidate("unit-71", "71", unit.normalized_address_key)]);
  assert.equal(result.review_state, "auto_matched");
  assert.equal(result.candidate_unit_id, "unit-71");
});

test("E4-01: near-tie between the two best candidates forces needs_review", () => {
  const unit = haddockUnit(undefined);
  const result = UnitMatcher.match(unit, [
    similarCandidate("unit-71", "71", unit.normalized_address_key),
    similarCandidate("unit-82", "82", unit.normalized_address_key),
  ]);
  assert.equal(result.review_state, "needs_review");
  assert.equal(result.alternative_candidate_ids.length, 1);
  assert.ok(result.match_reasons.some((r) => r.startsWith("Ambiguous match")));
});

test("E4-01: duplicated deterministic keys in inventory are ambiguous, not auto-merged", () => {
  const unit = haddockUnit("71");
  const key = unit.dedupe_key;
  assert.ok(key);
  const result = UnitMatcher.match(unit, [
    { id: "dup-a", dedupe_key: key },
    { id: "dup-b", dedupe_key: key },
  ]);
  assert.equal(result.review_state, "needs_review");
  assert.ok(result.confidence < 0.95);
});

/* ------------------------------------------------------------------ *
 * E4-02 — chaves degeneradas não casam.
 * ------------------------------------------------------------------ */

test("E4-02: buildUnitDedupeKey refuses placeholder keys", () => {
  const address = { street: "Rua A", number: "10", country: "BR" };
  assert.equal(buildUnitDedupeKey({ address }), null, "unknown unit without matricula");
  assert.equal(buildUnitDedupeKey({ address: { country: "BR" }, unit_number: "71" }), null, "no street/number");
  assert.equal(buildUnitDedupeKey({ address: { street: "Rua A", number: "s/n", country: "BR" }, unit_number: "71" }), null);
  assert.ok(buildUnitDedupeKey({ address, unit_number: "Apto 71" })?.endsWith(":u:71"));
});

test("E4-02: legacy degenerate keys are not matchable and never yield 0.98", () => {
  const legacy = "unit:br:sp:sao_paulo:::sn:t:na:f:na:u:na";
  assert.equal(isMatchableDedupeKey(legacy), false);
  assert.equal(isMatchableDedupeKey(""), false);
  const { unit } = GenericCSVMapper.mapRow({ valor: 100 });
  assert.equal(unit.dedupe_key, null);
  const result = UnitMatcher.match({ ...unit, dedupe_key: legacy }, [{ id: "other", dedupe_key: legacy }]);
  assert.equal(result.review_state, "confirmed_unique");
  assert.equal(result.candidate_unit_id, null);
});

/* ------------------------------------------------------------------ *
 * E4-04 — normalização canônica e matrícula com cartório.
 * ------------------------------------------------------------------ */

test("E4-04: unit, street number and matricula normalization", () => {
  assert.equal(normalizeUnitToken("Apto 71"), "71");
  assert.equal(normalizeUnitToken("ap. 71"), "71");
  assert.equal(normalizeUnitToken("Cj. 402"), "402");
  assert.equal(normalizeUnitToken("Unid 71-A"), "71a");
  assert.equal(normalizeUnitToken("Bloco B"), "b");
  assert.equal(normalizeUnitToken(71), "71");
  assert.equal(normalizeUnitToken("n/a"), null);
  assert.equal(normalizeStreetNumber("s/n"), "sn");
  assert.equal(normalizeStreetNumber("S/N"), "sn");
  assert.equal(normalizeStreetNumber("1.200"), "1200");
  assert.deepEqual(parseMatricula("12.345 - 4º RI de São Paulo"), { number: "12345", registry: "4ri" });
  assert.deepEqual(parseMatricula("123.456"), { number: "123456", registry: null });
  assert.equal(buildUnitDedupeKey({ matricula: "12345", registry_office: "4º Cartório de Registro de Imóveis" }), "mat:4ri:12345");
});

test("E4-04: matricula only matches within the same registry office", () => {
  const { unit } = GenericCSVMapper.mapRow({ matricula: "12.345 - 4º RI" });
  const other = UnitMatcher.match(unit, [{ id: "u-5ri", matricula: "12345", registry_office: "5º RI" }]);
  assert.notEqual(other.review_state, "auto_matched");
  const same = UnitMatcher.match(unit, [{ id: "u-4ri", matricula: "12345", registry_office: "4" }]);
  assert.equal(same.review_state, "auto_matched");
  assert.equal(same.candidate_unit_id, "u-4ri");
});

test("E4-04: Kenlo and ZAP produce the same dedupe key for the same apartment", () => {
  const kenlo = KenloMapper.map({
    codigo: "K1", unidade: "Apto 71", andar: 7,
    endereco: { logradouro: "Rua Exemplo", numero: "500", bairro: "Jardins", cidade: "São Paulo", estado: "São Paulo" },
  });
  const zap = ZapXMLMapper.mapXmlItem(`<Imovel><CodigoImovel>Z1</CodigoImovel>
    <Logradouro>Rua Exemplo</Logradouro><Numero>500</Numero><Complemento>Apto 71</Complemento>
    <Bairro>Jardins</Bairro><Cidade>São Paulo</Cidade><UF>SP</UF></Imovel>`);
  assert.ok(kenlo.unit.dedupe_key);
  assert.equal(kenlo.unit.dedupe_key, zap.unit.dedupe_key);
});

/* ------------------------------------------------------------------ *
 * E4-06 / E4-07 / E4-08 — vocabulário, UF e coerção segura.
 * ------------------------------------------------------------------ */

test("E4-06: accented property types and transaction vocabulary are classified", () => {
  assert.equal(classifyPropertyType("Galpão").value, "warehouse");
  assert.equal(classifyPropertyType("Prédio").value, "whole_building");
  assert.equal(classifyPropertyType("Sítio").value, "farm");
  assert.equal(classifyPropertyType("Chácara").value, "farm");
  assert.equal(classifyPropertyType("Casa em Condomínio").value, "house_condo");
  assert.deepEqual(classifyPropertyType("Iate"), { value: "other", recognized: false });
  assert.equal(classifyTransactionType("Aluguel por temporada").value, "season_rent");
  assert.equal(classifyTransactionType("Venda/Locação").value, "sale_rent");
  assert.equal(classifyTransactionType("For Rent").value, "rent");

  assert.equal(KenloMapper.map({ tipo: "Galpão" }).unit.property_type, "warehouse");
  const zap = ZapXMLMapper.mapXmlItem("<Imovel><TipoImovel>Casa em Condomínio</TipoImovel><Finalidade>Venda/Locação</Finalidade></Imovel>");
  assert.equal(zap.unit.property_type, "house_condo");
  assert.equal(zap.property.transaction_type, "sale_rent");
  assert.equal(GenericCSVMapper.mapRow({ tipo: "Sobrado" }).unit.property_type, "house");
});

test("E4-07: UF resolved from a closed table, never truncated or fabricated", () => {
  assert.equal(normalizeUF("São Paulo"), "SP");
  assert.equal(normalizeUF("Rio de Janeiro"), "RJ");
  assert.equal(normalizeUF("rj"), "RJ");
  assert.equal(normalizeUF("XX"), null);
  assert.equal(KenloMapper.map({ endereco: { estado: "Rio de Janeiro" } }).unit.address?.state, "RJ");
  assert.equal(KenloMapper.map({ endereco: {} }).unit.address?.state, null);
  assert.equal(KenloMapper.map({ endereco: {} }).unit.address?.city, null);
  assert.equal(ZapXMLMapper.mapXmlItem("<Imovel><UF>RJ</UF></Imovel>").unit.address?.state, "RJ");
  assert.equal(GenericCSVMapper.mapRow({ estado: "Rio Grande do Sul" }).unit.address?.state, "RS");
});

test("E4-08: numeric and malformed cells do not throw", () => {
  assert.doesNotThrow(() => GenericCSVMapper.mapRow({ rua: 123, matricula: 456789, bloco: 2, unidade: 71, numero: 10 }));
  const kenlo = KenloMapper.map({ matricula: 98765 as never, torre: 3 as never, fotos: "x" as never, caracteristicas: "y" as never });
  assert.equal(kenlo.unit.matricula, "98765");
  assert.deepEqual(kenlo.media_assets, []);
});

test("E4-21: Kenlo marks a single cover and does not assert media rights", () => {
  const mapped = KenloMapper.map({
    fotos: [
      { url: "https://cdn.example.com/a.jpg", principal: false },
      { url: "javascript:alert(1)" },
      { url: "https://cdn.example.com/b.jpg", principal: true },
    ],
  });
  assert.equal(mapped.media_assets.length, 2);
  assert.equal(mapped.media_assets.filter((m) => m.is_cover).length, 1);
  assert.equal(mapped.media_assets[1]?.is_cover, true);
  assert.equal(mapped.media_assets[0]?.media_rights, undefined);
});

/* ------------------------------------------------------------------ *
 * E4-10 — XML linear, entidades, CDATA, URLs.
 * ------------------------------------------------------------------ */

test("E4-10: hostile XML is parsed (or rejected) in linear time", () => {
  const hostileInputs = [
    `<Imovel>${"<Titulo>a".repeat(60_000)}`, // unclosed nesting: rejected by the depth guard
    `<Imovel>${"<Titulo".repeat(60_000)}`, // open tags never terminated
    `<Imovel>${"</Titulo>a".repeat(60_000)}`, // stray closing tags
    `<Imovel>${"<Titulo/>".repeat(60_000)}</Imovel>`, // many siblings
  ];
  for (const hostile of hostileInputs) {
    const started = process.hrtime.bigint();
    try {
      ZapXMLMapper.splitXmlItems(hostile);
      ZapXMLMapper.parseItem(hostile);
    } catch (error) {
      assert.ok(error instanceof XmlInputError, `unexpected ${String(error)}`);
    }
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsedMs < 1500, `parsing took ${elapsedMs.toFixed(1)}ms; expected linear behaviour`);
  }
});

test("E4-10: XML entities and CDATA are decoded once", () => {
  const parsed = ZapXMLMapper.parseItem(
    "<Imovel><Titulo>Casa &amp; Jardim &#233;</Titulo><Descricao><![CDATA[Preço < 10 & ótimo]]></Descricao></Imovel>",
  );
  assert.equal(parsed.title, "Casa & Jardim é");
  assert.equal(parsed.description, "Preço < 10 & ótimo");
});

test("E4-10: photos come only from media blocks and must be http(s)", () => {
  const noMedia = ZapXMLMapper.parseItem("<Imovel><Site>https://example.com/listing</Site></Imovel>");
  assert.deepEqual(noMedia.photoUrls, []);

  const withMedia = ZapXMLMapper.parseItem(`<Imovel>
    <Video>https://example.com/tour.mp4</Video>
    <Media>
      <Item medium="image">https://cdn.example.com/a.jpg?w=1&amp;h=2</Item>
      <Item medium="video">https://cdn.example.com/v.mp4</Item>
      <Item medium="image">javascript:alert(1)</Item>
      <Item><![CDATA[https://cdn.example.com/b.jpg]]></Item>
    </Media></Imovel>`);
  assert.deepEqual(withMedia.photoUrls, ["https://cdn.example.com/a.jpg?w=1&h=2", "https://cdn.example.com/b.jpg"]);
});

test("E4-10: oversized feeds are rejected and feed items are not auto-published", () => {
  assert.throws(() => ZapXMLMapper.splitXmlItems("x".repeat(MAX_XML_INPUT_BYTES + 1)), XmlInputError);
  const mapped = ZapXMLMapper.mapXmlItem("<Imovel><Status>Vendido</Status></Imovel>");
  assert.equal(mapped.property.published, false);
  assert.equal(mapped.property.property_status, "sold");
});

/* ------------------------------------------------------------------ *
 * E4-12 — DLQ.
 * ------------------------------------------------------------------ */

test("E4-12: DLQ treats empty error as failure and guards terminal states", () => {
  const record = DeadLetterQueue.enqueue({
    source_system: "kenlo", raw_payload: {}, error_code: "NETWORK_OR_TIMEOUT", error: "timeout",
  });
  const retried = DeadLetterQueue.recordRetryAttempt(record, "");
  assert.notEqual(retried.status, "resolved");
  assert.equal(retried.error_message, "(empty error message)");

  const resolved = DeadLetterQueue.recordRetryAttempt(record, null);
  assert.throws(() => DeadLetterQueue.recordRetryAttempt(resolved, new Error("again")), DLQTransitionError);

  const permanent = DeadLetterQueue.recordRetryAttempt(record, new Error("bad"), { error_code: "SCHEMA_VALIDATION_ERROR" });
  assert.equal(permanent.status, "dropped");
});

test("E4-12: permanent codes default to no retry and backoff is capped", () => {
  const schema = DeadLetterQueue.enqueue({
    source_system: "csv_import", raw_payload: {}, error_code: "SCHEMA_VALIDATION_ERROR", error: "invalid",
  });
  assert.equal(schema.max_retries, 0);
  assert.equal(schema.next_retry_at, null);

  const now = new Date(NOW);
  const next = DeadLetterQueue.calculateNextRetry(1000, 30, { now });
  assert.equal(Date.parse(next) - now.getTime(), DeadLetterQueue.MAX_BACKOFF_SECONDS * 1000);
});

/* ------------------------------------------------------------------ *
 * E4-11 — polling scheduler.
 * ------------------------------------------------------------------ */

test("E4-11: expired leases are recovered and stale tokens rejected", () => {
  const job = PollingScheduler.createJob({ source_id: "s1", source_system: "kenlo", lease_seconds: 60, overlap_seconds: 120 });
  const t0 = new Date(Date.now() + 1000);
  const first = PollingScheduler.acquireDeltaWindow(job, { now: t0 });
  assert.ok(first.window);
  assert.equal(
    Date.parse(first.window.start_time) - Date.parse(first.window.effective_start_time),
    120_000,
    "effective start applies the overlap margin",
  );

  assert.equal(PollingScheduler.acquireDeltaWindow(first.job, { now: new Date(t0.getTime() + 30_000) }).window, null);
  const recovered = PollingScheduler.acquireDeltaWindow(first.job, { now: new Date(t0.getTime() + 61_000) });
  assert.ok(recovered.window);
  assert.notEqual(recovered.window.lock_token, first.window.lock_token);

  assert.throws(() => PollingScheduler.recordSuccess(recovered.job, first.window!, 1), PollingLockError);
  assert.throws(() => PollingScheduler.recordFailure(recovered.job, "boom"), PollingLockError);
  const failed = PollingScheduler.recordFailure(recovered.job, new Error("boom"), { lock_token: recovered.window.lock_token });
  assert.equal(failed.last_error, "boom");
});

test("E4-11: next_poll_at is honoured and circuit breaker recovers via half-open", () => {
  const job = PollingScheduler.createJob({
    source_id: "s2", source_system: "kenlo", max_consecutive_failures: 1, base_backoff_seconds: 5, circuit_reset_seconds: 60,
  });
  const broken = PollingScheduler.recordFailure(job, "down");
  assert.equal(broken.status, "circuit_broken");
  assert.equal(PollingScheduler.acquireDeltaWindow(broken).window, null);

  const later = new Date(Date.parse(broken.next_poll_at) + 1000);
  const probe = PollingScheduler.acquireDeltaWindow(broken, { now: later });
  assert.ok(probe.window);
  assert.equal(probe.window.half_open, true);
  const reopened = PollingScheduler.recordFailure(probe.job, "still down", { lock_token: probe.window.lock_token });
  assert.equal(reopened.status, "circuit_broken");

  const probe2 = PollingScheduler.acquireDeltaWindow(reopened, { now: new Date(Date.parse(reopened.next_poll_at) + 1000) });
  assert.ok(probe2.window);
  const healed = PollingScheduler.recordSuccess(probe2.job, probe2.window, 3);
  assert.equal(healed.status, "idle");
  assert.equal(healed.consecutive_failures, 0);
  assert.equal(healed.last_records_fetched, 3);
  assert.equal(PollingScheduler.acquireDeltaWindow(healed).window, null, "next poll is in the future");
  assert.ok(PollingScheduler.acquireDeltaWindow(healed, { force: true }).window);
});

/* ------------------------------------------------------------------ *
 * E4-13 / E4-14 — survivorship.
 * ------------------------------------------------------------------ */

test("E4-13: manual edits are authoritative and Golden Rule guards curated fields", () => {
  const rule = resolveFieldAuthority(DEFAULT_AUTHORITY_MATRIX, "property", "asking_price")!;
  assert.equal(isAuthorized(rule, "manual"), true);

  const base = {
    entity_type: "property" as const,
    entity_id: "p1",
    current_data: { headline: "Curated headline", asking_price: { amount: 100, currency: "BRL" } },
    current_trust_tier: TRUST_TIERS.mbras_internal,
    incoming_data: { headline: "Kenlo resync headline" },
    incoming_source: "kenlo" as const,
    incoming_trust_tier: TRUST_TIERS.external_primary,
  };
  const byField = SurvivorshipArbitrator.arbitrate({ ...base, current_field_tiers: { headline: TRUST_TIERS.mbras_internal } });
  assert.equal(byField.action, "create_pending_change");
  assert.equal(byField.applied_data["headline"], "Curated headline");
  assert.equal(byField.pending_change?.fallback_action, "pending_change");

  const byRecord = SurvivorshipArbitrator.arbitrate({ ...base, golden_rule_scope: "record" });
  assert.equal(byRecord.applied_data["headline"], "Curated headline");
});

test("E4-13: PendingChangeItem records the fallback action per field", () => {
  const result = SurvivorshipArbitrator.arbitrate({
    entity_type: "property",
    entity_id: "p1",
    current_data: { asking_price: { amount: 100, currency: "BRL" }, exclusive: false },
    current_trust_tier: TRUST_TIERS.mbras_internal,
    incoming_data: { asking_price: { amount: 90, currency: "BRL" }, exclusive: true },
    incoming_source: "kenlo",
    incoming_trust_tier: TRUST_TIERS.external_primary,
  });
  assert.equal(result.pending_change?.fallback_action, "manual_approval");
  assert.deepEqual(result.pending_change?.field_fallback_actions, { asking_price: "manual_approval", exclusive: "pending_change" });
});

test("E4-14: key order is irrelevant and nulls from weaker sources do not erase", () => {
  const current = { asking_price: { amount: 100, currency: "BRL" }, notes: "curated" };
  const reordered = SurvivorshipArbitrator.arbitrate({
    entity_type: "property", entity_id: "p1", current_data: current, current_trust_tier: TRUST_TIERS.mbras_internal,
    incoming_data: { asking_price: { currency: "BRL", amount: 100 } },
    incoming_source: "twenty_crm", incoming_trust_tier: TRUST_TIERS.twenty_crm,
  });
  assert.equal(reordered.action, "noop");

  const nulls = SurvivorshipArbitrator.arbitrate({
    entity_type: "property", entity_id: "p1", current_data: current, current_trust_tier: TRUST_TIERS.mbras_internal,
    incoming_data: { asking_price: null, notes: null },
    incoming_source: "kenlo", incoming_trust_tier: TRUST_TIERS.external_primary,
  });
  assert.equal(nulls.action, "noop");
  assert.deepEqual(nulls.ignored_fields.sort(), ["asking_price", "notes"]);
  assert.equal(nulls.applied_data["notes"], "curated");
});

/* ------------------------------------------------------------------ *
 * E4-15 — Twenty CRM validation.
 * ------------------------------------------------------------------ */

test("E4-15: invalid CRM status, currency and amounts are rejected before arbitration", () => {
  const { property, unit } = GenericCSVMapper.mapRow({ rua: "Rua X", numero: "1", valor: 1000 });
  const bad = TwentyCRMSync.fromTwentyCRM({
    twentyPayload: { status: "banana", askingPriceAmount: 12.5, bedrooms: -2 },
    currentProperty: property,
    currentUnit: unit,
  });
  assert.equal(bad.propertyArbitration.action, "noop");
  assert.deepEqual(bad.rejected_fields.map((r) => r.field).sort(), ["askingPriceAmount", "bedrooms", "status"]);

  const currency = TwentyCRMSync.fromTwentyCRM({
    twentyPayload: { askingPriceAmount: 100, askingPriceCurrency: "XYZ", status: "Vendido" },
    currentProperty: property,
    currentUnit: null,
  });
  assert.equal(currency.propertyArbitration.applied_data["property_status"], "sold");
  assert.equal(currency.rejected_fields[0]?.field, "askingPriceCurrency");
});

/* ------------------------------------------------------------------ *
 * E4-16 / E4-17 — dispatcher e gerador de XML.
 * ------------------------------------------------------------------ */

test("E4-16: SharingEvent counts only emitted items and fields", () => {
  const allowed = GenericCSVMapper.mapRow({ rua: "Rua A", numero: "1", bairro: "Jardins", cidade: "São Paulo", valor: 1000 });
  const denied = GenericCSVMapper.mapRow({ rua: "Rua B", numero: "2", valor: 2000 });
  const result = FeedDispatcher.dispatch({
    tenant_id: "00000000-0000-4000-8000-000000000001",
    partner_relationship_id: "00000000-0000-4000-8000-000000000002",
    processing_purpose_id: "00000000-0000-4000-8000-000000000003",
    legal_basis_assessment_id: "00000000-0000-4000-8000-000000000004",
    field_allowlist_id: "00000000-0000-4000-8000-000000000005",
    field_allowlist_version: 1,
    allowed_fields: ["headline", "address.neighborhood_raw", "owners"],
    channel_type: "portal",
    items: [
      { property: allowed.property, unit: allowed.unit, policy: publicPolicy() },
      { property: denied.property, unit: denied.unit, policy: publicPolicy({ allowed_channels: ["website"] }) },
    ],
  });
  assert.equal(result.record_count, 1);
  assert.equal(result.sharing_event.record_count, 1);
  assert.equal(result.skipped.length, 1);
  const shared = result.sharing_event.shared_fields;
  assert.ok(shared.includes("headline") && shared.includes("address.neighborhood_raw"));
  assert.ok(!shared.includes("owners"), "fields never emitted must not be declared");
  assert.ok(!shared.includes("asking_price"), "price is outside the allowlist");
  assert.ok(!result.payload.includes("<Price>"));
  assert.ok(!result.payload.includes("<City>"));
});

test("E4-16: dispatch with no emittable item is blocked", () => {
  const { property, unit } = GenericCSVMapper.mapRow({ rua: "Rua A", numero: "1", valor: 1000 });
  const result = FeedDispatcher.dispatch({
    tenant_id: "00000000-0000-4000-8000-000000000001",
    partner_relationship_id: "00000000-0000-4000-8000-000000000002",
    processing_purpose_id: "00000000-0000-4000-8000-000000000003",
    legal_basis_assessment_id: "00000000-0000-4000-8000-000000000004",
    field_allowlist_id: "00000000-0000-4000-8000-000000000005",
    field_allowlist_version: 1,
    allowed_fields: ["headline"],
    channel_type: "portal",
    items: [{ property, unit, policy: publicPolicy() }],
    require_published: true,
  });
  assert.equal(result.sharing_event.status, "blocked");
  assert.equal(result.sharing_event.record_count, 0);
  assert.equal(result.sharing_event.failure_code, "NO_PUBLISHABLE_ITEMS");
});

test("E4-17: exact centavos, rent price and escaped values", () => {
  const sale = GenericCSVMapper.mapRow({ rua: "Rua A", numero: "1", valor: "R$ 1.250,50", titulo: "Casa\u0001 <b>&" });
  const rent = GenericCSVMapper.mapRow({ rua: "Rua B", numero: "2", finalidade: "Locação", aluguel: "R$ 8.500,00" });
  const items = [
    { property: sale.property, unit: sale.unit, policy: publicPolicy() },
    { property: rent.property, unit: rent.unit, policy: publicPolicy() },
  ];

  const pibras = PortalXMLGenerator.generatePibrasXml(items);
  assert.ok(pibras.includes("<Price>1250.50</Price>"));
  assert.ok(pibras.includes("<RentPrice>8500</RentPrice>"));
  assert.ok(pibras.includes("<Title>Casa &lt;b&gt;&amp;</Title>"));
  assert.ok(!pibras.includes("\u0001"));
  assert.ok(pibras.includes(`namespace="${FEED_NAMESPACE}"`));
  assert.ok(!pibras.includes('namespace="mbras"'));

  const zap = PortalXMLGenerator.generateZapXml(items);
  assert.ok(zap.includes("<PrecoVenda>1250.50</PrecoVenda>"));
  assert.ok(zap.includes("<PrecoLocacao>8500</PrecoLocacao>"));
  assert.equal(zap.match(/<PrecoVenda>/g)?.length, 1, "rent listing must not emit PrecoVenda");
  assert.ok(zap.includes("<Finalidade>Locacao</Finalidade>"));
});

test("E4-17: closed statuses are never published; drafts only pass without require_published", () => {
  const sold = GenericCSVMapper.mapRow({ rua: "Rua A", numero: "1", valor: 1000, status: "Vendido" });
  const draft = GenericCSVMapper.mapRow({ rua: "Rua B", numero: "2", valor: 1000 });
  const items = [
    { property: sold.property, unit: sold.unit, policy: publicPolicy() },
    { property: draft.property, unit: draft.unit, policy: publicPolicy() },
  ];
  const lenient = PortalXMLGenerator.generatePibrasXmlReport(items);
  assert.equal(lenient.emitted_count, 1);
  assert.match(lenient.skipped[0]?.reason ?? "", /sold/);

  const strict = PortalXMLGenerator.generatePibrasXmlReport(items, "portal", "portal_feed", { require_published: true });
  assert.equal(strict.emitted_count, 0);
});

/* ------------------------------------------------------------------ *
 * E4-19 — pHash.
 * ------------------------------------------------------------------ */

test("E4-19: invalid or uninformative hashes never match", () => {
  assert.equal(hammingDistance("", ""), 64);
  assert.equal(hammingDistance("zzzzzzzzzzzzzzzz", "zzzzzzzzzzzzzzzz"), 64);
  const uniform = computeAverageHash(Array.from({ length: 64 }, () => 128));
  const nearlyUniform = computeAverageHash(Array.from({ length: 64 }, (_, i) => 128 + (i % 3)));
  assert.equal(uniform, LOW_VARIANCE_HASH);
  assert.equal(nearlyUniform, LOW_VARIANCE_HASH);
  assert.equal(isVisualMatch(uniform, nearlyUniform), false);
  assert.equal(isVisualMatch("ffffffffffffffff", "ffffffffffffffff"), false);
  assert.throws(() => computeAverageHash(Array.from({ length: 64 }, () => NaN)), RangeError);
});

/* ------------------------------------------------------------------ *
 * E4-20 / E4-21 — uploader e processor.
 * ------------------------------------------------------------------ */

test("E4-20: uploader keeps building scope, rejects traversal, uses neutral configurable host", () => {
  const building = MediaUploader.processUpload({
    file_buffer: Buffer.from("img"), original_filename: "a.jpg", content_type: "image/jpeg",
    scope: "building", entity_id: "bldg-1", provenance: PROVENANCE,
  });
  assert.equal(building.media_asset.building_id, "bldg-1");
  assert.match(building.storage_key, /^building\/bldg-1\/[0-9a-f-]{36}\.jpg$/);
  assert.ok(!building.media_asset.url.includes("mbras"), "no proprietary host in code");

  const custom = MediaUploader.processUpload({
    file_buffer: Buffer.from("img"), original_filename: "a.png", content_type: "image/png",
    scope: "unit", entity_id: "unit-1", provenance: PROVENANCE, media_base_url: "https://cdn.example.org/",
  });
  assert.ok(custom.media_asset.url.startsWith("https://cdn.example.org/unit/unit-1/"));

  const doc = MediaUploader.processUpload({
    file_buffer: Buffer.from("%PDF"), original_filename: "m.pdf", content_type: "application/pdf",
    scope: "property", entity_id: "prop-1", provenance: PROVENANCE,
  });
  assert.equal(doc.media_asset.visibility, "confidential");

  for (const entityId of ["../etc", "a/b", "", "..", "x".repeat(200)]) {
    assert.throws(() => MediaUploader.processUpload({
      file_buffer: Buffer.from("img"), original_filename: "a.jpg", content_type: "image/jpeg",
      scope: "property", entity_id: entityId, provenance: PROVENANCE,
    }), MediaUploadError, `entity_id ${JSON.stringify(entityId)}`);
  }
  assert.throws(() => MediaUploader.processUpload({
    file_buffer: Buffer.from("x"), original_filename: "a.exe", content_type: "application/x-msdownload",
    scope: "property", entity_id: "prop-1", provenance: PROVENANCE,
  }), MediaUploadError);
});

test("E4-21: processor strips EXIF for public channels, claims jobs and dedupes pipelines", () => {
  const pub = MediaProcessor.createImagePipeline({ media_asset_id: "a1", storage_key: "property/p/a.jpg", public_channels: true });
  assert.equal(pub[0]?.job_type, "strip_exif");
  assert.ok(pub.filter((j) => j.job_type !== "strip_exif" && j.job_type !== "phash" && j.job_type !== "extract_metadata")
    .every((j) => j.params.strip_metadata === true));

  const again = MediaProcessor.createImagePipeline({ media_asset_id: "a1", storage_key: "property/p/a.jpg", public_channels: true });
  assert.deepEqual(MediaProcessor.filterNewJobs(pub, again), []);

  const claimed = MediaProcessor.markProcessing(pub[1]!);
  assert.equal(claimed.status, "processing");
  assert.ok(claimed.started_at);
  const done = MediaProcessor.recordSuccess(claimed, { output_storage_key: "k", output_url: "https://cdn.example.org/k" });
  assert.equal(done.started_at, claimed.started_at);
  assert.throws(() => MediaProcessor.markProcessing(done), ProcessingJobStateError);
  assert.throws(() => MediaProcessor.recordFailure(done, "late"), ProcessingJobStateError);
});

/* ------------------------------------------------------------------ *
 * E4-23 / E6-09 — CLI.
 * ------------------------------------------------------------------ */

test("E4-23: RFC 4180 parser handles quotes, embedded delimiters/newlines and ';'", () => {
  const records = parseCsvContent('﻿rua;valor;descricao\r\n"Rua A, 10";"R$ 1.500.000,00";"linha 1\nlinha ""2"""\r\n');
  assert.equal(records.length, 2);
  assert.deepEqual(records[1]?.fields, ["Rua A, 10", "R$ 1.500.000,00", 'linha 1\nlinha "2"']);
});

test("E4-23: CSV import maps quoted prices and sends bad rows to the DLQ", () => {
  withTempDir((dir) => {
    const file = join(dir, "import.csv");
    writeFileSync(file, [
      "rua;numero;valor",
      '"Rua A, bloco 1";10;"R$ 1.500.000,00"',
      "Rua B;20;R$ 2.000,00;extra",
      '"Rua C;30;1000',
    ].join("\n"), "utf-8");
    const result = PibrasCLI.runCsvImport(file);
    assert.equal(result.success, true);
    assert.equal(result.total_processed, 1);
    assert.equal(result.failed, 2);
    assert.equal(result.dead_letters?.[0]?.error_code, "CORRUPT_PAYLOAD");
    const [bundle] = result.output as Array<{ property: { asking_price: { amount: number } }; unit: { address: { street: string } } }>;
    assert.equal(bundle?.property.asking_price.amount, 150_000_000);
    assert.equal(bundle?.unit.address.street, "Rua A, bloco 1");
  });
});

test("E4-23: Windows-1252 CSV exports are decoded", () => {
  withTempDir((dir) => {
    const file = join(dir, "latin1.csv");
    writeFileSync(file, Buffer.from("rua,cidade\nRua A,São Paulo\n", "latin1"));
    const result = PibrasCLI.runCsvImport(file);
    const [bundle] = result.output as Array<{ unit: { address: { city: string } } }>;
    assert.equal(bundle?.unit.address.city, "São Paulo");
  });
});

test("E6-09: validate and generate-feed commands", () => {
  withTempDir((dir) => {
    const { property, unit } = GenericCSVMapper.mapRow({ rua: "Rua A", numero: "1", valor: 1000, status: "Disponível" });
    const published = { ...property, published: true };
    const validFile = join(dir, "valid.json");
    writeFileSync(validFile, JSON.stringify([published, { property: published, unit }]));
    const valid = PibrasCLI.runValidate(validFile);
    assert.equal(valid.success, true, JSON.stringify(valid.output));

    const invalidFile = join(dir, "invalid.json");
    writeFileSync(invalidFile, JSON.stringify({ ...published, transaction_type: "barter", asking_price: { amount: 1.5, currency: "BRL" } }));
    const invalid = PibrasCLI.runValidate(invalidFile);
    assert.equal(invalid.success, false);
    const paths = (invalid.output as { issues: Array<{ path: string }> }).issues.map((i) => i.path);
    assert.ok(paths.includes("transaction_type") && paths.includes("asking_price.amount"), paths.join(","));

    const feedFile = join(dir, "feed.json");
    writeFileSync(feedFile, JSON.stringify({ items: [{ property: published, unit, policy: publicPolicy() }] }));
    const feed = PibrasCLI.runFeedGenerationFromFile(feedFile, "zap");
    assert.equal(feed.success, true);
    assert.ok(String(feed.output).includes("<Carga>"));

    assert.equal(runPibrasCli([]), 1);
  });
});
