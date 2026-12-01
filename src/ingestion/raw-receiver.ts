import { createHash, randomUUID } from "node:crypto";
import type { SourceSystem, TrustTier, Provenance } from "../../types/mbras.ts";
import { TRUST_TIERS } from "../../types/mbras.ts";

export type RawPayload = Record<string, unknown> | Array<Record<string, unknown>>;

export interface RawIngestionPayload {
  source_system: SourceSystem;
  source_record_id?: string | null | undefined;
  source_url?: string | null | undefined;
  payload: RawPayload;
  ingested_by?: string | null | undefined;
  sync_batch_id?: string | null | undefined;
  /**
   * Deriva `ingestion_id` de (source_system, source_record_id, digest) por
   * UUIDv5 em vez de sortear: reprocessar o mesmo payload gera o mesmo ID.
   */
  deterministic_id?: boolean | undefined;
  /** Relógio injetável (testes e reprocessamento). */
  now?: Date | undefined;
}

export interface IngestionReceipt {
  ingestion_id: string;
  source_system: SourceSystem;
  source_record_id?: string | null | undefined;
  payload_sha256: string;
  record_count: number;
  trust_tier: TrustTier;
  ingested_at: string;
  provenance: Provenance;
  /** Cópia profunda e congelada do payload recebido. */
  payload: RawPayload;
}

/**
 * Resolves default trust tier based on source system.
 * Lower number = higher trust authority.
 */
export function resolveSourceTrustTier(source: SourceSystem): TrustTier {
  switch (source) {
    case "mbras_internal":
    case "manual":
      return TRUST_TIERS.mbras_internal;
    case "twenty_crm":
      return TRUST_TIERS.twenty_crm;
    case "kenlo":
    case "vista":
    case "jetimob":
    case "imobzi":
    case "tecimob":
    case "orulo":
      return TRUST_TIERS.external_primary;
    case "zap_vivareal":
    case "olx":
    case "xml_generic":
      return TRUST_TIERS.xml_feed;
    case "csv_import":
    case "excel_import":
    default:
      return TRUST_TIERS.spreadsheet_import;
  }
}

/**
 * Computes SHA-256 deterministic hash of payload.
 */
export function computePayloadDigest(data: unknown): string {
  // JSON.stringify(value, arrayOfKeys) trata o array como *filtro de chaves*,
  // que só se aplica ao nível superior: valores aninhados eram descartados e
  // payloads distintos colidiam. Serializamos com chaves ordenadas em todos os
  // níveis para obter um digest determinístico e sensível ao conteúdo inteiro.
  return createHash("sha256").update(stableStringify(data)).digest("hex");
}

/** Serializa com ordenação estável de chaves em qualquer profundidade. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(",")}}`;
}

/** Namespace UUID fixo do padrão para IDs derivados (UUIDv5, RFC 9562). */
export const PIBRAS_ID_NAMESPACE = "3f1d9c52-7a4e-5b08-9c6d-2e8a41f0b7d3";

/** UUIDv5 (SHA-1 sobre namespace + nome). Uso de identificação, não de segurança. */
export function uuidV5(name: string, namespace: string = PIBRAS_ID_NAMESPACE): string {
  const namespaceBytes = Buffer.from(namespace.replace(/-/g, ""), "hex");
  if (namespaceBytes.length !== 16) throw new RangeError(`Invalid UUID namespace '${namespace}'`);
  const hash = createHash("sha1").update(Buffer.concat([namespaceBytes, Buffer.from(name, "utf8")])).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Separador de campos do nome UUIDv5 (Unit Separator, nunca aparece em IDs). */
const ID_FIELD_SEPARATOR = "\u001f";

/** ID de ingestão estável para (fonte, id na origem, digest do payload). */
export function deriveIngestionId(sourceSystem: SourceSystem, sourceRecordId: string | null | undefined, payloadSha256: string): string {
  return uuidV5(["ingestion", sourceSystem, sourceRecordId ?? "", payloadSha256].join(ID_FIELD_SEPARATOR));
}

/** ID de entidade estável derivado do recibo ("unit", "property", "media:0"...). */
export function deriveEntityId(receipt: Pick<IngestionReceipt, "ingestion_id">, kind: string): string {
  return uuidV5(["entity", receipt.ingestion_id, kind].join(ID_FIELD_SEPARATOR));
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/**
 * Cópia profunda e congelada: o recibo nunca compartilha referência com o
 * objeto do chamador, e consumidores não conseguem alterá-lo depois.
 */
function snapshotPayload(payload: RawPayload): RawPayload {
  let copy: unknown;
  try {
    copy = structuredClone(payload);
  } catch {
    // Valores não clonáveis (funções, símbolos): mantém só a parte JSON.
    copy = JSON.parse(JSON.stringify(payload) ?? "null");
  }
  return deepFreeze((copy ?? {}) as RawPayload);
}

/**
 * Recebedor de ingestão: calcula o digest SHA-256 do payload, resolve o tier
 * de confiança da fonte e monta a proveniência.
 *
 * Este módulo NÃO persiste nada. `raw_payload_ref` é uma referência lógica
 * ("ingestion://<id>/<digest>") que só resolve se o chamador gravar o recibo
 * em um RawStore (ver InMemoryRawStore) ou em armazenamento equivalente.
 * O payload devolvido é uma cópia profunda e congelada.
 */
export class RawReceiver {
  public static receive(input: RawIngestionPayload): IngestionReceipt {
    const now = (input.now ?? new Date()).toISOString();
    const payload = snapshotPayload(input.payload);
    const digest = computePayloadDigest(payload);
    const count = Array.isArray(payload) ? payload.length : 1;
    const tier = resolveSourceTrustTier(input.source_system);
    const ingestionId = input.deterministic_id === true
      ? deriveIngestionId(input.source_system, input.source_record_id, digest)
      : randomUUID();

    const provenance: Provenance = {
      source_system: input.source_system,
      source_record_id: input.source_record_id ?? null,
      source_url: input.source_url ?? null,
      trust_tier: tier,
      ingested_at: now,
      ingested_by: input.ingested_by ?? null,
      sync_batch_id: input.sync_batch_id ?? null,
      raw_payload_ref: `ingestion://${ingestionId}/${digest}`,
    };

    return {
      ingestion_id: ingestionId,
      source_system: input.source_system,
      source_record_id: input.source_record_id ?? null,
      payload_sha256: digest,
      record_count: count,
      trust_tier: tier,
      ingested_at: now,
      provenance,
      payload,
    };
  }
}

/* ------------------------------------------------------------------ *
 * RawStore — porta de armazenamento do payload bruto com detecção de replay.
 * ------------------------------------------------------------------ */

export interface RawStoreRecord {
  /** Chave de replay: fonte + id na origem + digest do payload. */
  key: string;
  ingestion_id: string;
  source_system: SourceSystem;
  source_record_id: string | null;
  payload_sha256: string;
  payload: RawPayload;
  stored_at: string;
}

export interface RawStorePutResult {
  /** false quando a mesma chave já existia (replay). */
  inserted: boolean;
  /** Registro armazenado (o original, em caso de replay). */
  record: RawStoreRecord;
}

/**
 * Porta de persistência do payload bruto. `putIfAbsent` é a operação atômica
 * de idempotência: grava só se a chave ainda não existir. Implementações
 * remotas (Postgres, R2) podem devolver Promise.
 */
export interface RawStore {
  putIfAbsent(receipt: IngestionReceipt): RawStorePutResult | Promise<RawStorePutResult>;
  get(key: string): RawStoreRecord | undefined | Promise<RawStoreRecord | undefined>;
}

/** Chave de replay de um recibo: a mesma versão do mesmo registro da mesma fonte. */
export function rawStoreKey(receipt: Pick<IngestionReceipt, "source_system" | "source_record_id" | "payload_sha256">): string {
  return [receipt.source_system, receipt.source_record_id ?? "", receipt.payload_sha256].join(ID_FIELD_SEPARATOR);
}

/** RawStore em memória, para testes e para o ciclo de referência. */
export class InMemoryRawStore implements RawStore {
  private readonly records = new Map<string, RawStoreRecord>();

  public putIfAbsent(receipt: IngestionReceipt): RawStorePutResult {
    const key = rawStoreKey(receipt);
    const existing = this.records.get(key);
    if (existing) return { inserted: false, record: existing };
    const record: RawStoreRecord = Object.freeze({
      key,
      ingestion_id: receipt.ingestion_id,
      source_system: receipt.source_system,
      source_record_id: receipt.source_record_id ?? null,
      payload_sha256: receipt.payload_sha256,
      payload: snapshotPayload(receipt.payload),
      stored_at: receipt.ingested_at,
    });
    this.records.set(key, record);
    return { inserted: true, record };
  }

  public get(key: string): RawStoreRecord | undefined {
    return this.records.get(key);
  }

  public get size(): number {
    return this.records.size;
  }
}
