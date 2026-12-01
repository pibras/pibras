import { createHash, randomUUID } from "node:crypto";
import type {
  SharingEvent,
  ChannelType,
} from "../../types/mbras.ts";
import type { FeedItemInput, FeedSkippedItem } from "./portal-xml-generator.ts";
import { PortalXMLGenerator } from "./portal-xml-generator.ts";

/** Referências de governança LGPD exigidas por todo SharingEvent (DDL `sharing_event`). */
export interface SharingGovernance {
  tenant_id: string;
  partner_relationship_id: string;
  processing_purpose_id: string;
  legal_basis_assessment_id: string;
  field_allowlist_id: string;
  field_allowlist_version: number;
  /** Allowlist contratual: só estes campos (além dos estruturais) saem do hub. */
  allowed_fields: string[];
  /**
   * Chave de idempotência do chamador (`UNIQUE(tenant_id, correlation_id)`): o
   * reenvio do mesmo lote reaproveita o id e o ledger não duplica o evento.
   * Ausente = id aleatório por chamada (sem idempotência entre tentativas).
   */
  correlation_id?: string | undefined;
  /**
   * `false` = payload apenas autorizado/produzido; o transporte confirma a
   * entrega depois (status `authorized`). Ausente ou `true` = `delivered`,
   * mantido por compatibilidade com chamadores que já entregam em linha.
   */
  delivery_confirmed?: boolean | undefined;
}

export interface DispatchParams extends SharingGovernance {
  channel_type: ChannelType;
  items: FeedItemInput[];
  caller_role?: string | undefined;
  /** Exige itens publicados e fora de rascunho (recomendado em canais públicos). */
  require_published?: boolean | undefined;
  /** Formato do payload (padrão: `pibras`). */
  format?: "pibras" | "zap" | undefined;
}

export interface DispatchResult {
  sharing_event: SharingEvent;
  /** Itens efetivamente emitidos no payload. */
  record_count: number;
  payload: string;
  channel_type: ChannelType;
  /** Itens não emitidos (política, status de publicação) e o motivo. */
  skipped: FeedSkippedItem[];
}

/** failure_code registrado quando nenhum item pôde ser emitido. */
export const DISPATCH_NO_PUBLISHABLE_ITEMS = "NO_PUBLISHABLE_ITEMS";

const MAX_CORRELATION_ID_LENGTH = 256;

/** Valida as referências de governança antes de qualquer payload ser produzido. */
export function assertSharingGovernance(governance: SharingGovernance, owner: string): void {
  const ids = [
    "tenant_id", "partner_relationship_id", "processing_purpose_id", "legal_basis_assessment_id", "field_allowlist_id",
  ] as const;
  for (const key of ids) {
    if (typeof governance[key] !== "string" || governance[key].trim() === "") {
      throw new TypeError(`${owner}: ${key} must be a non-empty string`);
    }
  }
  if (!Number.isInteger(governance.field_allowlist_version) || governance.field_allowlist_version < 1) {
    throw new TypeError(`${owner}: field_allowlist_version must be a positive integer`);
  }
  if (!Array.isArray(governance.allowed_fields) || governance.allowed_fields.length === 0) {
    throw new TypeError(`${owner}: allowed_fields must be a non-empty array (SharingEvent requires at least one field)`);
  }
  if (governance.allowed_fields.some((field) => typeof field !== "string" || field.trim().length === 0)) {
    throw new TypeError(`${owner}: allowed_fields must contain only non-empty strings`);
  }
  const correlation = governance.correlation_id;
  if (correlation !== undefined && (typeof correlation !== "string" || correlation.trim() === "" || correlation.length > MAX_CORRELATION_ID_LENGTH)) {
    throw new TypeError(`${owner}: correlation_id must be a non-empty string up to ${MAX_CORRELATION_ID_LENGTH} characters`);
  }
  if (governance.delivery_confirmed !== undefined && typeof governance.delivery_confirmed !== "boolean") {
    throw new TypeError(`${owner}: delivery_confirmed must be a boolean`);
  }
}

export interface SharingEventInput {
  governance: SharingGovernance;
  /** Campos efetivamente emitidos; vazio com `record_count` 0 registra o escopo autorizado. */
  emitted_fields: readonly string[];
  record_count: number;
  /** Payload serializado exatamente como sai do hub (o ledger guarda só o digest). */
  payload: string;
  /** failure_code quando nada foi emitido (padrão: NO_PUBLISHABLE_ITEMS). */
  blocked_code?: string | undefined;
  now?: Date | undefined;
}

/**
 * Digest técnico do payload no formato do contrato (`^sha256:[0-9a-f]{4,64}$`,
 * igual em Zod, JSON Schema e no CHECK do DDL): `sha256:` + 64 hex minúsculos.
 */
export function payloadDigest(payload: string): string {
  return `sha256:${createHash("sha256").update(payload).digest("hex")}`;
}

/**
 * Monta o SharingEvent do ledger a partir do que foi de fato emitido. Comum ao
 * FeedDispatcher e ao sync do Twenty CRM, para que todo compartilhamento passe
 * pelo mesmo registro auditável.
 */
export function buildSharingEvent(input: SharingEventInput): SharingEvent {
  const { governance } = input;
  const blocked = input.record_count === 0;
  const status: SharingEvent["status"] = blocked ? "blocked" : governance.delivery_confirmed === false ? "authorized" : "delivered";
  return {
    id: randomUUID(),
    tenant_id: governance.tenant_id,
    partner_relationship_id: governance.partner_relationship_id,
    processing_purpose_id: governance.processing_purpose_id,
    legal_basis_assessment_id: governance.legal_basis_assessment_id,
    field_allowlist_id: governance.field_allowlist_id,
    field_allowlist_version: governance.field_allowlist_version,
    shared_fields: blocked || input.emitted_fields.length === 0 ? [...governance.allowed_fields] : [...input.emitted_fields],
    record_count: input.record_count,
    payload_digest: payloadDigest(input.payload),
    status,
    correlation_id: governance.correlation_id ?? `dispatch-${randomUUID()}`,
    occurred_at: (input.now ?? new Date()).toISOString(),
    failure_code: blocked ? input.blocked_code ?? DISPATCH_NO_PUBLISHABLE_ITEMS : null,
  };
}

export class FeedDispatcher {
  /**
   * Despacha um lote de imóveis para um canal de distribuição e gera o registro de auditoria SharingEvent (LGPD).
   *
   * O SharingEvent reflete o que foi de fato emitido:
   * - `record_count` conta apenas itens presentes no payload (negados ficam de fora);
   * - `shared_fields` lista os campos efetivamente emitidos, restritos à allowlist;
   * - sem nenhum item emitível, `status` é "blocked" com failure_code
   *   NO_PUBLISHABLE_ITEMS (e `shared_fields` registra o escopo autorizado);
   * - com `delivery_confirmed: false`, `status` é "authorized" e o transporte
   *   registra a entrega depois.
   */
  public static dispatch(params: DispatchParams): DispatchResult {
    assertSharingGovernance(params, "FeedDispatcher");
    if (!Array.isArray(params.items)) {
      throw new TypeError("FeedDispatcher: items must be an array");
    }
    const callerRole = params.caller_role ?? `${params.channel_type}_feed`;
    const options = { allowed_fields: params.allowed_fields, require_published: params.require_published };
    const report = params.format === "zap"
      ? PortalXMLGenerator.generateZapXmlReport(params.items, params.channel_type, callerRole, options)
      : PortalXMLGenerator.generatePibrasXmlReport(params.items, params.channel_type, callerRole, options);

    return {
      sharing_event: buildSharingEvent({
        governance: params,
        emitted_fields: report.emitted_fields,
        record_count: report.emitted_count,
        payload: report.xml,
      }),
      record_count: report.emitted_count,
      payload: report.xml,
      channel_type: params.channel_type,
      skipped: report.skipped,
    };
  }
}
