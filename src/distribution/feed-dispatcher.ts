import { createHash, randomUUID } from "node:crypto";
import type {
  SharingEvent,
  ChannelType,
} from "../../types/mbras.ts";
import type { FeedItemInput, FeedSkippedItem } from "./portal-xml-generator.ts";
import { PortalXMLGenerator } from "./portal-xml-generator.ts";

export interface DispatchParams {
  tenant_id: string;
  partner_relationship_id: string;
  processing_purpose_id: string;
  legal_basis_assessment_id: string;
  field_allowlist_id: string;
  field_allowlist_version: number;
  /** Allowlist contratual: o gerador só emite estes campos (além dos estruturais). */
  allowed_fields: string[];
  channel_type: ChannelType;
  items: FeedItemInput[];
  caller_role?: string | undefined;
  /** Exige itens publicados e fora de rascunho (recomendado em canais públicos). */
  require_published?: boolean | undefined;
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

function assertDispatchParams(params: DispatchParams): void {
  if (!Array.isArray(params.allowed_fields) || params.allowed_fields.length === 0) {
    throw new TypeError("FeedDispatcher: allowed_fields must be a non-empty array (SharingEvent requires at least one field)");
  }
  if (params.allowed_fields.some((field) => typeof field !== "string" || field.trim().length === 0)) {
    throw new TypeError("FeedDispatcher: allowed_fields must contain only non-empty strings");
  }
  if (!Array.isArray(params.items)) {
    throw new TypeError("FeedDispatcher: items must be an array");
  }
}

export class FeedDispatcher {
  /**
   * Despacha um lote de imóveis para um canal de distribuição e gera o registro de auditoria SharingEvent (LGPD).
   *
   * O SharingEvent reflete o que foi de fato emitido:
   * - `record_count` conta apenas itens presentes no payload (negados ficam de fora);
   * - `shared_fields` lista os campos efetivamente emitidos, restritos à allowlist;
   * - sem nenhum item emitível, `status` é "blocked" com failure_code
   *   NO_PUBLISHABLE_ITEMS (e `shared_fields` registra o escopo autorizado).
   *
   * "delivered" indica que o payload foi produzido para o canal; a entrega
   * física e sua confirmação são responsabilidade do transporte.
   */
  public static dispatch(params: DispatchParams): DispatchResult {
    assertDispatchParams(params);
    const callerRole = params.caller_role ?? `${params.channel_type}_feed`;
    const report = PortalXMLGenerator.generatePibrasXmlReport(params.items, params.channel_type, callerRole, {
      allowed_fields: params.allowed_fields,
      require_published: params.require_published,
    });

    const now = new Date().toISOString();
    const digest = createHash("sha256").update(report.xml).digest("hex");
    const correlationId = `dispatch-${randomUUID()}`;
    const blocked = report.emitted_count === 0;

    const sharingEvent: SharingEvent = {
      id: randomUUID(),
      tenant_id: params.tenant_id,
      partner_relationship_id: params.partner_relationship_id,
      processing_purpose_id: params.processing_purpose_id,
      legal_basis_assessment_id: params.legal_basis_assessment_id,
      field_allowlist_id: params.field_allowlist_id,
      field_allowlist_version: params.field_allowlist_version,
      shared_fields: blocked ? [...params.allowed_fields] : report.emitted_fields,
      record_count: report.emitted_count,
      payload_digest: digest,
      status: blocked ? "blocked" : "delivered",
      correlation_id: correlationId,
      occurred_at: now,
      failure_code: blocked ? DISPATCH_NO_PUBLISHABLE_ITEMS : null,
    };

    return {
      sharing_event: sharingEvent,
      record_count: report.emitted_count,
      payload: report.xml,
      channel_type: params.channel_type,
      skipped: report.skipped,
    };
  }
}
