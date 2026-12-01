/**
 * Runtime hardening regressions for the E4 review (motor runtime TypeScript).
 * Each block names the finding it pins. The expectations encode the defects
 * identified by reading the code at 5411f62 (e.g. "R$ 1.500.000" -> 150
 * centavos, divergent units auto-merged at 0.95, ":u:na" keys matched at 0.98).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIngestionCycle, unitToMatchCandidate } from "../../src/ingestion/cycle.ts";
import {
  parsePriceCentavos,
  parseXmlDocumentWithDiagnostics,
  RawReceiver,
  InMemoryRawStore,
  redactPii,
  isPiiFieldName,
  REDACTED_VALUE,
  MAX_ALLOWED_SIZE_BYTES,
  verifyMagicBytes,
  isSupportedMediaContentType,
  normalizeStreetName,
  UNVERIFIED_MATRICULA_CAP,
  listValidatableEntities,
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

/* ================================================================== *
 * Onda 2 (reauditoria R4) — caminhos de merge, ingestão, survivorship,
 * mídia e CLI.
 * ================================================================== */

const UUID_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/* R4-01 — matrícula sem cartório verificado. */

test("R4-01: same matricula without registry office on distinct streets is confirmed_unique (0.70)", () => {
  const { unit } = GenericCSVMapper.mapRow({ matricula: "55.555", rua: "Rua Augusta", numero: "100", cidade: "São Paulo", uf: "SP" });
  const result = UnitMatcher.match(unit, [
    { id: "u-oscar", matricula: "55555", normalized_address_key: "br:sp:sao_paulo::rua_oscar_freire:200" },
  ]);
  assert.equal(result.confidence, 0.7);
  assert.equal(result.review_state, "confirmed_unique");
  assert.equal(result.candidate_unit_id, null);
  assert.ok(result.match_reasons.some((r) => r.includes("street/number diverge")), result.match_reasons.join(" | "));
});

test("R4-01: matricula with registry office on one side only and no corroboration is capped at 0.94", () => {
  const { unit } = GenericCSVMapper.mapRow({ matricula: "77.777 - 4º RI", cidade: "São Paulo", uf: "SP" });
  const result = UnitMatcher.match(unit, [
    { id: "u-same-city", matricula: "77777", normalized_address_key: "br:sp:sao_paulo:::" },
  ]);
  assert.equal(result.confidence, UNVERIFIED_MATRICULA_CAP);
  assert.equal(result.review_state, "needs_review");
  assert.equal(result.candidate_unit_id, "u-same-city");

  const malformedKey = UnitMatcher.match(unit, [{ id: "u-bad-key", matricula: "77777", normalized_address_key: "garbage" }]);
  assert.equal(malformedKey.review_state, "needs_review", "a malformed address key is not a matricula-only record");
});

test("R4-01: unverified matricula corroborated by street+number (or unit) still auto-merges", () => {
  const { unit } = GenericCSVMapper.mapRow({ matricula: "88888", rua: "R. Augusta", numero: "100", cidade: "São Paulo", uf: "SP" });
  const byStreet = UnitMatcher.match(unit, [
    { id: "u-augusta", matricula: "88888", normalized_address_key: "br:sp:sao_paulo:consolacao:rua_augusta:100" },
  ]);
  assert.equal(byStreet.review_state, "auto_matched");
  assert.ok(byStreet.match_reasons.some((r) => r.includes("corroborated by street+number")));

  const withUnit = GenericCSVMapper.mapRow({ matricula: "99999", unidade: "Apto 12", cidade: "São Paulo", uf: "SP" }).unit;
  const byUnit = UnitMatcher.match(withUnit, [{ id: "u-12", matricula: "99999", unit_number: "12", normalized_address_key: "br:sp:sao_paulo:::" }]);
  assert.equal(byUnit.review_state, "auto_matched");
});

test("R4-01: matricula-only inventory record keeps the legacy 1.0 (documented compatibility exception)", () => {
  const { unit } = GenericCSVMapper.mapRow({ rua: "Avenida Europa", numero: "500", matricula: "112233" });
  const result = UnitMatcher.match(unit, [{ id: "bare", matricula: "112233" }]);
  assert.equal(result.confidence, 1);
  assert.ok(result.match_reasons.some((r) => r.includes("matricula-only record")));
});

/* R4-02 — o número da torre nunca vira o número da unidade. */

test("R4-02: tower clauses are removed before the unit identifier is extracted", () => {
  assert.equal(normalizeUnitToken("Torre 2 Apto 71"), "71");
  assert.equal(normalizeUnitToken("Torre 2 Apto 82"), "82");
  assert.notEqual(normalizeUnitToken("Torre 2 Apto 71"), normalizeUnitToken("Torre 2 Apto 82"));
  assert.equal(normalizeUnitToken("Torre 1 - 71"), "71");
  assert.equal(normalizeUnitToken("Bl. 3 Ap. 12"), "12");
  assert.equal(normalizeUnitToken("Apto 71 Bloco B"), "71");
  assert.equal(normalizeUnitToken("Apto nº 71"), "71");
  assert.equal(normalizeUnitToken("2 71"), null, "several bare numbers are ambiguous");
  assert.equal(normalizeUnitToken("Torre 2"), "2", "a value that is only a tower clause keeps the legacy token");

  const row = { rua: "Rua Haddock Lobo", numero: "595", cidade: "São Paulo", uf: "SP" };
  const a71 = GenericCSVMapper.mapRow({ ...row, unidade: "Torre 2 Apto 71" }).unit;
  const a82 = GenericCSVMapper.mapRow({ ...row, unidade: "Torre 2 Apto 82" }).unit;
  assert.notEqual(a71.dedupe_key, a82.dedupe_key);
  const result = UnitMatcher.match(a71, [unitToMatchCandidate(a82)]);
  assert.notEqual(result.review_state, "auto_matched");
  assert.equal(result.candidate_unit_id, null);
});

/* F4 N1/N2 — torre embutida em unit_number e assimetria de torre. */

const HADDOCK_595 = {
  rua: "Rua Haddock Lobo", numero: "595", bairro: "Cerqueira Cesar", cidade: "São Paulo", uf: "SP",
  area_util: 120, dormitorios: 3, vagas: 2,
};

/** Unit com unit_number/tower crus (como chegam pela API), sem dedupe_key pré-calculada. */
function rawTowerUnit(unitNumber: string, tower: string | null) {
  const { unit } = GenericCSVMapper.mapRow(HADDOCK_595);
  return { ...unit, unit_number: unitNumber, tower, dedupe_key: null };
}

function rawTowerCandidate(id: string, unitNumber: string, tower: string | null) {
  const { unit } = GenericCSVMapper.mapRow(HADDOCK_595);
  const dedupeKey = buildUnitDedupeKey({ address: unit.address, tower, unit_number: unitNumber });
  return { ...unitToMatchCandidate(unit), id, unit_number: unitNumber, tower, dedupe_key: dedupeKey };
}

test("F4 N1: a tower clause embedded in unit_number is propagated into the dedupe key", () => {
  const { unit } = GenericCSVMapper.mapRow(HADDOCK_595);
  const key = (unitNumber: string, tower: string | null = null) =>
    buildUnitDedupeKey({ address: unit.address, tower, unit_number: unitNumber });
  assert.match(key("Torre 1 Apto 71") ?? "", /:t:1:u:71$/);
  assert.match(key("Torre 2 Apto 71") ?? "", /:t:2:u:71$/);
  assert.match(key("Bloco B Apt 71") ?? "", /:t:b:u:71$/);
  assert.notEqual(key("Torre 1 Apto 71"), key("Torre 2 Apto 71"), "towers 1 and 2 never collide on t:na:u:71");
  assert.match(key("Apto 71") ?? "", /:t:na:u:71$/, "no tower anywhere keeps t:na");
  assert.match(key("Torre 2") ?? "", /:t:na:u:2$/, "a value that is only a tower clause keeps the legacy key");
  assert.match(key("Torre 1 Apto 71", "3") ?? "", /:t:3:u:71$/, "the explicit tower column wins over the embedded clause");
});

test("F4 N1: Torre 1 Apto 71 vs Torre 2 Apto 71 without a tower column is never auto_matched", () => {
  const incoming = rawTowerUnit("Torre 1 Apto 71", null);
  const result = UnitMatcher.match(incoming, [rawTowerCandidate("u-t2-71", "Torre 2 Apto 71", null)]);
  assert.notEqual(result.review_state, "auto_matched");
  assert.ok(result.confidence <= 0.7, `confidence ${result.confidence}`);
  assert.ok(result.match_reasons.some((r) => r.includes("tower diverges (1 != 2)")), result.match_reasons.join(" | "));

  // Chaves legadas (t:na) gravadas antes da correção também não fundem as torres.
  const legacyKey = (rawTowerCandidate("x", "Apto 71", null).dedupe_key ?? "");
  assert.match(legacyKey, /:t:na:u:71$/);
  const legacy = UnitMatcher.match(
    { ...incoming, dedupe_key: legacyKey },
    [{ ...rawTowerCandidate("u-legacy", "Torre 2 Apto 71", null), dedupe_key: legacyKey }],
  );
  assert.notEqual(legacy.review_state, "auto_matched");
  assert.ok(legacy.confidence <= 0.7, `legacy confidence ${legacy.confidence}`);

  const same = UnitMatcher.match(incoming, [rawTowerCandidate("u-t1-71", "Torre 1 Apto 71", null)]);
  assert.equal(same.review_state, "auto_matched", "the same embedded tower still auto-merges");
});

test("F4 N2: tower informed on only one side caps the heuristic at 0.90 (needs_review)", () => {
  const column = UnitMatcher.match(rawTowerUnit("71", "A"), [rawTowerCandidate("u-no-tower", "71", null)]);
  assert.equal(column.review_state, "needs_review");
  assert.ok(column.confidence <= 0.9, `confidence ${column.confidence}`);
  assert.ok(column.match_reasons.some((r) => r.includes("Tower informed on only one side")), column.match_reasons.join(" | "));

  const embedded = UnitMatcher.match(rawTowerUnit("Torre 1 Apto 71", null), [rawTowerCandidate("u-plain", "Apto 71", null)]);
  assert.equal(embedded.review_state, "needs_review");
  assert.ok(embedded.confidence <= 0.9, `embedded confidence ${embedded.confidence}`);

  const reverse = UnitMatcher.match(rawTowerUnit("Apto 71", null), [rawTowerCandidate("u-towered", "71", "A")]);
  assert.equal(reverse.review_state, "needs_review", "the asymmetry is symmetric");
  assert.ok(reverse.confidence <= 0.9);
});

/* R4-03 — bairro é sinal fraco; abreviações de logradouro. */

test("R4-03: street title abbreviations are expanded and prototype keys are inert", () => {
  assert.equal(normalizeStreetName("R. Dr. Arnaldo"), "rua doutor arnaldo");
  assert.equal(normalizeStreetName("Av. Pres. Juscelino Kubitschek"), "avenida presidente juscelino kubitschek");
  assert.equal(normalizeStreetName("Al. Eng. Prof. Cel. Gen. Mal. Ver. Dep. Sen. Brig. Alm. X"),
    "alameda engenheiro professor coronel general marechal vereador deputado senador brigadeiro almirante x");
  assert.equal(normalizeStreetName("Constructor"), "constructor");
  assert.equal(normalizeUF("constructor"), null);
});

const KENLO_MELO_ALVES = {
  codigo: "K9", unidade: "Apto 41",
  endereco: { logradouro: "R. Dr. Melo Alves", numero: "200", bairro: "Jardins", cidade: "São Paulo", estado: "SP" },
};

function zapMeloAlves(bairro: string | null) {
  return ZapXMLMapper.mapXmlItem(`<Imovel><CodigoImovel>Z9</CodigoImovel><Logradouro>Rua Doutor Melo Alves</Logradouro>
    <Numero>200</Numero><Complemento>Apto 41</Complemento>${bairro ? `<Bairro>${bairro}</Bairro>` : ""}
    <Cidade>São Paulo</Cidade><UF>SP</UF></Imovel>`);
}

test("R4-03: ZAP without neighborhood still matches Kenlo with neighborhood", () => {
  const kenlo = KenloMapper.map(KENLO_MELO_ALVES);
  const zap = zapMeloAlves(null);
  assert.notEqual(kenlo.unit.dedupe_key, zap.unit.dedupe_key, "the canonical key keeps the neighborhood segment");
  const result = UnitMatcher.match(zap.unit, [unitToMatchCandidate(kenlo.unit)]);
  assert.equal(result.review_state, "auto_matched");
  assert.equal(result.candidate_unit_id, kenlo.unit.id);
});

test("R4-03: conflicting neighborhoods keep recall but withhold auto-match", () => {
  const kenlo = KenloMapper.map(KENLO_MELO_ALVES);
  const result = UnitMatcher.match(zapMeloAlves("Pinheiros").unit, [unitToMatchCandidate(kenlo.unit)]);
  assert.equal(result.review_state, "needs_review");
  assert.ok(result.match_reasons.some((r) => r.includes("neighborhood ignored")));
});

/* R4-11 — media_phashes e bônus visual condicionado ao endereço. */

test("R4-11: media_phashes are read and the visual bonus requires non-conflicting addresses", () => {
  const unit = haddockUnit(undefined);
  const hash = computeAverageHash(LUMA);
  const incoming = Object.assign({ ...unit }, { media_phashes: [hash] });
  const sameAddress = { ...similarCandidate("unit-71", "71", unit.normalized_address_key), media_checksums: undefined, media_phashes: [hash] };
  const matched = UnitMatcher.match(incoming, [sameAddress]);
  assert.ok(matched.match_reasons.includes("Visual media match via pHash (+0.10)"), matched.match_reasons.join(" | "));

  const otherStreet = { ...sameAddress, id: "unit-bela-cintra", normalized_address_key: "br:sp:sao_paulo:cerqueira_cesar:rua_bela_cintra:100" };
  const conflicting = UnitMatcher.match(incoming, [otherStreet]);
  assert.ok(conflicting.match_reasons.some((r) => r.includes("ignored: addresses conflict")));
  assert.ok(!conflicting.match_reasons.includes("Visual media match via pHash (+0.10)"));
  assert.equal(conflicting.review_state, "confirmed_unique");
});

/* R4-04 — preço zero. */

test("R4-04: zero sale/rent prices are rejected while zero condo fee and IPTU stay valid", () => {
  assert.equal(parsePriceCentavos("0,00"), undefined);
  assert.equal(parsePriceCentavos(0), undefined);
  assert.deepEqual(parsePriceCentavos("0,00", { allowZero: true }), { amount: 0, currency: "BRL" });
  assert.deepEqual(parsePriceCentavos("R$ 1.000,00"), { amount: 100_000, currency: "BRL" });

  const csv = GenericCSVMapper.mapRow({ rua: "Rua A", numero: "1", valor: "0,00", aluguel: 0, condominio: "0,00", iptu: 0 });
  assert.equal(csv.property.asking_price, undefined);
  assert.equal(csv.property.rent_price, undefined);
  assert.deepEqual(csv.unit.condo_fee, { amount: 0, currency: "BRL" });
  assert.deepEqual(csv.unit.iptu_annual, { amount: 0, currency: "BRL" });
  const warnings = csv.unit.audit.data_quality?.warnings ?? [];
  assert.ok(warnings.includes("asking_price_zero") && warnings.includes("rent_price_zero"), warnings.join(","));

  assert.equal(KenloMapper.map({ precoVenda: "0", precoLocacao: 0 }).property.asking_price, undefined);
  const zap = ZapXMLMapper.mapXmlItem("<Imovel><PrecoVenda>0</PrecoVenda><ValorCondominio>0</ValorCondominio></Imovel>");
  assert.equal(zap.property.asking_price, undefined);
  assert.ok(zap.warnings.includes("price_zero"));
  assert.deepEqual(zap.unit.condo_fee, { amount: 0, currency: "BRL" });
});

/* R4-08 / R4-14 — XML malformado, namespaces, atributos e status. */

const TRUNCATED_FEED =
  "<Carga><Imoveis><Imovel><CodigoImovel>A1</CodigoImovel></Imovel><Imovel><CodigoImovel>A2</CodigoImovel><Titulo>Cort";

test("R4-08: truncated feeds produce diagnostics, warnings, or XmlInputError in strict mode", () => {
  const { items, diagnostics } = ZapXMLMapper.splitXmlItemsWithDiagnostics(TRUNCATED_FEED);
  assert.equal(items.length, 2);
  assert.ok(diagnostics.some((d) => d.code === "unclosed_elements"));
  assert.throws(() => ZapXMLMapper.splitXmlItems(TRUNCATED_FEED, { strict: true }), (error: unknown) =>
    error instanceof XmlInputError && error.diagnostics.some((d) => d.code === "unclosed_elements"));

  const complete = ZapXMLMapper.mapXmlItem(items[0]!);
  assert.ok(!complete.warnings.some((w) => w.startsWith("xml_malformed")));
  const truncated = ZapXMLMapper.mapXmlItem(items[1]!);
  assert.equal(truncated.property.code, "A2");
  assert.ok(truncated.warnings.includes("xml_malformed:unclosed_elements"), truncated.warnings.join(","));
  assert.ok(truncated.unit.audit.data_quality?.warnings.includes("xml_malformed:unclosed_elements"));
  assert.throws(() => ZapXMLMapper.mapXmlItem(items[1]!, { strict: true }), XmlInputError);

  const codes = (xml: string) => parseXmlDocumentWithDiagnostics(xml).diagnostics.map((d) => d.code);
  assert.ok(codes("<a></b></a>").includes("unmatched_closing_tag"));
  assert.ok(codes("<a><b").includes("unterminated_tag"));
  assert.ok(codes("<a><b></a>").includes("unclosed_elements"), "implicitly closed elements are reported");
  assert.deepEqual(codes("<a><b/>x</a>"), []);
});

test("R4-08: namespace prefixes are normalized and item attributes are preserved", () => {
  const feed = '<feed xmlns:ns="urn:x"><ns:Listing id="L-77" status="active"><ns:Title>Casa &amp; Jardim</ns:Title></ns:Listing></feed>';
  const [item] = ZapXMLMapper.splitXmlItems(feed);
  assert.ok(item?.startsWith("<ns:Listing id=\"L-77\""), String(item));
  assert.deepEqual(ZapXMLMapper.parseItem(item!).itemAttributes, { id: "L-77", status: "active" });
  const mapped = ZapXMLMapper.mapXmlItem(item!);
  assert.equal(mapped.property.code, "L-77");
  assert.equal(mapped.property.headline, "Casa & Jardim");
  assert.ok(!mapped.warnings.some((w) => w.startsWith("xml_malformed")), mapped.warnings.join(","));
});

test("R4-08/R4-14: contact blocks do not leak fields and unknown status is reported", () => {
  const scoped = ZapXMLMapper.mapXmlItem(
    "<Imovel><ContactInfo><Numero>999</Numero><Status>Vendido</Status></ContactInfo><Logradouro>Rua A</Logradouro></Imovel>",
  );
  assert.equal(scoped.unit.address?.number, null);
  assert.notEqual(scoped.property.property_status, "sold");

  const unknown = ZapXMLMapper.mapXmlItem("<Imovel><Status>Banana</Status></Imovel>");
  assert.ok(unknown.warnings.includes("status_unrecognized"));
  assert.equal(unknown.property.property_status, "draft");
});

/* R4-09 — recibo imutável, IDs determinísticos e RawStore. */

test("R4-09: deterministic ingestion ids, deep-cloned frozen payload and RawStore replay detection", () => {
  const payload = { codigo: "K1", nested: { a: 1 } };
  const input = { source_system: "kenlo" as const, source_record_id: "K1", payload, deterministic_id: true };
  const first = RawReceiver.receive(input);
  assert.match(first.ingestion_id, UUID_V5);
  assert.equal(RawReceiver.receive(input).ingestion_id, first.ingestion_id);
  assert.notEqual(RawReceiver.receive({ ...input, deterministic_id: false }).ingestion_id, first.ingestion_id);

  payload.nested.a = 2;
  assert.deepEqual(first.payload, { codigo: "K1", nested: { a: 1 } }, "the receipt never aliases the caller's object");
  assert.throws(() => { (first.payload as Record<string, unknown>)["codigo"] = "X"; }, TypeError);

  const store = new InMemoryRawStore();
  assert.equal(store.putIfAbsent(first).inserted, true);
  const replay = store.putIfAbsent(RawReceiver.receive({ ...input, payload: { codigo: "K1", nested: { a: 1 } } }));
  assert.equal(replay.inserted, false);
  assert.equal(replay.record.ingestion_id, first.ingestion_id);
  assert.equal(store.putIfAbsent(RawReceiver.receive({ ...input, payload: { codigo: "K1", nested: { a: 3 } } })).inserted, true);
  assert.equal(store.size, 2);

  const kenloPayload = { codigo: "K77", unidade: "Apto 5", fotos: [{ url: "https://cdn.example.com/a.jpg" }] };
  const a = KenloMapper.map(kenloPayload, { deterministic_ids: true });
  const b = KenloMapper.map(kenloPayload, { deterministic_ids: true });
  assert.equal(a.unit.id, b.unit.id);
  assert.equal(a.property.id, b.property.id);
  assert.equal(a.media_assets[0]?.id, b.media_assets[0]?.id);
  assert.match(a.unit.id, UUID_V5);
  assert.notEqual(KenloMapper.map(kenloPayload).unit.id, a.unit.id, "random ids remain the default");
});

/* R4-12 / R3-04 — DLQ sem PII. */

test("R4-12: DLQ redacts personal data in payload and error message without mutating the input", () => {
  const raw = {
    codigo: "K1", valor: "R$ 1.000,00", cpf: "123.456.789-09", proprietario: { nome: "Fulano" },
    contactEmail: "a@b.com", descricao: "Ligue (11) 98765-4321", nested: { owner_phone: "11 91234-5678" },
  };
  const record = DeadLetterQueue.enqueue({
    source_system: "kenlo", raw_payload: raw, error_code: "MAPPING_ERROR",
    error: new Error("CPF 123.456.789-09 inválido para joao@example.com"),
  });
  const stored = record.raw_payload as Record<string, unknown>;
  assert.equal(stored["cpf"], REDACTED_VALUE);
  assert.equal(stored["proprietario"], REDACTED_VALUE);
  assert.equal(stored["contactEmail"], REDACTED_VALUE);
  assert.deepEqual(stored["nested"], { owner_phone: REDACTED_VALUE });
  assert.ok(!String(stored["descricao"]).includes("98765"));
  assert.equal(stored["codigo"], "K1");
  assert.equal(stored["valor"], "R$ 1.000,00");
  assert.ok(!record.error_message.includes("123.456.789-09") && !record.error_message.includes("joao@"), record.error_message);
  assert.match(record.raw_payload_sha256, /^[0-9a-f]{64}$/);
  assert.equal(raw.cpf, "123.456.789-09", "input is not mutated");

  const line = DeadLetterQueue.enqueue({
    source_system: "csv_import", raw_payload: "Rua A;joao@example.com;123.456.789-09;R$ 1.000,00",
    error_code: "CORRUPT_PAYLOAD", error: "bad row",
  });
  assert.equal(line.raw_payload, `Rua A;${REDACTED_VALUE};${REDACTED_VALUE};R$ 1.000,00`);
  assert.deepEqual(redactPii({ tax_id: "1", list: [{ whatsapp: "x" }] }), { tax_id: REDACTED_VALUE, list: [{ whatsapp: REDACTED_VALUE }] });
  for (const key of ["taxId", "tax_id", "contato_whatsapp", "password", "api_token", "owners"]) assert.equal(isPiiFieldName(key), true, key);
  for (const key of ["valor", "headline", "codigo"]) assert.equal(isPiiFieldName(key), false, key);
});

test("R4-12: toSafeJSON omits the stack and terminal transitions clear the payload", () => {
  const record = DeadLetterQueue.enqueue({
    source_system: "kenlo", raw_payload: { codigo: "K2" }, error_code: "NETWORK_OR_TIMEOUT", error: new Error("timeout"),
  });
  assert.ok(record.error_stack);
  const safe = DeadLetterQueue.toSafeJSON(record);
  assert.ok(!("error_stack" in safe));
  assert.ok(!JSON.stringify(safe).includes("runtime-hardening.test.ts"));

  assert.deepEqual(DeadLetterQueue.recordRetryAttempt(record, "again").raw_payload, { codigo: "K2" });
  const resolved = DeadLetterQueue.recordRetryAttempt(record, null);
  assert.equal(resolved.raw_payload, null);
  assert.equal(resolved.raw_payload_sha256, record.raw_payload_sha256);
  const dropped = DeadLetterQueue.recordRetryAttempt(record, new Error("bad"), { error_code: "SCHEMA_VALIDATION_ERROR" });
  assert.equal(dropped.status, "dropped");
  assert.equal(dropped.raw_payload, null);

  withTempDir((dir) => {
    const file = join(dir, "bad.csv");
    writeFileSync(file, "rua;numero\nRua A;1;extra;joao@example.com\n", "utf-8");
    const result = PibrasCLI.runCsvImport(file);
    const letter = result.dead_letters?.[0];
    assert.ok(letter && !("error_stack" in letter));
    assert.ok(!JSON.stringify(result.dead_letters).includes("joao@example.com"));
  });
});

/* R4-14 — relógio injetável no polling. */

test("R4-14: recordSuccess and recordFailure accept an injected clock", () => {
  const job = PollingScheduler.createJob({ source_id: "clock", source_system: "kenlo", poll_interval_seconds: 60, base_backoff_seconds: 10 });
  const run = PollingScheduler.acquireDeltaWindow(job, { now: new Date("2030-01-01T00:00:00.000Z"), force: true });
  const done = PollingScheduler.recordSuccess(run.job, run.window!, 2, { now: new Date("2030-01-01T00:05:00.000Z") });
  assert.equal(done.last_run_finished_at, "2030-01-01T00:05:00.000Z");
  assert.equal(done.next_poll_at, "2030-01-01T00:06:00.000Z");

  const run2 = PollingScheduler.acquireDeltaWindow(done, { now: new Date("2030-01-01T00:06:00.000Z") });
  assert.ok(run2.window);
  const failed = PollingScheduler.recordFailure(run2.job, "down", { lock_token: run2.window.lock_token, now: new Date("2030-01-01T00:07:00.000Z") });
  assert.equal(failed.last_run_finished_at, "2030-01-01T00:07:00.000Z");
  assert.equal(failed.next_poll_at, "2030-01-01T00:07:10.000Z");
  assert.throws(() => PollingScheduler.recordSuccess(run2.job, run2.window!, 0, { now: new Date(NaN) }), RangeError);
});

/* R4-09 — runIngestionCycle. */

const CYCLE_NOW = new Date("2030-02-01T00:00:00.000Z");
const MOEMA = { bairro: "Moema", cidade: "São Paulo", estado: "SP" };

test("R4-09: runIngestionCycle wires scheduler, RawStore, mapper, matcher, arbitrator and DLQ with per-item isolation", async () => {
  const existing = KenloMapper.map({ codigo: "OLD-B", unidade: "Apto 21", endereco: { logradouro: "Rua Beta", numero: "20", ...MOEMA } }).unit;
  const items = [
    { payload: { codigo: "K-A", unidade: "Apto 11", endereco: { logradouro: "Rua Alfa", numero: "10", ...MOEMA } } },
    { payload: { codigo: "K-B", unidade: "Apto 21", areaUtil: 95, endereco: { logradouro: "Rua Beta", numero: "20", ...MOEMA } } },
    { payload: "garbage" },
    { payload: { codigo: "K-D", unidade: "11", endereco: { logradouro: "R. Alfa", numero: "10", ...MOEMA } } },
  ];
  const store = new InMemoryRawStore();
  const base = {
    format: "kenlo" as const,
    fetch: () => items,
    raw_store: store,
    inventory: [unitToMatchCandidate(existing)],
    current_units: { [existing.id]: { data: { usable_area_m2: 100 }, trust_tier: TRUST_TIERS.mbras_internal } },
    now: CYCLE_NOW,
  };
  const job = PollingScheduler.createJob({ source_id: "kenlo-1", source_system: "kenlo" });
  const first = await runIngestionCycle({ ...base, job });

  assert.equal(first.status, "completed");
  assert.deepEqual(first.outcomes.map((o) => o.status), ["created", "merged", "failed", "merged"]);
  assert.deepEqual({ ...first.counts }, { fetched: 4, created: 1, merged: 2, needs_review: 0, replay_skipped: 0, failed: 1 });
  assert.equal(first.dead_letters[0]?.error_code, "SCHEMA_VALIDATION_ERROR");
  assert.equal(first.outcomes[3]?.unit_id, first.outcomes[0]?.unit_id, "intra-batch duplicate merges into the unit created by item A");
  const merged = first.outcomes[1]?.arbitration;
  assert.equal(merged?.applied_data["usable_area_m2"], 100, "curated area survives a weaker source");
  assert.equal(merged?.pending_change?.proposed["usable_area_m2"], 95);
  assert.equal(first.job.status, "idle");
  assert.equal(first.job.last_records_fetched, 4);
  assert.equal(first.inventory.length, 2);

  const replay = await runIngestionCycle({ ...base, job: first.job, force: true });
  assert.deepEqual(replay.outcomes.map((o) => o.status), ["replay_skipped", "replay_skipped", "replay_skipped", "replay_skipped"]);
  assert.equal(replay.dead_letters.length, 0, "a replayed invalid item is not quarantined twice");

  const skipped = await runIngestionCycle({ ...base, job: first.job });
  assert.equal(skipped.status, "skipped");

  const broken = await runIngestionCycle({ ...base, job, fetch: () => { throw new Error("upstream 503"); } });
  assert.equal(broken.status, "fetch_failed");
  assert.equal(broken.job.consecutive_failures, 1);
  assert.equal(broken.job.last_error, "upstream 503");
});

test("R4-08/R4-09: the cycle quarantines malformed XML items as CORRUPT_PAYLOAD", async () => {
  const result = await runIngestionCycle({
    job: PollingScheduler.createJob({ source_id: "zap-1", source_system: "zap_vivareal" }),
    format: "zap_xml",
    fetch: () => [{ payload: "<Imovel><CodigoImovel>Z1</CodigoImovel><Titulo>Cort" }, { payload: "<Imovel><CodigoImovel>Z2</CodigoImovel></Imovel>" }],
    raw_store: new InMemoryRawStore(),
    inventory: [],
    now: CYCLE_NOW,
  });
  assert.deepEqual(result.outcomes.map((o) => o.status), ["failed", "created"]);
  assert.equal(result.dead_letters[0]?.error_code, "CORRUPT_PAYLOAD");
});

/* R4-05 / R4-14 — recência com tier igual e chaves perigosas. */

test("R4-05: at equal trust tier an older observation never overwrites newer data", () => {
  const base = {
    entity_type: "property" as const, entity_id: "p1",
    current_data: { headline: "Fresh headline" },
    current_trust_tier: TRUST_TIERS.external_primary,
    current_updated_at: "2026-06-01T00:00:00.000Z",
    incoming_data: { headline: "Old headline" },
    incoming_source: "kenlo" as const,
    incoming_trust_tier: TRUST_TIERS.external_primary,
  };
  const stale = SurvivorshipArbitrator.arbitrate({ ...base, incoming_observed_at: "2026-05-01T00:00:00.000Z" });
  assert.deepEqual(stale.stale_fields, ["headline"]);
  assert.equal(stale.applied_data["headline"], "Fresh headline");
  assert.equal(stale.action, "noop");

  const fresh = SurvivorshipArbitrator.arbitrate({ ...base, incoming_observed_at: "2026-07-01T00:00:00.000Z" });
  assert.equal(fresh.applied_data["headline"], "Old headline");

  const perField = SurvivorshipArbitrator.arbitrate({
    ...base, incoming_observed_at: "2026-05-15T00:00:00.000Z", current_field_updated_at: { headline: "2026-05-20T00:00:00.000Z" },
  });
  assert.deepEqual(perField.stale_fields, ["headline"]);
  assert.equal(SurvivorshipArbitrator.arbitrate(base).applied_data["headline"], "Old headline", "no timestamps: legacy behaviour");
});

test("R4-14: dangerous keys are blocked and never reach the merged object", () => {
  const incoming = JSON.parse('{"__proto__": {"polluted": true}, "constructor": "x", "prototype": 1, "headline": "ok"}') as Record<string, unknown>;
  const result = SurvivorshipArbitrator.arbitrate({
    entity_type: "property", entity_id: "p1", current_data: { headline: "old" }, current_trust_tier: TRUST_TIERS.external_primary,
    incoming_data: incoming, incoming_source: "kenlo", incoming_trust_tier: TRUST_TIERS.external_primary,
  });
  assert.deepEqual([...result.blocked_fields].sort(), ["__proto__", "constructor", "prototype"]);
  assert.equal(result.applied_data["headline"], "ok");
  assert.equal(Object.getPrototypeOf(result.applied_data), Object.prototype);
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined);

  const created = SurvivorshipArbitrator.arbitrate({
    entity_type: "property", entity_id: null, current_data: null, current_trust_tier: null,
    incoming_data: incoming, incoming_source: "kenlo", incoming_trust_tier: TRUST_TIERS.external_primary,
  });
  assert.ok(!Object.hasOwn(created.applied_data, "__proto__"));
  assert.ok(created.blocked_fields.includes("__proto__"));
});

/* R4-10 — uploader. */

test("R4-10: upload size has an absolute ceiling and magic bytes are verified on request", () => {
  const upload = (file: Buffer, contentType: string, extra: Record<string, unknown> = {}) => MediaUploader.processUpload({
    file_buffer: file, original_filename: "f", content_type: contentType, scope: "property", entity_id: "prop-1",
    provenance: PROVENANCE, ...extra,
  });
  assert.equal(MAX_ALLOWED_SIZE_BYTES, 50 * 1024 * 1024);
  assert.throws(() => upload(Buffer.from("img"), "image/jpeg", { max_size_bytes: MAX_ALLOWED_SIZE_BYTES + 1 }), MediaUploadError);
  assert.throws(() => upload(Buffer.alloc(11, 1), "image/jpeg", { max_size_bytes: 10 }), MediaUploadError);
  assert.doesNotThrow(() => upload(Buffer.from("img"), "image/jpeg"), "legacy callers without verification still work");

  assert.throws(() => upload(Buffer.from("img"), "image/jpeg", { verify_magic_bytes: true }), MediaUploadError);
  const samples: Array<[Buffer, string]> = [
    [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), "image/jpeg"],
    [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), "image/png"],
    [Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]), "image/webp"],
    [Buffer.from("%PDF-1.7\n"), "application/pdf"],
    [Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(4)]), "video/mp4"],
  ];
  for (const [bytes, mime] of samples) {
    assert.equal(verifyMagicBytes(bytes, mime), true, mime);
    assert.doesNotThrow(() => upload(bytes, mime, { verify_magic_bytes: true }), mime);
  }
  assert.equal(verifyMagicBytes(Buffer.from("%PDF-1.7"), "image/png"), false, "a PDF is not a PNG");
  assert.equal(verifyMagicBytes(Buffer.from("x"), "constructor"), false);
  assert.equal(isSupportedMediaContentType("constructor"), false);
});

/* R4-14 / R4-10 — processor: timeout e watermark encadeado. */

test("R4-14: stale processing jobs are detected and released", () => {
  const [job] = MediaProcessor.createImagePipeline({ media_asset_id: "a7", storage_key: "property/p/a.jpg" });
  const t0 = Date.parse("2030-01-01T00:00:00.000Z");
  const claimed = MediaProcessor.markProcessing(job!, { now: new Date(t0) });
  assert.equal(MediaProcessor.isJobStale(claimed, { now: new Date(t0 + 10 * 60_000) }), false);
  assert.equal(MediaProcessor.isJobStale(claimed, { now: new Date(t0 + 16 * 60_000) }), true);
  assert.equal(MediaProcessor.isJobStale(claimed, { now: new Date(t0 + 2 * 60_000), timeout_seconds: 60 }), true);
  assert.equal(MediaProcessor.isJobStale(job!), false, "pending jobs are never stale");
  const released = MediaProcessor.releaseStaleJob(claimed, { now: new Date(t0 + 16 * 60_000) });
  assert.equal(released.status, "pending");
  assert.equal(released.attempts, 1);
  assert.equal(released.started_at, null);
  assert.match(released.error ?? "", /timeout/);
});

test("R4-10/R4-14: watermark is chained to the resized variant via depends_on_job_id", () => {
  const params = { media_asset_id: "a9", storage_key: "property/p/a.jpg", watermark_channel: "portal" as const };
  const jobs = MediaProcessor.createImagePipeline(params);
  assert.equal(jobs.length, 6);
  const gallery = jobs.find((j) => j.job_type === "resize" && j.params.target_width === 1200)!;
  const watermark = jobs.find((j) => j.job_type === "watermark")!;
  assert.equal(watermark.depends_on_job_id, gallery.id);
  assert.equal(MediaProcessor.isRunnable(watermark, jobs), false);
  assert.equal(MediaProcessor.resolveInputKey(watermark, jobs), null);
  assert.throws(() => MediaProcessor.markProcessing(watermark, { jobs }), ProcessingJobStateError);

  const doneGallery = MediaProcessor.recordSuccess(MediaProcessor.markProcessing(gallery), {
    output_storage_key: "property/p/a_gallery.webp", output_url: "https://cdn.example.org/property/p/a_gallery.webp",
  });
  const updated = jobs.map((j) => (j.id === gallery.id ? doneGallery : j));
  assert.equal(MediaProcessor.isRunnable(watermark, updated), true);
  assert.equal(MediaProcessor.resolveInputKey(watermark, updated), "property/p/a_gallery.webp");
  assert.deepEqual(MediaProcessor.filterNewJobs(jobs, MediaProcessor.createImagePipeline(params)), [], "chained keys stay idempotent");
  assert.equal(MediaProcessor.createImagePipeline({ ...params, watermark_channel: "crm" }).length, 5);
});

/* R6-01 / R6-07 — CLI empacotável e multi-entidade. */

test("R6-01: the CLI entrypoint starts with a node shebang", () => {
  const firstLine = readFileSync(join(process.cwd(), "src/cli/pibras-cli.ts"), "utf-8").split("\n")[0];
  assert.equal(firstLine, "#!/usr/bin/env node");
});

test("R6-07: validate --entity covers every exported entity schema", () => {
  const entities = listValidatableEntities();
  for (const name of ["Property", "Unit", "Building", "Listing", "ExposurePolicy", "DataSubjectRequest", "SharingEvent", "Party", "Ownership", "MediaAsset"]) {
    assert.ok(entities.includes(name), `${name} missing from ${entities.join(",")}`);
  }

  withTempDir((dir) => {
    const listing = {
      id: "00000000-0000-4000-8000-0000000000a1", property_id: "00000000-0000-4000-8000-0000000000a2",
      channel_id: "00000000-0000-4000-8000-0000000000a3", locale: "pt-BR", transaction_type: "sale",
      price_display: "on_request", address_display: "approximate", media_selection: [], listing_status: "draft",
      provenance: PROVENANCE, audit: { created_at: NOW, updated_at: NOW, version: 1, record_state: "draft" },
    };
    const listingFile = join(dir, "listing.json");
    writeFileSync(listingFile, JSON.stringify([listing]));
    const valid = PibrasCLI.runValidate(listingFile, { entity: "Listing" });
    assert.equal(valid.success, true, JSON.stringify(valid.output));

    writeFileSync(listingFile, JSON.stringify({ ...listing, price_display: "hidden" }));
    const invalid = PibrasCLI.runValidate(listingFile, { entity: "Listing" });
    assert.equal(invalid.success, false);
    const issues = (invalid.output as { issues: Array<{ entity: string; path: string }> }).issues;
    assert.ok(issues.some((i) => i.entity === "Listing" && i.path === "price_display"), JSON.stringify(issues));

    const policyFile = join(dir, "policy.json");
    writeFileSync(policyFile, JSON.stringify(publicPolicy()));
    assert.equal(PibrasCLI.runValidate(policyFile, { entity: "ExposurePolicy" }).success, true);
    writeFileSync(policyFile, JSON.stringify({ ...publicPolicy(), default_decision: "maybe" }));
    assert.equal(PibrasCLI.runValidate(policyFile, { entity: "ExposurePolicy" }).success, false);
    assert.equal(PibrasCLI.runValidate(policyFile, { entity: "Property" }).success, false, "a policy is not a Property");

    const unknown = PibrasCLI.runValidate(policyFile, { entity: "Nope" });
    assert.equal(unknown.success, false);
    assert.match(unknown.message, /Available: .*ExposurePolicy/);
    assert.equal(runPibrasCli(["validate", policyFile, "--entity"]), 1, "flag without a value is a usage error");
  });
});

test("F4-N1 (mappers): embedded tower in CSV, Kenlo and ZAP XML propagates into unit.tower and dedupe_key", () => {
  const csv1 = GenericCSVMapper.mapRow({
    rua: "Rua Haddock Lobo",
    numero: "595",
    bairro: "Jardins",
    cidade: "São Paulo",
    uf: "SP",
    unidade: "Torre 1 Apto 71",
  });
  const csv2 = GenericCSVMapper.mapRow({
    rua: "Rua Haddock Lobo",
    numero: "595",
    bairro: "Jardins",
    cidade: "São Paulo",
    uf: "SP",
    unidade: "Torre 2 Apto 71",
  });
  assert.equal(csv1.unit.tower, "1");
  assert.equal(csv1.unit.unit_number, "71");
  assert.equal(csv2.unit.tower, "2");
  assert.notEqual(csv1.unit.dedupe_key, csv2.unit.dedupe_key);
  assert.match(csv1.unit.dedupe_key ?? "", /:t:1:u:71$/);
  assert.match(csv2.unit.dedupe_key ?? "", /:t:2:u:71$/);

  const match = UnitMatcher.match(csv1.unit, [unitToMatchCandidate(csv2.unit)]);
  assert.notEqual(match.review_state, "auto_matched");

  const kenlo = KenloMapper.map({
    codigo: "K-T2-71",
    endereco: {
      logradouro: "Rua Haddock Lobo",
      numero: "595",
      bairro: "Jardins",
      cidade: "São Paulo",
      estado: "SP",
    },
    unidade: "Bloco B Apto 71",
  });
  assert.equal(kenlo.unit.tower, "B");
  assert.equal(kenlo.unit.unit_number, "71");
  assert.match(kenlo.unit.dedupe_key ?? "", /:t:b:u:71$/);

  const zap = ZapXMLMapper.mapXmlItem(`<Imovel>
    <CodigoImovel>Z-T1-71</CodigoImovel>
    <Endereco>Rua Haddock Lobo</Endereco>
    <Numero>595</Numero>
    <Complemento>Torre 1 Apto 71</Complemento>
    <Bairro>Jardins</Bairro>
    <Cidade>São Paulo</Cidade>
    <UF>SP</UF>
  </Imovel>`);
  assert.equal(zap.unit.tower, "1");
  assert.equal(zap.unit.unit_number, "71");
  assert.match(zap.unit.dedupe_key ?? "", /:t:1:u:71$/);
});
