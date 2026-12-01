import type {
  Property,
  Unit,
  MediaAsset,
  Money,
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

export class TwentyCRMSync {
  /**
   * Converte uma Property + Unit canônicos para o payload do TwentyCRM.
   */
  public static toTwentyCRM(params: {
    property: Property;
    unit?: Unit | null | undefined;
    media_assets?: MediaAsset[] | undefined;
  }): TwentyCRMPropertyPayload {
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
