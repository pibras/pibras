/**
 * Ciclo de ingestão de referência (R4-09): liga as peças do motor runtime
 * numa execução idempotente e com falha isolada por item.
 *
 *   PollingScheduler (janela delta + lease)
 *     -> fetch da origem
 *     -> RawStore.putIfAbsent (replay de mesma fonte/id/digest é descartado)
 *     -> mapper (CSV, Kenlo ou ZAP XML)
 *     -> UnitMatcher (contra o inventário + itens já criados no ciclo)
 *     -> SurvivorshipArbitrator (só para auto_matched com estado atual conhecido)
 *     -> DeadLetterQueue (qualquer falha de item, com PII redigida)
 *
 * Nada aqui persiste por conta própria: o chamador fornece o RawStore e grava
 * o resultado (job atualizado, inventário, DLQ) onde quiser.
 */
import type { SourceSystem, TrustTier, Unit } from "../../types/mbras.ts";
import { PollingScheduler, type DeltaWindow, type PollingJobState } from "./polling-scheduler.ts";
import { RawReceiver, type IngestionReceipt, type RawPayload, type RawStore } from "./raw-receiver.ts";
import { DeadLetterQueue, type DeadLetterRecord, type DLQErrorCode } from "./dlq.ts";
import { GenericCSVMapper } from "./mappers/generic-csv-mapper.ts";
import { KenloMapper, type KenloRawPayload } from "./mappers/kenlo-mapper.ts";
import { ZapXMLMapper, XmlInputError } from "./mappers/zap-xml-mapper.ts";
import { UnitMatcher, type MatchResult, type UnitMatchCandidate } from "../dedupe/matcher.ts";
import { SurvivorshipArbitrator, type ArbitrationResult } from "../survivorship/arbitrator.ts";

export type IngestionFormat = "csv" | "kenlo" | "zap_xml";

export interface IngestionCycleItem {
  /** Linha CSV ou registro Kenlo (objeto), ou fragmento XML de um imóvel (string). */
  payload: Record<string, unknown> | string;
  /** Identificador na origem (código Kenlo, id do anúncio, "line-12"). */
  source_record_id?: string | null | undefined;
  /**
   * Quando a origem observou/alterou o registro (ISO 8601). Na arbitragem, com
   * tier igual, uma observação mais antiga não sobrescreve o valor atual.
   */
  observed_at?: string | null | undefined;
}

/** Estado canônico atual de uma unidade do inventário, usado na arbitragem. */
export interface CurrentUnitState {
  data: Record<string, unknown>;
  trust_tier: TrustTier;
  updated_at?: string | null | undefined;
  field_tiers?: Record<string, TrustTier> | null | undefined;
}

export interface IngestionCycleInput {
  job: PollingJobState;
  format: IngestionFormat;
  /** Busca os itens da janela delta. Uma exceção aqui vira recordFailure do job. */
  fetch: (window: DeltaWindow) => Promise<readonly IngestionCycleItem[]> | readonly IngestionCycleItem[];
  raw_store: RawStore;
  inventory: readonly UnitMatchCandidate[];
  /** Estado atual por id de unidade; sem ele, auto_matched não é arbitrado. */
  current_units?: Readonly<Record<string, CurrentUnitState>> | undefined;
  now?: Date | undefined;
  /** UUID do lote (sync_batch_id). */
  batch_id?: string | undefined;
  /** Rejeita (para a DLQ) itens XML malformados em vez de mapeá-los com aviso. Padrão true. */
  xml_strict?: boolean | undefined;
  force?: boolean | undefined;
}

export type CycleItemStatus = "created" | "merged" | "needs_review" | "replay_skipped" | "failed";

export interface CycleItemOutcome {
  index: number;
  source_record_id: string | null;
  status: CycleItemStatus;
  payload_sha256: string | null;
  unit_id?: string | undefined;
  match?: MatchResult | undefined;
  arbitration?: ArbitrationResult | undefined;
  dead_letter_id?: string | undefined;
  note?: string | undefined;
}

export interface IngestionCycleResult {
  status: "skipped" | "completed" | "fetch_failed";
  job: PollingJobState;
  window: DeltaWindow | null;
  outcomes: CycleItemOutcome[];
  dead_letters: DeadLetterRecord[];
  /** Inventário de entrada mais as unidades criadas neste ciclo. */
  inventory: UnitMatchCandidate[];
  counts: Record<CycleItemStatus, number> & { fetched: number };
}

const SOURCE_BY_FORMAT: Readonly<Record<IngestionFormat, SourceSystem>> = {
  csv: "csv_import",
  kenlo: "kenlo",
  zap_xml: "zap_vivareal",
};

/** Campos da unidade submetidos à arbitragem num merge. */
const ARBITRATED_UNIT_FIELDS = [
  "property_type", "usable_area_m2", "total_area_m2", "lot_area_m2", "bedrooms", "suites",
  "bathrooms", "parking_spaces", "features", "condo_fee", "iptu_annual", "floor",
] as const;

interface MappedUnit {
  unit: Unit;
  receipt: IngestionReceipt;
}

function hasExpectedShape(format: IngestionFormat, payload: unknown): boolean {
  if (format === "zap_xml") return typeof payload === "string";
  return payload !== null && typeof payload === "object" && !Array.isArray(payload);
}

/**
 * Payload exatamente como o mapper o registra, para que o digest do ciclo
 * coincida com o do mapper. Formato inválido também é registrado (com o valor
 * textual), para que a reentrega do mesmo item inválido seja replay e não
 * gere outra entrada na DLQ.
 */
function receiptPayload(format: IngestionFormat, payload: unknown): RawPayload {
  if (!hasExpectedShape(format, payload)) {
    return { unexpected_item: typeof payload === "string" ? payload : JSON.stringify(payload) ?? String(payload) };
  }
  if (format === "zap_xml") return { raw_xml: payload as string };
  return payload as Record<string, unknown>;
}

function assertPayloadShape(format: IngestionFormat, payload: unknown): void {
  if (!hasExpectedShape(format, payload)) {
    throw new TypeError(format === "zap_xml" ? "XML item must be a string" : `${format} item must be a JSON object`);
  }
}

function mapItem(format: IngestionFormat, item: IngestionCycleItem, input: IngestionCycleInput): MappedUnit {
  const batch = input.batch_id ? { batch_id: input.batch_id } : {};
  if (format === "csv") {
    const mapped = GenericCSVMapper.mapRow(item.payload as Record<string, unknown>, {
      ...batch, deterministic_ids: true, source_record_id: item.source_record_id ?? undefined,
    });
    return { unit: mapped.unit, receipt: mapped.raw_receipt };
  }
  if (format === "kenlo") {
    const mapped = KenloMapper.map(item.payload as KenloRawPayload, { ...batch, deterministic_ids: true });
    return { unit: mapped.unit, receipt: mapped.raw_receipt };
  }
  const mapped = ZapXMLMapper.mapXmlItem(item.payload as string, {
    ...batch, deterministic_ids: true, strict: input.xml_strict !== false,
  });
  return { unit: mapped.unit, receipt: mapped.raw_receipt };
}

function sourceRecordId(format: IngestionFormat, item: IngestionCycleItem): string | null {
  if (item.source_record_id) return item.source_record_id;
  if (format === "kenlo" && typeof item.payload === "object" && item.payload !== null) {
    const code = (item.payload as Record<string, unknown>)["codigo"];
    if (typeof code === "string" || typeof code === "number") return String(code);
  }
  return null;
}

/** Converte a unidade criada em candidato, para deduplicar itens repetidos no mesmo lote. */
export function unitToMatchCandidate(unit: Unit): UnitMatchCandidate {
  return {
    id: unit.id,
    matricula: unit.matricula ?? null,
    dedupe_key: unit.dedupe_key ?? null,
    normalized_address_key: unit.normalized_address_key ?? null,
    usable_area_m2: unit.usable_area_m2 ?? null,
    bedrooms: unit.bedrooms ?? null,
    suites: unit.suites ?? null,
    parking_spaces: unit.parking_spaces ?? null,
    unit_number: unit.unit_number ?? null,
    tower: unit.tower ?? null,
    iptu_annual_amount: unit.iptu_annual?.amount ?? null,
    condo_fee_amount: unit.condo_fee?.amount ?? null,
  };
}

function arbitratedFields(unit: Unit): Record<string, unknown> {
  const record = unit as unknown as Record<string, unknown>;
  return Object.fromEntries(ARBITRATED_UNIT_FIELDS.filter((field) => record[field] !== undefined).map((field) => [field, record[field]]));
}

function errorCodeFor(error: unknown): DLQErrorCode {
  if (error instanceof XmlInputError) return "CORRUPT_PAYLOAD";
  if (error instanceof TypeError) return "SCHEMA_VALIDATION_ERROR";
  return "MAPPING_ERROR";
}

function emptyCounts(fetched: number): IngestionCycleResult["counts"] {
  return { fetched, created: 0, merged: 0, needs_review: 0, replay_skipped: 0, failed: 0 };
}

/**
 * Executa um ciclo de ingestão. Falha de um item vai para a DLQ e não
 * interrompe os demais; falha do fetch registra recordFailure no job.
 *
 * Idempotência: o RawStore guarda (fonte, id, digest) antes do mapeamento.
 * Uma reentrega idêntica (overlap da janela, webhook repetido) é
 * `replay_skipped`, inclusive se a primeira entrega falhou — esse item já
 * está na DLQ, que é a dona do reprocessamento.
 */
export async function runIngestionCycle(input: IngestionCycleInput): Promise<IngestionCycleResult> {
  const now = input.now;
  const acquired = PollingScheduler.acquireDeltaWindow(input.job, { now, force: input.force });
  const inventory: UnitMatchCandidate[] = [...input.inventory];
  if (!acquired.window) {
    return { status: "skipped", job: acquired.job, window: null, outcomes: [], dead_letters: [], inventory, counts: emptyCounts(0) };
  }
  const window = acquired.window;

  let items: readonly IngestionCycleItem[];
  try {
    const fetched = await input.fetch(window);
    items = Array.isArray(fetched) ? fetched : [];
  } catch (error) {
    const failedJob = PollingScheduler.recordFailure(acquired.job, error instanceof Error ? error : String(error), {
      lock_token: window.lock_token, now,
    });
    return { status: "fetch_failed", job: failedJob, window, outcomes: [], dead_letters: [], inventory, counts: emptyCounts(0) };
  }

  const outcomes: CycleItemOutcome[] = [];
  const deadLetters: DeadLetterRecord[] = [];
  for (const [index, item] of items.entries()) {
    const outcome = await processItem(input, item, index, inventory, deadLetters);
    outcomes.push(outcome);
  }

  const counts = outcomes.reduce((acc, outcome) => ({ ...acc, [outcome.status]: acc[outcome.status] + 1 }), emptyCounts(items.length));
  const job = PollingScheduler.recordSuccess(acquired.job, window, items.length, { now });
  return { status: "completed", job, window, outcomes, dead_letters: deadLetters, inventory, counts };
}

async function processItem(
  input: IngestionCycleInput,
  item: IngestionCycleItem,
  index: number,
  inventory: UnitMatchCandidate[],
  deadLetters: DeadLetterRecord[],
): Promise<CycleItemOutcome> {
  const format = input.format;
  const sourceSystem = SOURCE_BY_FORMAT[format];
  const recordId = sourceRecordId(format, item);
  let digest: string | null = null;
  try {
    const receipt = RawReceiver.receive({
      source_system: sourceSystem,
      source_record_id: format === "zap_xml" ? undefined : recordId,
      payload: receiptPayload(format, item?.payload),
      sync_batch_id: input.batch_id,
      deterministic_id: true,
      now: input.now,
    });
    digest = receipt.payload_sha256;
    const stored = await input.raw_store.putIfAbsent(receipt);
    if (!stored.inserted) {
      return { index, source_record_id: recordId, status: "replay_skipped", payload_sha256: digest, note: `already stored as ${stored.record.ingestion_id}` };
    }
    assertPayloadShape(format, item.payload);

    const mapped = mapItem(format, item, input);
    const match = UnitMatcher.match(mapped.unit, inventory);
    return resolveMatch(input, mapped, match, { index, recordId, digest, observedAt: item.observed_at ?? null }, inventory);
  } catch (error) {
    const record = DeadLetterQueue.enqueue({
      source_system: sourceSystem,
      source_record_id: recordId ?? `item-${index}`,
      sync_batch_id: input.batch_id,
      raw_payload: item && (typeof item.payload === "string" || (typeof item.payload === "object" && item.payload !== null))
        ? item.payload
        : String(item?.payload),
      error_code: errorCodeFor(error),
      error: error instanceof Error ? error : String(error),
    });
    deadLetters.push(record);
    return { index, source_record_id: recordId, status: "failed", payload_sha256: digest, dead_letter_id: record.id };
  }
}

function resolveMatch(
  input: IngestionCycleInput,
  mapped: MappedUnit,
  match: MatchResult,
  ctx: { index: number; recordId: string | null; digest: string; observedAt: string | null },
  inventory: UnitMatchCandidate[],
): CycleItemOutcome {
  const base = { index: ctx.index, source_record_id: ctx.recordId, payload_sha256: ctx.digest, match };
  if (match.review_state === "confirmed_unique" || match.candidate_unit_id === null) {
    inventory.push(unitToMatchCandidate(mapped.unit));
    return { ...base, status: "created", unit_id: mapped.unit.id };
  }
  if (match.review_state !== "auto_matched") {
    return { ...base, status: "needs_review", unit_id: match.candidate_unit_id, note: "held for human review; not merged" };
  }

  const targetId = match.candidate_unit_id;
  const current = input.current_units && Object.hasOwn(input.current_units, targetId) ? input.current_units[targetId] : undefined;
  if (!current) {
    return { ...base, status: "merged", unit_id: targetId, note: "current unit state not supplied; arbitration skipped" };
  }
  const arbitration = SurvivorshipArbitrator.arbitrate({
    entity_type: "unit",
    entity_id: targetId,
    current_data: current.data,
    current_trust_tier: current.trust_tier,
    current_field_tiers: current.field_tiers ?? null,
    current_updated_at: current.updated_at ?? null,
    incoming_data: arbitratedFields(mapped.unit),
    incoming_source: mapped.receipt.source_system,
    incoming_trust_tier: mapped.receipt.trust_tier,
    incoming_observed_at: ctx.observedAt,
    ingestion_record_id: mapped.receipt.ingestion_id,
  });
  return { ...base, status: "merged", unit_id: targetId, arbitration };
}
