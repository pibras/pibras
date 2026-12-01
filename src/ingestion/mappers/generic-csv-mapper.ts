import { randomUUID } from "node:crypto";
import type {
  Unit,
  Property,
  Address,
  Money,
  AuditStamp,
  PropertyType,
  TransactionType,
  PropertyStatus,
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
  sanitizeString,
  toOptionalText,
} from "../../dedupe/normalizer.ts";
import { RawReceiver, deriveEntityId } from "../raw-receiver.ts";

export interface MappedEntityBundle {
  unit: Unit;
  property: Property;
  raw_receipt: ReturnType<typeof RawReceiver.receive>;
}

/* ------------------------------------------------------------------ *
 * Parsing monetário — 100% string/inteiro, sem parseFloat.
 * ------------------------------------------------------------------ */

const MAX_MONEY_TEXT_LENGTH = 40;
const MAX_WHOLE_DIGITS = 16;
const MAX_SAFE_CENTAVOS = BigInt(Number.MAX_SAFE_INTEGER);

function isValidThousandsGrouping(intPart: string, separator: "." | ","): boolean {
  const groups = intPart.split(separator);
  if (groups.length === 1) return /^\d+$/.test(groups[0] ?? "");
  const [first = "", ...rest] = groups;
  return /^\d{1,3}$/.test(first) && rest.every((group) => /^\d{3}$/.test(group));
}

/**
 * Separa parte inteira e fração de um texto numérico só com dígitos, "." e ",".
 * Regras:
 * - ambos os separadores: o último é decimal (1–2 dígitos), o outro é milhar;
 * - um separador repetido: milhar ("1.500.000");
 * - um separador único com 3 dígitos depois: milhar ("1.500");
 * - um separador único com 1–2 dígitos depois: decimal ("1500.5", "1500,50").
 * Qualquer forma ambígua devolve null.
 */
function splitDecimalText(compact: string): { whole: string; fraction: string } | null {
  const lastComma = compact.lastIndexOf(",");
  const lastDot = compact.lastIndexOf(".");

  if (lastComma >= 0 && lastDot >= 0) {
    const decimalSep = lastComma > lastDot ? "," : ".";
    const thousandsSep = decimalSep === "," ? "." : ",";
    const decimalIndex = Math.max(lastComma, lastDot);
    const intPart = compact.slice(0, decimalIndex);
    const fraction = compact.slice(decimalIndex + 1);
    if (!/^\d{1,2}$/.test(fraction) || intPart.includes(decimalSep)) return null;
    if (!isValidThousandsGrouping(intPart, thousandsSep)) return null;
    return { whole: intPart.split(thousandsSep).join(""), fraction };
  }

  if (lastComma < 0 && lastDot < 0) return { whole: compact, fraction: "" };

  const separator = lastComma >= 0 ? "," : ".";
  const parts = compact.split(separator);
  if (parts.length > 2) {
    return isValidThousandsGrouping(compact, separator) ? { whole: parts.join(""), fraction: "" } : null;
  }
  const [intPart = "", tail = ""] = parts;
  if (/^\d{3}$/.test(tail) && /^\d{1,3}$/.test(intPart)) return { whole: intPart + tail, fraction: "" };
  if (/^\d{1,2}$/.test(tail) && /^\d*$/.test(intPart)) return { whole: intPart, fraction: tail };
  return null;
}

/** Converte texto monetário em centavos inteiros; undefined se inválido. */
function decimalTextToCentavos(input: string): number | undefined {
  const compact = input.replace(/R\$|BRL/gi, "").replace(/[\s  ]/g, "");
  if (!compact || compact.length > MAX_MONEY_TEXT_LENGTH) return undefined;
  // Sinal, letras ou qualquer outro caractere tornam o valor inválido
  // ("-0,50", "Consulte, preço", "(1.000,00)").
  if (!/^[\d.,]+$/.test(compact) || !/\d/.test(compact)) return undefined;

  const parts = splitDecimalText(compact);
  if (!parts) return undefined;

  const whole = parts.whole.replace(/^0+(?=\d)/, "") || "0";
  if (whole.length > MAX_WHOLE_DIGITS) return undefined;
  const cents = BigInt(whole) * 100n + BigInt(parts.fraction.padEnd(2, "0") || "0");
  if (cents > MAX_SAFE_CENTAVOS) return undefined;
  return Number(cents);
}

function numberToCentavos(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 0) return undefined;
  if (value > Number.MAX_SAFE_INTEGER / 100) return undefined;
  // toFixed(2) fixa a representação decimal antes da conversão para inteiro,
  // evitando o drift de Math.round(value * 100).
  return decimalTextToCentavos(value.toFixed(2));
}

/**
 * Converte string ou número monetário brasileiro (BRL) para centavos inteiros.
 * Ex: "R$ 15.000.000,00" -> 1500000000
 * Ex: "R$ 1.500.000"     -> 150000000
 * Ex: "1500000.50"       -> 150000050
 * Ex: 15000000           -> 1500000000
 * Negativos, texto não numérico, formas ambíguas e valores acima de
 * Number.MAX_SAFE_INTEGER centavos devolvem undefined — nunca { amount: NaN }.
 */
export function parseBRLToCentavos(val?: unknown): Money | undefined {
  if (val == null) return undefined;
  let amount: number | undefined;
  if (typeof val === "number") amount = numberToCentavos(val);
  else if (typeof val === "string") amount = decimalTextToCentavos(val);
  if (amount === undefined || !Number.isSafeInteger(amount)) return undefined;
  return { amount, currency: "BRL" };
}

export interface PriceParseOptions {
  /**
   * Aceita zero. Padrão false: preço de venda/locação "0,00" ou 0 vem de campo
   * "consulte"/vazio e viraria anúncio por R$ 0 no portal (R4-04). Condomínio e
   * IPTU podem ser zero e usam parseBRLToCentavos diretamente.
   */
  allowZero?: boolean | undefined;
}

/** Preço de venda/locação em centavos; exige valor > 0 salvo `allowZero`. */
export function parsePriceCentavos(val?: unknown, options?: PriceParseOptions): Money | undefined {
  const parsed = parseBRLToCentavos(val);
  if (!parsed) return undefined;
  if (parsed.amount === 0 && options?.allowZero !== true) return undefined;
  return parsed;
}

/**
 * Preço com diagnóstico: devolve o valor e, quando o campo veio preenchido e
 * foi rejeitado, o aviso "<campo>_zero" ou "<campo>_unparseable".
 */
export function parsePriceField(raw: unknown, field: string): { money: Money | undefined; warning: string | null } {
  const money = parsePriceCentavos(raw);
  if (money !== undefined || raw === undefined || raw === null || raw === "") return { money, warning: null };
  return { money, warning: parseBRLToCentavos(raw)?.amount === 0 ? `${field}_zero` : `${field}_unparseable` };
}

/**
 * Converte área para número de m².
 * Ex: "740 m²" -> 740
 */
export function parseAreaM2(val?: unknown): number | undefined {
  if (val == null) return undefined;
  if (typeof val === "number") return Number.isFinite(val) && val >= 0 ? val : undefined;
  if (typeof val !== "string") return undefined;
  // Remove apenas o sufixo de unidade no fim da string. A classe de
  // caracteres anterior apagava todo dígito "2" em qualquer posição,
  // corrompendo silenciosamente áreas como "120 m2" -> 10.
  //
  // O espaço em branco é retirado ANTES de casar o sufixo. Uma variante com
  // `\s*` em volta da alternação (/\s*(m²|m2)\s*$/i) retrocede de forma
  // polinomial: uma célula CSV com milhares de espaços levava segundos para
  // ser avaliada, o que é um vetor de negação de serviço na ingestão.
  const withoutSpace = val.replace(/\s+/g, "");
  const clean = withoutSpace
    .replace(/(?:m²|m2)$/i, "")
    .replace(/\.(?=\d{3}\b)/g, "")
    .replace(",", ".");
  const num = parseFloat(clean);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

/**
 * Lê o primeiro inteiro (com sinal opcional) do valor: "7º" -> 7, "-1" -> -1.
 */
export function parseInteger(val?: unknown): number | undefined {
  if (val == null) return undefined;
  if (typeof val === "number") return Number.isFinite(val) ? Math.round(val) : undefined;
  if (typeof val !== "string") return undefined;
  const match = /-?\d+/.exec(val);
  if (!match) return undefined;
  const num = Number(match[0]);
  return Number.isSafeInteger(num) ? num : undefined;
}

/** Inteiro não negativo (contagens: quartos, suítes, vagas). */
export function parseNonNegativeInteger(val?: unknown): number | undefined {
  const num = parseInteger(val);
  return num !== undefined && num >= 0 ? num : undefined;
}

/* ------------------------------------------------------------------ *
 * Vocabulário compartilhado pelos mappers (tipo, finalidade, status).
 * Toda comparação é feita após sanitizeString: sem acento, minúsculas.
 * ------------------------------------------------------------------ */

export interface VocabularyMatch<T> {
  value: T;
  /** false quando o valor veio vazio ou não foi reconhecido. */
  recognized: boolean;
}

function hasPhrase(text: string, phrase: string): boolean {
  return ` ${text} `.includes(` ${phrase} `);
}

const PROPERTY_TYPE_SYNONYMS: ReadonlyArray<readonly [PropertyType, readonly string[]]> = [
  ["penthouse", ["cobertura", "penthouse"]],
  ["house_condo", [
    "casa em condominio", "casa de condominio", "casa condominio",
    "sobrado em condominio", "sobrado de condominio",
  ]],
  ["flat", ["flat", "apart hotel", "aparthotel"]],
  ["studio", ["studio", "estudio", "kitnet", "kitinete", "quitinete", "kitchenette"]],
  ["loft", ["loft"]],
  ["land", ["terreno", "lote", "land", "lot"]],
  ["farm", ["fazenda", "sitio", "chacara", "rancho", "haras", "farm", "ranch"]],
  ["warehouse", ["galpao", "deposito", "armazem", "barracao", "warehouse"]],
  ["hotel", ["hotel", "pousada"]],
  ["commercial_building", ["predio comercial", "edificio comercial", "commercial building"]],
  ["whole_building", ["predio", "edificio", "building"]],
  ["commercial_room", [
    "sala", "conjunto", "comercial", "loja", "escritorio", "consultorio", "office",
  ]],
  ["house", ["casa", "sobrado", "residencia", "house", "townhouse"]],
  ["apartment", ["apartamento", "apto", "apartment", "duplex", "triplex", "garden"]],
];

/** Rótulos em português por tipo canônico (títulos e vocabulário de portal). */
export const PROPERTY_TYPE_LABELS_PT: Readonly<Record<PropertyType, string>> = {
  apartment: "Apartamento",
  penthouse: "Cobertura",
  house: "Casa",
  house_condo: "Casa de Condomínio",
  studio: "Studio",
  loft: "Loft",
  flat: "Flat",
  land: "Terreno",
  farm: "Chácara/Sítio/Fazenda",
  commercial_room: "Sala Comercial",
  commercial_building: "Prédio Comercial",
  warehouse: "Galpão",
  hotel: "Hotel",
  whole_building: "Prédio Inteiro",
  other: "Imóvel",
};

/**
 * Classifica o tipo do imóvel. Valor vazio ou não reconhecido devolve
 * "other" com recognized=false — nunca um "apartment" silencioso.
 */
export function classifyPropertyType(val: unknown): VocabularyMatch<PropertyType> {
  const text = sanitizeString(val);
  if (!text) return { value: "other", recognized: false };
  for (const [type, synonyms] of PROPERTY_TYPE_SYNONYMS) {
    if (synonyms.some((synonym) => hasPhrase(text, synonym))) return { value: type, recognized: true };
  }
  return { value: "other", recognized: false };
}

/**
 * Classifica a finalidade. "Aluguel por temporada" -> season_rent;
 * "Venda/Locação" -> sale_rent; "For Rent" -> rent. Desconhecido -> sale.
 */
export function classifyTransactionType(val: unknown): VocabularyMatch<TransactionType> {
  const tokens = sanitizeString(val).split(" ").filter(Boolean);
  if (tokens.length === 0) return { value: "sale", recognized: false };
  const isSeason = tokens.some((t) => t === "temporada" || t === "season" || t === "seasonal" || t.startsWith("temporari"));
  const isRent = tokens.some(
    (t) => t.startsWith("loca") || t.startsWith("alug") || t === "rent" || t === "rental" || t === "lease" || t === "arrendamento",
  );
  const isSale = tokens.some((t) => t.startsWith("vend") || t === "sale" || t === "sell" || t === "compra");

  if (isSeason) return { value: "season_rent", recognized: true };
  if (isSale && isRent) return { value: "sale_rent", recognized: true };
  if (isRent) return { value: "rent", recognized: true };
  if (isSale) return { value: "sale", recognized: true };
  return { value: "sale", recognized: false };
}

const PROPERTY_STATUS_SYNONYMS: ReadonlyArray<readonly [PropertyStatus, readonly string[]]> = [
  ["suspended", ["inativo", "inativa", "desativado", "suspenso", "pausado", "bloqueado", "inactive", "suspended", "paused"]],
  ["sold", ["vendido", "vendida", "sold"]],
  ["rented", ["alugado", "alugada", "locado", "locada", "rented", "leased"]],
  ["reserved", ["reservado", "reservada", "reserved"]],
  ["under_offer", ["proposta", "negociacao", "under offer"]],
  ["draft", ["rascunho", "draft"]],
  ["archived", ["arquivado", "arquivada", "archived", "excluido", "removido"]],
  ["off_market", ["off market", "offmarket", "fora do mercado"]],
  ["available", ["ativo", "ativa", "disponivel", "available", "active", "publicado", "livre"]],
];

/**
 * Classifica o status comercial. Ausente -> available (recognized=false);
 * presente mas desconhecido -> draft (recognized=false), para não publicar
 * um estado que não entendemos.
 */
export function classifyPropertyStatus(val: unknown): VocabularyMatch<PropertyStatus> {
  const text = sanitizeString(val);
  if (!text) return { value: "available", recognized: false };
  for (const [status, synonyms] of PROPERTY_STATUS_SYNONYMS) {
    if (synonyms.some((synonym) => hasPhrase(text, synonym))) return { value: status, recognized: true };
  }
  return { value: "draft", recognized: false };
}

/** Primeiro valor não nulo dentre as chaves informadas. */
function pick(row: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = row[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

export class GenericCSVMapper {
  /**
   * Mapeia uma linha bruta de planilha/CSV para o modelo canônico PIBRAS.
   * Todas as células são lidas com coerção segura: células numéricas (comuns
   * em Excel) nunca disparam TypeError.
   */
  public static mapRow(
    rawRow: Record<string, unknown>,
    options?: {
      source_system?: "csv_import" | "excel_import";
      tenant_id?: string;
      batch_id?: string;
      /** Identificador estável da linha na origem (ex.: "line-12"). */
      source_record_id?: string | undefined;
      /** IDs de ingestão e de entidade derivados de (fonte, id, digest): replays geram os mesmos IDs. */
      deterministic_ids?: boolean | undefined;
    }
  ): MappedEntityBundle {
    const row: Record<string, unknown> = rawRow !== null && typeof rawRow === "object" ? rawRow : {};
    const sourceSystem = options?.source_system ?? "csv_import";
    const deterministic = options?.deterministic_ids === true;
    const receipt = RawReceiver.receive({
      source_system: sourceSystem,
      source_record_id: options?.source_record_id,
      payload: row,
      sync_batch_id: options?.batch_id,
      deterministic_id: deterministic,
    });

    const now = new Date().toISOString();
    const unitId = deterministic ? deriveEntityId(receipt, "unit") : randomUUID();
    const propertyId = deterministic ? deriveEntityId(receipt, "property") : randomUUID();
    const warnings: string[] = [];

    const street = toOptionalText(pick(row, "rua", "endereco", "logradouro", "street"));
    const number = toOptionalText(pick(row, "numero", "num", "number"));
    const complement = toOptionalText(pick(row, "complemento", "compl", "complement"));
    const neighborhood = toOptionalText(pick(row, "bairro", "neighborhood"));
    const city = toOptionalText(pick(row, "cidade", "city"));
    const rawState = pick(row, "estado", "uf", "state");
    const state = normalizeUF(rawState);
    if (rawState !== undefined && state === null) warnings.push("state_unrecognized");
    const cep = normalizePostalCode(pick(row, "cep", "postal_code")) || null;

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
      latitude: null,
      longitude: null,
      formatted: formatAddressLine({ street, number, neighborhood, city, state }),
    };

    const matricula = toOptionalText(pick(row, "matricula", "numero_matricula"));
    const registryOffice = pick(row, "cartorio", "registro_imoveis", "cartorio_ri", "ri", "oficio");
    const rawUnit = pick(row, "unidade", "apartamento", "apto", "unit_number");
    const tower = toOptionalText(pick(row, "torre", "bloco", "tower"))
      ?? extractEmbeddedTowerToken(rawUnit)?.toUpperCase()
      ?? null;
    const unitNumber = normalizeUnitToken(rawUnit)?.toUpperCase() ?? null;
    const floor = parseInteger(pick(row, "andar", "floor"));

    const usableArea = parseAreaM2(pick(row, "area_util", "area_privativa", "metragem", "usable_area"));
    const totalArea = parseAreaM2(pick(row, "area_total", "total_area"));
    const bedrooms = parseNonNegativeInteger(pick(row, "dormitorios", "quartos", "bedrooms"));
    const suites = parseNonNegativeInteger(pick(row, "suites"));
    const bathrooms = parseNonNegativeInteger(pick(row, "banheiros", "bathrooms"));
    const parking = parseNonNegativeInteger(pick(row, "vagas", "garagens", "parking_spaces"));

    const condoFee = parseBRLToCentavos(pick(row, "condominio", "valor_condominio"));
    const iptuAnnual = parseBRLToCentavos(pick(row, "iptu", "iptu_anual"));
    // Zero é aceito em condomínio e IPTU, mas não em preço de venda/locação.
    const asking = parsePriceField(pick(row, "valor", "preco_venda", "preco", "asking_price"), "asking_price");
    const rent = parsePriceField(pick(row, "aluguel", "valor_locacao", "preco_locacao", "rent_price"), "rent_price");
    const askingPrice = asking.money;
    const rentPrice = rent.money;
    if (asking.warning) warnings.push(asking.warning);
    if (rent.warning) warnings.push(rent.warning);

    const propertyType = classifyPropertyType(pick(row, "tipo", "tipo_imovel", "property_type"));
    if (!propertyType.recognized) warnings.push("property_type_unrecognized");
    const transaction = classifyTransactionType(pick(row, "finalidade", "transacao", "transaction_type"));
    const rawStatus = pick(row, "status", "situacao");
    const status = classifyPropertyStatus(rawStatus);
    // Importações de planilha entram como rascunho, salvo status explícito
    // e reconhecido (ex.: "Vendido") que precisa ser preservado.
    const propertyStatus: PropertyStatus = rawStatus !== undefined && status.recognized ? status.value : "draft";

    const addrKey = buildNormalizedAddressKey(address);
    const dedupeKey = buildUnitDedupeKey({
      matricula,
      registry_office: registryOffice,
      address,
      tower,
      floor: floor ?? null,
      unit_number: unitNumber,
    });
    const areaSig = buildAreaSignature({
      usable_area_m2: usableArea ?? null,
      bedrooms: bedrooms ?? null,
      suites: suites ?? null,
      parking_spaces: parking ?? null,
    });

    const audit: AuditStamp = {
      created_at: now,
      updated_at: now,
      created_by: "csv_mapper",
      updated_by: null,
      version: 1,
      record_state: "draft",
      completeness_score: usableArea && askingPrice && neighborhood ? 85 : 50,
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
      property_type: propertyType.value,
      address,
      unit_number: unitNumber,
      tower,
      floor: floor ?? null,
      usable_area_m2: usableArea ?? null,
      total_area_m2: totalArea ?? null,
      lot_area_m2: null,
      bedrooms: bedrooms ?? null,
      suites: suites ?? null,
      bathrooms: bathrooms ?? null,
      parking_spaces: parking ?? null,
      features: [],
      condo_fee: condoFee,
      iptu_annual: iptuAnnual,
      provenance: receipt.provenance,
      audit,
    };

    const place = neighborhood || city;
    const defaultHeadline = place
      ? `${PROPERTY_TYPE_LABELS_PT[propertyType.value]} em ${place}`
      : PROPERTY_TYPE_LABELS_PT[propertyType.value];

    const property: Property = {
      id: propertyId,
      code: null,
      external_ids: [],
      unit_id: unitId,
      building_id: null,
      transaction_type: transaction.value,
      property_status: propertyStatus,
      availability: "available",
      asking_price: askingPrice,
      rent_price: rentPrice,
      min_accepted_price: undefined,
      exclusive: false,
      exclusivity_until: null,
      headline: toOptionalText(pick(row, "titulo", "headline")) ?? defaultHeadline,
      summary: toOptionalText(pick(row, "descricao", "summary", "description")),
      primary_broker_id: null,
      published: false,
      last_price_change_at: null,
      owners: [],
      brokers: [],
      provenance: receipt.provenance,
      audit,
    };

    return {
      unit,
      property,
      raw_receipt: receipt,
    };
  }
}
