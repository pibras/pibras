import { randomUUID } from "node:crypto";
import type {
  Unit,
  Property,
  Address,
  MediaAsset,
  PropertyType,
  TransactionType,
  PropertyStatus,
  AuditStamp,
} from "../../../types/mbras.ts";
import {
  buildUnitDedupeKey,
  buildNormalizedAddressKey,
  buildAreaSignature,
  extractEmbeddedTowerToken,
  formatAddressLine,
  normalizePostalCode,
  normalizeUF,
  normalizeUnitToken,
  toHttpUrl,
  toOptionalText,
} from "../../dedupe/normalizer.ts";
import {
  parseBRLToCentavos,
  parsePriceField,
  parseAreaM2,
  parseInteger,
  parseNonNegativeInteger,
  classifyPropertyType,
  classifyTransactionType,
  classifyPropertyStatus,
} from "./generic-csv-mapper.ts";
import { RawReceiver, deriveEntityId } from "../raw-receiver.ts";

export interface KenloRawPayload {
  codigo?: string | number | null | undefined;
  tipo?: string | null | undefined;
  finalidade?: string | null | undefined;
  status?: string | null | undefined;
  precoVenda?: string | number | null | undefined;
  precoLocacao?: string | number | null | undefined;
  valorCondominio?: string | number | null | undefined;
  valorIptu?: string | number | null | undefined;
  areaUtil?: string | number | null | undefined;
  areaTotal?: string | number | null | undefined;
  areaTerreno?: string | number | null | undefined;
  quartos?: string | number | null | undefined;
  suites?: string | number | null | undefined;
  banheiros?: string | number | null | undefined;
  vagas?: string | number | null | undefined;
  unidade?: string | number | null | undefined;
  andar?: string | number | null | undefined;
  torre?: string | null | undefined;
  matricula?: string | null | undefined;
  titulo?: string | null | undefined;
  descricao?: string | null | undefined;
  endereco?: {
    logradouro?: string | null | undefined;
    numero?: string | number | null | undefined;
    complemento?: string | null | undefined;
    bairro?: string | null | undefined;
    cidade?: string | null | undefined;
    estado?: string | null | undefined;
    cep?: string | null | undefined;
    latitude?: number | string | null | undefined;
    longitude?: number | string | null | undefined;
  } | null | undefined;
  fotos?: Array<{
    url?: string | null | undefined;
    principal?: boolean | null | undefined;
    ordem?: number | null | undefined;
    descricao?: string | null | undefined;
  }> | null | undefined;
  caracteristicas?: string[] | null | undefined;
  exclusivo?: boolean | null | undefined;
  [key: string]: unknown;
}

export interface KenloMappedResult {
  unit: Unit;
  property: Property;
  media_assets: MediaAsset[];
  raw_receipt: ReturnType<typeof RawReceiver.receive>;
}

/** Tipo do imóvel Kenlo (acentos removidos antes da comparação). */
export function mapKenloPropertyType(tipo?: string | null | undefined): PropertyType {
  return classifyPropertyType(tipo).value;
}

/** Finalidade Kenlo; "temporada" é verificada antes de "aluguel". */
export function mapKenloTransactionType(finalidade?: string | null | undefined): TransactionType {
  return classifyTransactionType(finalidade).value;
}

/** Status Kenlo; desconhecido vira "draft" para nunca publicar por engano. */
export function mapKenloStatus(status?: string | null | undefined): PropertyStatus {
  return classifyPropertyStatus(status).value;
}

function asRecord(val: unknown): Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function parseCoordinate(val: unknown, limit: number): number | null {
  if (val == null || val === "") return null;
  const num = typeof val === "number" ? val : Number(toOptionalText(val) ?? NaN);
  return Number.isFinite(num) && num !== 0 && Math.abs(num) <= limit ? num : null;
}

function toFeatureList(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.map((item) => toOptionalText(item)).filter((item): item is string => item !== null);
}

export class KenloMapper {
  /**
   * Mapeia payload bruto vindo da Kenlo (Webhook ou API) para as entidades canônicas PIBRAS.
   * Campos são lidos com coerção segura: tipos inesperados viram null em vez
   * de lançar TypeError e derrubar o lote.
   */
  public static map(
    raw: KenloRawPayload,
    options?: {
      batch_id?: string;
      tenant_id?: string;
      /** IDs de ingestão e de entidade derivados de (fonte, código, digest): replays geram os mesmos IDs. */
      deterministic_ids?: boolean | undefined;
    },
  ): KenloMappedResult {
    const payload = asRecord(raw);
    const rawCode = toOptionalText(payload["codigo"]);
    const deterministic = options?.deterministic_ids === true;
    const receipt = RawReceiver.receive({
      source_system: "kenlo",
      source_record_id: rawCode ?? undefined,
      payload,
      sync_batch_id: options?.batch_id,
      deterministic_id: deterministic,
    });

    const now = new Date().toISOString();
    const unitId = deterministic ? deriveEntityId(receipt, "unit") : randomUUID();
    const propertyId = deterministic ? deriveEntityId(receipt, "property") : randomUUID();
    const warnings: string[] = [];

    const end = asRecord(payload["endereco"]);
    const street = toOptionalText(end["logradouro"]);
    const number = toOptionalText(end["numero"]);
    const complement = toOptionalText(end["complemento"]);
    const neighborhood = toOptionalText(end["bairro"]);
    const city = toOptionalText(end["cidade"]);
    const rawState = end["estado"] ?? end["uf"];
    const state = normalizeUF(rawState);
    if (rawState != null && state === null) warnings.push("state_unrecognized");
    const cep = normalizePostalCode(end["cep"]) || null;

    const address: Address = {
      street,
      number,
      complement,
      neighborhood_id: null,
      neighborhood_raw: neighborhood,
      city,
      state,
      postal_code: cep,
      country: "BR",
      latitude: parseCoordinate(end["latitude"], 90),
      longitude: parseCoordinate(end["longitude"], 180),
      formatted: formatAddressLine({ street, number, neighborhood, city, state }),
    };

    const usableArea = parseAreaM2(payload["areaUtil"]);
    const totalArea = parseAreaM2(payload["areaTotal"]);
    const lotArea = parseAreaM2(payload["areaTerreno"]);
    const bedrooms = parseNonNegativeInteger(payload["quartos"]);
    const suites = parseNonNegativeInteger(payload["suites"]);
    const bathrooms = parseNonNegativeInteger(payload["banheiros"]);
    const parking = parseNonNegativeInteger(payload["vagas"]);

    // Preço de venda/locação exige > 0; condomínio e IPTU aceitam zero.
    const asking = parsePriceField(payload["precoVenda"], "asking_price");
    const rent = parsePriceField(payload["precoLocacao"], "rent_price");
    const askingPrice = asking.money;
    const rentPrice = rent.money;
    const condoFee = parseBRLToCentavos(payload["valorCondominio"]);
    const iptuAnnual = parseBRLToCentavos(payload["valorIptu"]);
    if (asking.warning) warnings.push(asking.warning);
    if (rent.warning) warnings.push(rent.warning);

    const propType = classifyPropertyType(payload["tipo"]);
    if (!propType.recognized) warnings.push("property_type_unrecognized");
    const transType = classifyTransactionType(payload["finalidade"]);
    const statusMatch = classifyPropertyStatus(payload["status"]);
    if (payload["status"] != null && !statusMatch.recognized) warnings.push("status_unrecognized");

    const tower = toOptionalText(payload["torre"])
      ?? extractEmbeddedTowerToken(payload["unidade"])?.toUpperCase()
      ?? null;
    const unitNum = normalizeUnitToken(payload["unidade"])?.toUpperCase() ?? null;
    const floor = parseInteger(payload["andar"]);
    const matricula = toOptionalText(payload["matricula"]);

    const dedupeKey = buildUnitDedupeKey({
      matricula,
      registry_office: payload["cartorio"] ?? payload["registroImoveis"],
      address,
      tower,
      floor: floor ?? null,
      unit_number: unitNum,
    });
    const addrKey = buildNormalizedAddressKey(address);
    const areaSig = buildAreaSignature({
      usable_area_m2: usableArea ?? null,
      bedrooms: bedrooms ?? null,
      suites: suites ?? null,
      parking_spaces: parking ?? null,
    });

    const audit: AuditStamp = {
      created_at: now,
      updated_at: now,
      created_by: "kenlo_connector",
      updated_by: null,
      version: 1,
      record_state: "draft",
      completeness_score: usableArea && askingPrice && neighborhood ? 90 : 60,
      ...(warnings.length > 0 ? { data_quality: { missing_fields: [], warnings } } : {}),
    };

    const unit: Unit = {
      id: unitId,
      building_id: null,
      matricula,
      dedupe_key: dedupeKey,
      normalized_address_key: addrKey,
      area_signature: areaSig,
      duplicate_of_unit_id: null,
      dedupe_confidence: null,
      dedupe_review_state: "unreviewed",
      property_type: propType.value,
      address,
      unit_number: unitNum,
      tower,
      floor: floor ?? null,
      usable_area_m2: usableArea ?? null,
      total_area_m2: totalArea ?? null,
      lot_area_m2: lotArea ?? null,
      bedrooms: bedrooms ?? null,
      suites: suites ?? null,
      bathrooms: bathrooms ?? null,
      parking_spaces: parking ?? null,
      features: toFeatureList(payload["caracteristicas"]),
      condo_fee: condoFee,
      iptu_annual: iptuAnnual,
      provenance: receipt.provenance,
      audit,
    };

    const externalIds = rawCode
      ? [{ namespace: "kenlo", key: "codigo", value: rawCode }]
      : [];

    const rawType = toOptionalText(payload["tipo"]);
    const property: Property = {
      id: propertyId,
      code: rawCode,
      external_ids: externalIds,
      unit_id: unitId,
      building_id: null,
      transaction_type: transType.value,
      property_status: statusMatch.value,
      availability: "available",
      asking_price: askingPrice,
      rent_price: rentPrice,
      min_accepted_price: undefined,
      exclusive: payload["exclusivo"] === true,
      exclusivity_until: null,
      headline: toOptionalText(payload["titulo"]) ?? `${rawType || "Imóvel"} em ${neighborhood || city || "local não informado"}`,
      summary: toOptionalText(payload["descricao"]),
      primary_broker_id: null,
      // Só publica quando o status foi informado e reconhecido como disponível;
      // ausência de status não autoriza publicação.
      published: statusMatch.recognized && statusMatch.value === "available",
      last_price_change_at: null,
      owners: [],
      brokers: [],
      provenance: receipt.provenance,
      audit,
    };

    const mediaAssets = KenloMapper.mapPhotos(payload["fotos"], { propertyId, unitId, receipt, audit, deterministic });

    return {
      unit,
      property,
      media_assets: mediaAssets,
      raw_receipt: receipt,
    };
  }

  /**
   * Converte fotos Kenlo em MediaAsset. Apenas URLs http(s) válidas são
   * aceitas e existe no máximo uma capa (a primeira marcada como principal,
   * ou a primeira foto). `media_rights` fica indefinido: o feed não comprova
   * licença das imagens de terceiros.
   */
  private static mapPhotos(
    rawPhotos: unknown,
    ctx: {
      propertyId: string;
      unitId: string;
      receipt: ReturnType<typeof RawReceiver.receive>;
      audit: AuditStamp;
      deterministic: boolean;
    },
  ): MediaAsset[] {
    if (!Array.isArray(rawPhotos)) return [];
    const photos = rawPhotos
      .map((item) => asRecord(item))
      .map((photo) => ({ photo, url: toHttpUrl(photo["url"]) }))
      .filter((entry): entry is { photo: Record<string, unknown>; url: string } => entry.url !== null);

    const principalIndex = photos.findIndex((entry) => entry.photo["principal"] === true);
    const coverIndex = principalIndex >= 0 ? principalIndex : 0;

    return photos.map(({ photo, url }, idx) => {
      const order = photo["ordem"];
      const isCover = idx === coverIndex;
      return {
        id: ctx.deterministic ? deriveEntityId(ctx.receipt, `media:${idx}`) : randomUUID(),
        scope: "property",
        property_id: ctx.propertyId,
        unit_id: ctx.unitId,
        building_id: null,
        media_type: "photo",
        media_role: isCover ? "cover" : "gallery",
        url,
        storage_key: null,
        width: null,
        height: null,
        duration_s: null,
        order_index: typeof order === "number" && Number.isSafeInteger(order) ? order : idx,
        caption: toOptionalText(photo["descricao"]),
        visibility: "public",
        is_cover: isCover,
        checksum: null,
        ai_tags: [],
        provenance: ctx.receipt.provenance,
        audit: ctx.audit,
      } satisfies MediaAsset;
    });
  }
}
