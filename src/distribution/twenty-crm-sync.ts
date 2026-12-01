import type {
  Property,
  Unit,
  MediaAsset,
  Money,
  ExposurePolicy,
  PolicyAction,
  SharingEvent,
} from "../../types/mbras.ts";
import {
  TRUST_TIERS,
  PropertyStatus as PropertyStatusEnum,
  Currency as CurrencyEnum,
} from "../../types/mbras.ts";
import {
  SurvivorshipArbitrator,
  type ArbitrationResult,
} from "../survivorship/arbitrator.ts";
import { RawReceiver } from "../ingestion/raw-receiver.ts";
import { classifyPropertyStatus } from "../ingestion/mappers/generic-csv-mapper.ts";
import {
  ExposurePolicyEvaluator,
  type ApprovalRecord,
  type EvaluationResult,
  type ListingDisplayInput,
  type ProjectedPropertyPayload,
} from "../policy/evaluator.ts";
import { assertSharingGovernance, buildSharingEvent, type SharingGovernance } from "./feed-dispatcher.ts";

/**
 * Payload do objeto Property no TwentyCRM.
 * Valores monetários (`*Amount`) são SEMPRE centavos inteiros, nos dois sentidos.
 */
export interface TwentyCRMPropertyPayload {
  id?: string | undefined;
  name?: string | undefined;
  pibrasPropertyId?: string | undefined;
  pibrasUnitId?: string | undefined;
  code?: string | undefined;
  status?: string | undefined;
  /** Centavos inteiros (>= 0). */
  askingPriceAmount?: number | undefined;
  askingPriceCurrency?: string | undefined;
  /** Centavos inteiros (>= 0). */
  rentPriceAmount?: number | undefined;
  condoFeeAmount?: number | undefined;
  iptuAnnualAmount?: number | undefined;
  usableAreaM2?: number | undefined;
  totalAreaM2?: number | undefined;
  bedrooms?: number | undefined;
  suites?: number | undefined;
  bathrooms?: number | undefined;
  parkingSpaces?: number | undefined;
  street?: string | undefined;
  number?: string | undefined;
  complement?: string | undefined;
  neighborhood?: string | undefined;
  city?: string | undefined;
  state?: string | undefined;
  postalCode?: string | undefined;
  photos?: Array<{ url: string; label?: string }> | undefined;
  exclusive?: boolean | undefined;
  headline?: string | undefined;
  summary?: string | undefined;
  updatedAt?: string | undefined;
  [key: string]: unknown;
}

/** Campo do CRM recusado na validação de entrada, com o motivo. */
export interface TwentyCRMRejectedField {
  field: string;
  reason: string;
}

function isNonNegativeSafeInteger(val: unknown): val is number {
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 0;
}

function isNonNegativeFinite(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

function nonEmptyString(val: unknown): string | null {
  return typeof val === "string" && val.trim().length > 0 ? val : null;
}

function resolveStatus(val: unknown): Property["property_status"] | null {
  const canonical = PropertyStatusEnum.safeParse(val);
  if (canonical.success) return canonical.data;
  const classified = classifyPropertyStatus(val);
  return classified.recognized ? classified.value : null;
}

/* ------------------------------------------------------------------ *
 * Saída governada para o Twenty (SaaS externo ao hub)
 * ------------------------------------------------------------------ */

/** failure_code do SharingEvent quando a política nega o sync. */
export const CRM_SYNC_POLICY_DENIED = "POLICY_DENIED";

/** Opções de governança do caminho de saída para o CRM. */
export interface TwentyCRMPolicyOptions {
  /** Com `policy`, o payload passa pelo ExposurePolicyEvaluator (canal `crm`, perfil `governed`). */
  policy?: ExposurePolicy | undefined;
  approval_record?: ApprovalRecord | null | undefined;
  listing?: ListingDisplayInput | null | undefined;
  /** Papel avaliado pelas regras (padrão: `crm_sync`). */
  caller_role?: string | undefined;
  /** Ação avaliada (padrão: `send`, envio a parceiro fora do hub). */
  action?: PolicyAction | undefined;
  /** Allowlist contratual versionada; ausente = só a projeção da política. */
  allowed_fields?: readonly string[] | undefined;
}

export interface TwentyCRMSyncParams extends TwentyCRMPolicyOptions {
  property: Property;
  unit?: Unit | null | undefined;
  media_assets?: MediaAsset[] | undefined;
  policy: ExposurePolicy;
  /** Referências LGPD do compartilhamento (parceiro, finalidade, base legal, allowlist). */
  governance: SharingGovernance;
}

export interface TwentyCRMSyncResult {
  /** `null` = sync negado pela política; nada sai do hub. */
  payload: TwentyCRMPropertyPayload | null;
  sharing_event: SharingEvent;
  evaluation: EvaluationResult | null;
  /** Campos canônicos efetivamente enviados (inclui o estrutural `id`). */
  shared_fields: string[];
  blocked_reason: string | null;
}

/** Erro do caminho governado quando a política não permite enviar o imóvel ao CRM. */
export class TwentyCRMPolicyError extends Error {
  public readonly reason_code: string;

  constructor(reasonCode: string, message: string) {
    super(message);
    this.name = "TwentyCRMPolicyError";
    this.reason_code = reasonCode;
  }
}

type CrmProjection = Pick<ProjectedPropertyPayload, "property" | "unit">;

/** Campo canônico → chave do Twenty. A allowlist e o ledger usam o nome canônico. */
const CRM_FIELD_MAP: ReadonlyArray<readonly [string, keyof TwentyCRMPropertyPayload & string, (x: CrmProjection) => unknown]> = [
  ["code", "code", ({ property }) => property.code],
  ["property_status", "status", ({ property }) => property.property_status],
  ["asking_price", "askingPriceAmount", ({ property }) => property.asking_price?.amount],
  ["asking_price", "askingPriceCurrency", ({ property }) => property.asking_price?.currency],
  ["rent_price", "rentPriceAmount", ({ property }) => property.rent_price?.amount],
  ["condo_fee", "condoFeeAmount", ({ unit }) => unit?.condo_fee?.amount],
  ["iptu_annual", "iptuAnnualAmount", ({ unit }) => unit?.iptu_annual?.amount],
  ["usable_area_m2", "usableAreaM2", ({ unit }) => unit?.usable_area_m2],
  ["total_area_m2", "totalAreaM2", ({ unit }) => unit?.total_area_m2],
  ["bedrooms", "bedrooms", ({ unit }) => unit?.bedrooms],
  ["suites", "suites", ({ unit }) => unit?.suites],
  ["bathrooms", "bathrooms", ({ unit }) => unit?.bathrooms],
  ["parking_spaces", "parkingSpaces", ({ unit }) => unit?.parking_spaces],
  ["address.street", "street", ({ unit }) => unit?.address?.street],
  ["address.number", "number", ({ unit }) => unit?.address?.number],
  ["address.complement", "complement", ({ unit }) => unit?.address?.complement],
  ["address.neighborhood_raw", "neighborhood", ({ unit }) => unit?.address?.neighborhood_raw],
  ["address.city", "city", ({ unit }) => unit?.address?.city],
  ["address.state", "state", ({ unit }) => unit?.address?.state],
  ["address.postal_code", "postalCode", ({ unit }) => unit?.address?.postal_code],
  ["exclusive", "exclusive", ({ property }) => property.exclusive],
  ["headline", "headline", ({ property }) => property.headline],
  ["summary", "summary", ({ property }) => property.summary],
];

function allowlistGate(allowed: readonly string[] | undefined): (field: string) => boolean {
  if (allowed === undefined) return () => true;
  const set = new Set(allowed);
  return (field) => set.has(field) || set.has(field.split(".")[0] ?? field);
}

interface GovernedPayload {
  payload: TwentyCRMPropertyPayload;
  shared_fields: string[];
}

function buildGovernedPayload(
  projection: ProjectedPropertyPayload,
  source: Property,
  allowed: readonly string[] | undefined,
): GovernedPayload {
  const allows = allowlistGate(allowed);
  const shared = new Set<string>(["id"]);
  const fields: Record<string, unknown> = {};
  for (const [canonical, crmKey, read] of CRM_FIELD_MAP) {
    const value = read(projection);
    if (value === undefined || value === null || !allows(canonical)) continue;
    fields[crmKey] = value;
    shared.add(canonical);
  }
  const photos = allows("media_assets")
    ? projection.media_assets.map((media) => ({ url: media.url, label: media.media_role }))
    : [];
  if (photos.length > 0) shared.add("media_assets");
  const property = projection.property;
  const label = typeof fields["headline"] === "string" ? fields["headline"] : `Imóvel ${String(fields["code"] ?? property.id)}`;
  return {
    payload: {
      name: label,
      pibrasPropertyId: property.id,
      pibrasUnitId: projection.unit?.id ?? undefined,
      ...fields,
      photos,
      // Carimbo técnico de sincronização (detecção de conflito), não dado pessoal.
      updatedAt: source.audit?.updated_at,
    },
    shared_fields: [...shared],
  };
}

function projectForCrm(params: {
  property: Property;
  unit?: Unit | null | undefined;
  media_assets?: MediaAsset[] | undefined;
} & TwentyCRMPolicyOptions & { policy: ExposurePolicy }): ProjectedPropertyPayload | null {
  return ExposurePolicyEvaluator.projectForChannel({
    property: params.property,
    unit: params.unit,
    media_assets: params.media_assets,
    policy: params.policy,
    approval_record: params.approval_record,
    listing: params.listing,
    context: {
      action: params.action ?? "send",
      channel_type: "crm",
      caller_role: params.caller_role ?? "crm_sync",
      crm_profile: "governed",
    },
  });
}

function denialOf(projection: ProjectedPropertyPayload | null): { code: string; reason: string } | null {
  if (!projection) return { code: "not_publishable", reason: "exposure policy does not allow sending this property to the CRM" };
  if (projection.evaluation.decision !== "deny") return null;
  return { code: projection.evaluation.reason_code, reason: projection.evaluation.reasons[0] ?? "denied by exposure policy" };
}

/**
 * Sync de saída governado: política (allowlist versionada, máscara, approval
 * gate, mídia por direito/visibilidade) e SharingEvent pelo mesmo helper do
 * FeedDispatcher. Negado = payload `null` e evento `blocked`.
 */
export function syncToTwentyCRM(params: TwentyCRMSyncParams): TwentyCRMSyncResult {
  assertSharingGovernance(params.governance, "syncToTwentyCRM");
  const allowed = params.allowed_fields ?? params.governance.allowed_fields;
  const projection = projectForCrm(params);
  const denial = denialOf(projection);
  if (denial || !projection) {
    const reason = denial?.reason ?? "denied by exposure policy";
    return {
      payload: null,
      sharing_event: buildSharingEvent({
        governance: params.governance, emitted_fields: [], record_count: 0, payload: "", blocked_code: CRM_SYNC_POLICY_DENIED,
      }),
      evaluation: projection?.evaluation ?? null,
      shared_fields: [],
      blocked_reason: reason,
    };
  }
  const governed = buildGovernedPayload(projection, params.property, allowed);
  return {
    payload: governed.payload,
    sharing_event: buildSharingEvent({
      governance: params.governance,
      emitted_fields: governed.shared_fields,
      record_count: 1,
      payload: JSON.stringify(governed.payload),
    }),
    evaluation: projection.evaluation,
    shared_fields: governed.shared_fields,
    blocked_reason: null,
  };
}

export class TwentyCRMSync {
  /**
   * Converte uma Property + Unit canônicos para o payload do TwentyCRM.
   *
   * Com `policy`, o payload é a projeção governada (canal `crm`, perfil
   * `governed`) e a negação lança `TwentyCRMPolicyError`. Sem `policy`, o
   * mapeamento é o legado sem governança: use `syncToTwentyCRM` para qualquer
   * envio real, que também registra o SharingEvent.
   */
  public static toTwentyCRM(params: {
    property: Property;
    unit?: Unit | null | undefined;
    media_assets?: MediaAsset[] | undefined;
  } & TwentyCRMPolicyOptions): TwentyCRMPropertyPayload {
    if (params.policy) {
      const projection = projectForCrm({ ...params, policy: params.policy });
      const denial = denialOf(projection);
      if (denial || !projection) {
        throw new TwentyCRMPolicyError(denial?.code ?? "not_publishable", denial?.reason ?? "denied by exposure policy");
      }
      return buildGovernedPayload(projection, params.property, params.allowed_fields).payload;
    }
    const p = params.property;
    const u = params.unit;
    const photos = (params.media_assets || []).map((m) => ({
      url: m.url,
      label: m.media_role,
    }));

    return {
      name: p.headline ?? `Imóvel ${p.code ?? p.id}`,
      pibrasPropertyId: p.id,
      pibrasUnitId: u?.id ?? undefined,
      code: p.code ?? undefined,
      status: p.property_status,
      askingPriceAmount: p.asking_price?.amount,
      askingPriceCurrency: p.asking_price?.currency,
      rentPriceAmount: p.rent_price?.amount,
      condoFeeAmount: u?.condo_fee?.amount,
      iptuAnnualAmount: u?.iptu_annual?.amount,
      usableAreaM2: u?.usable_area_m2 ?? undefined,
      totalAreaM2: u?.total_area_m2 ?? undefined,
      bedrooms: u?.bedrooms ?? undefined,
      suites: u?.suites ?? undefined,
      bathrooms: u?.bathrooms ?? undefined,
      parkingSpaces: u?.parking_spaces ?? undefined,
      street: u?.address?.street ?? undefined,
      number: u?.address?.number ?? undefined,
      complement: u?.address?.complement ?? undefined,
      neighborhood: u?.address?.neighborhood_raw ?? undefined,
      city: u?.address?.city ?? undefined,
      state: u?.address?.state ?? undefined,
      postalCode: u?.address?.postal_code ?? undefined,
      photos,
      exclusive: p.exclusive,
      headline: p.headline ?? undefined,
      summary: p.summary ?? undefined,
      updatedAt: p.audit.updated_at,
    };
  }

  /** Sync de saída governado com SharingEvent; ver `syncToTwentyCRM`. */
  public static syncToTwentyCRM(params: TwentyCRMSyncParams): TwentyCRMSyncResult {
    return syncToTwentyCRM(params);
  }

  /**
   * Valida e converte o payload do CRM nos campos de Property propostos.
   * Status fora do enum, moeda desconhecida e valores não inteiros/negativos
   * são recusados antes da arbitragem.
   */
  private static buildIncomingProperty(
    payload: TwentyCRMPropertyPayload,
    rejected: TwentyCRMRejectedField[],
  ): Record<string, unknown> {
    const incoming: Record<string, unknown> = {};

    if (payload.status !== undefined && payload.status !== null && payload.status !== "") {
      const status = resolveStatus(payload.status);
      if (status) incoming["property_status"] = status;
      else rejected.push({ field: "status", reason: `unknown property status '${String(payload.status)}'` });
    }

    const headline = nonEmptyString(payload.headline);
    if (headline) incoming["headline"] = headline;
    else if (payload.headline !== undefined && payload.headline !== "") rejected.push({ field: "headline", reason: "must be a non-empty string" });

    const summary = nonEmptyString(payload.summary);
    if (summary) incoming["summary"] = summary;
    else if (payload.summary !== undefined && payload.summary !== "") rejected.push({ field: "summary", reason: "must be a non-empty string" });

    if (payload.exclusive !== undefined) {
      if (typeof payload.exclusive === "boolean") incoming["exclusive"] = payload.exclusive;
      else rejected.push({ field: "exclusive", reason: "must be a boolean" });
    }

    if (payload.askingPriceAmount !== undefined) {
      const currency = CurrencyEnum.safeParse(payload.askingPriceCurrency ?? "BRL");
      if (!isNonNegativeSafeInteger(payload.askingPriceAmount)) {
        rejected.push({ field: "askingPriceAmount", reason: "must be a non-negative integer amount in centavos" });
      } else if (!currency.success) {
        rejected.push({ field: "askingPriceCurrency", reason: `unsupported currency '${String(payload.askingPriceCurrency)}'` });
      } else {
        const money: Money = { amount: payload.askingPriceAmount, currency: currency.data };
        incoming["asking_price"] = money;
      }
    }

    return incoming;
  }

  private static buildIncomingUnit(
    payload: TwentyCRMPropertyPayload,
    rejected: TwentyCRMRejectedField[],
  ): Record<string, unknown> {
    const incoming: Record<string, unknown> = {};
    const counts: Array<[keyof TwentyCRMPropertyPayload & string, string]> = [
      ["bedrooms", "bedrooms"],
      ["suites", "suites"],
      ["parkingSpaces", "parking_spaces"],
    ];
    for (const [source, target] of counts) {
      const value = payload[source];
      if (value === undefined) continue;
      if (isNonNegativeSafeInteger(value)) incoming[target] = value;
      else rejected.push({ field: source, reason: "must be a non-negative integer" });
    }
    if (payload.usableAreaM2 !== undefined) {
      if (isNonNegativeFinite(payload.usableAreaM2)) incoming["usable_area_m2"] = payload.usableAreaM2;
      else rejected.push({ field: "usableAreaM2", reason: "must be a non-negative number" });
    }
    return incoming;
  }

  /**
   * Ingesta um webhook ou atualização do TwentyCRM e executa a arbitragem de precedência contra os dados canônicos.
   */
  public static fromTwentyCRM(params: {
    twentyPayload: TwentyCRMPropertyPayload;
    currentProperty: Property | null;
    currentUnit: Unit | null;
    sync_batch_id?: string | null | undefined;
  }): {
    propertyArbitration: ArbitrationResult;
    unitArbitration?: ArbitrationResult | undefined;
    raw_receipt: ReturnType<typeof RawReceiver.receive>;
    rejected_fields: TwentyCRMRejectedField[];
  } {
    const payload: TwentyCRMPropertyPayload =
      params.twentyPayload !== null && typeof params.twentyPayload === "object" ? params.twentyPayload : {};
    const rawReceipt = RawReceiver.receive({
      source_system: "twenty_crm",
      source_record_id: nonEmptyString(payload.id) ?? nonEmptyString(payload.code),
      payload: payload as Record<string, unknown>,
      sync_batch_id: params.sync_batch_id,
    });

    const rejected: TwentyCRMRejectedField[] = [];
    const incomingPropData = TwentyCRMSync.buildIncomingProperty(payload, rejected);

    const currentPropData = params.currentProperty ? (params.currentProperty as unknown as Record<string, unknown>) : null;
    const currentPropTier = params.currentProperty ? params.currentProperty.provenance.trust_tier : null;

    const propertyArbitration = SurvivorshipArbitrator.arbitrate({
      entity_type: "property",
      entity_id: params.currentProperty ? params.currentProperty.id : null,
      current_data: currentPropData,
      current_trust_tier: currentPropTier,
      incoming_data: incomingPropData,
      incoming_source: "twenty_crm",
      incoming_trust_tier: TRUST_TIERS.twenty_crm,
      ingestion_record_id: rawReceipt.ingestion_id,
    });

    let unitArbitration: ArbitrationResult | undefined;
    if (params.currentUnit) {
      const incomingUnitData = TwentyCRMSync.buildIncomingUnit(payload, rejected);
      unitArbitration = SurvivorshipArbitrator.arbitrate({
        entity_type: "unit",
        entity_id: params.currentUnit.id,
        current_data: params.currentUnit as unknown as Record<string, unknown>,
        current_trust_tier: params.currentUnit.provenance.trust_tier,
        incoming_data: incomingUnitData,
        incoming_source: "twenty_crm",
        incoming_trust_tier: TRUST_TIERS.twenty_crm,
        ingestion_record_id: rawReceipt.ingestion_id,
      });
    }

    return {
      propertyArbitration,
      unitArbitration,
      raw_receipt: rawReceipt,
      rejected_fields: rejected,
    };
  }
}
