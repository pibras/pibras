import type {
  Property,
  Unit,
  MediaAsset,
  ExposurePolicy,
  ChannelType,
  Money,
  TransactionType,
} from "../../types/mbras.ts";
import {
  ExposurePolicyEvaluator,
  type ApprovalRecord,
  type ListingDisplayInput,
  type ProjectedPropertyPayload,
} from "../policy/evaluator.ts";
import { OPERATOR_BRAND } from "../media/processor.ts";
import { PROPERTY_TYPE_LABELS_PT } from "../ingestion/mappers/generic-csv-mapper.ts";

export interface FeedItemInput {
  property: Property;
  unit?: Unit | null | undefined;
  media_assets?: MediaAsset[] | undefined;
  policy: ExposurePolicy;
  approval_record?: ApprovalRecord | null | undefined;
  /** Exibição do Listing: `<PriceDisplay>`/`<AddressDisplay>` e a máscara derivam daqui. */
  listing?: ListingDisplayInput | null | undefined;
}

export interface FeedGenerationOptions {
  /**
   * Allowlist de campos canônicos (ex.: "headline", "address.city"). Quando
   * informada, só esses campos são emitidos — além do identificador do
   * anúncio e da finalidade, que são estruturais. `[]` explícito nega todos
   * os campos não estruturais; ausente mantém o conjunto padrão do feed.
   */
  allowed_fields?: readonly string[] | undefined;
  /**
   * Exige `published === true` e status diferente de "draft". Desligado por
   * padrão por compatibilidade; recomendado para qualquer canal público.
   * Status encerrados (sold, rented, archived, off_market, suspended) são
   * sempre filtrados.
   */
  require_published?: boolean | undefined;
  /** Namespace do ExternalId emitido (padrão: FEED_NAMESPACE). */
  namespace?: string | undefined;
}

export interface FeedSkippedItem {
  code: string;
  reason: string;
}

export interface FeedGenerationReport {
  xml: string;
  /** Itens efetivamente emitidos no XML. */
  emitted_count: number;
  emitted_codes: string[];
  /** Campos canônicos efetivamente emitidos em pelo menos um item. */
  emitted_fields: string[];
  skipped: FeedSkippedItem[];
}

/** Status comerciais que nunca podem ser publicados em feed. */
export const NON_PUBLISHABLE_STATUSES: ReadonlySet<string> = new Set([
  "archived", "off_market", "sold", "rented", "suspended",
]);

function slugifyNamespace(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/**
 * Namespace neutro do ExternalId emitido nos feeds. Lido de
 * PIBRAS_FEED_NAMESPACE; senão derivado de OPERATOR_BRAND ("pibras").
 */
export const FEED_NAMESPACE: string =
  slugifyNamespace(process.env["PIBRAS_FEED_NAMESPACE"] ?? "") || slugifyNamespace(OPERATOR_BRAND) || "pibras";

// Caracteres proibidos em XML 1.0 (controle, U+FFFE/U+FFFF e surrogates isolados).
const XML_ILLEGAL_CHARS =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Escapa qualquer valor interpolado no XML (texto ou número) e remove
 * caracteres ilegais em XML 1.0.
 */
export function escapeXml(value?: unknown): string {
  let str: string;
  if (typeof value === "string") str = value;
  else if (typeof value === "number") str = Number.isFinite(value) ? String(value) : "";
  else if (typeof value === "bigint") str = String(value);
  else return "";
  return str
    .replace(XML_ILLEGAL_CHARS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Formata centavos inteiros em reais preservando a fração exata:
 * 3500000000 -> "35000000"; 125050 -> "1250.50". Null se inválido.
 */
export function formatCentavos(amount: unknown): string | null {
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) return null;
  const cents = amount % 100;
  const whole = (amount - cents) / 100;
  return cents === 0 ? String(whole) : `${whole}.${String(cents).padStart(2, "0")}`;
}

const ZAP_TRANSACTION_LABELS: Readonly<Record<TransactionType, string>> = {
  sale: "Venda",
  rent: "Locacao",
  sale_rent: "Venda/Locacao",
  season_rent: "Temporada",
};

const PUBLIC_CHANNELS: ReadonlySet<ChannelType> = new Set<ChannelType>(["portal", "website", "paid_ad", "landing_page"]);

/** Ausente = conjunto padrão do feed; `[]` explícito = nenhum campo não estrutural. */
function fieldGate(allowed: readonly string[] | null | undefined): (field: string) => boolean {
  if (allowed === undefined || allowed === null) return () => true;
  const set = new Set(allowed);
  return (field) => set.has(field) || set.has(field.split(".")[0] ?? field);
}

/** Contagens podem ser 0 (ex.: studio sem suíte); só ausência omite o elemento. */
function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function publicationBlockReason(property: Property, requirePublished: boolean): string | null {
  const status = property.property_status;
  if (typeof status === "string" && NON_PUBLISHABLE_STATUSES.has(status)) {
    return `property_status '${status}' is not publishable`;
  }
  if (requirePublished) {
    if (status === "draft") return "property_status 'draft' is not publishable";
    if (property.published !== true) return "property is not marked as published";
  }
  return null;
}

interface ProjectedItem {
  projection: ProjectedPropertyPayload;
  code: string;
  codeField: "code" | "id";
}

class EmissionTracker {
  private readonly fields = new Set<string>();
  private readonly allows: (field: string) => boolean;

  public constructor(allows: (field: string) => boolean) {
    this.allows = allows;
  }

  /** Retorna true (e registra o campo) quando o valor existe e é permitido. */
  public take(field: string, present: boolean): boolean {
    if (!present || !this.allows(field)) return false;
    this.fields.add(field);
    return true;
  }

  public structural(field: string): void {
    this.fields.add(field);
  }

  public list(): string[] {
    return [...this.fields];
  }
}

/** Preço ausente, mascarado, não-BRL ou `<= 0` não é emitido (vira `on_request`). */
function priceOf(money: Money | undefined, masked: boolean): string | null {
  if (masked || !money || money.currency !== "BRL") return null;
  if (typeof money.amount !== "number" || money.amount <= 0) return null;
  return formatCentavos(money.amount);
}

function priceMaskedIn(projection: ProjectedPropertyPayload): boolean {
  return projection.evaluation.masked_fields.includes("asking_price") || projection.display?.price_display === "on_request";
}

/** `AddressDisplay` vem da projeção (Listing + política); `full` exige rua e número emitidos. */
function addressDisplayOf(projection: ProjectedPropertyPayload): "full" | "approximate" | "hidden" {
  const derived = projection.display?.address_display;
  if (derived === "hidden" || derived === "approximate") return derived;
  const address = projection.unit?.address;
  return address?.street && address.number ? "full" : "approximate";
}

export class PortalXMLGenerator {
  /**
   * Aplica política, gate de publicação e projeção a cada item. Itens negados
   * ou não publicáveis vão para `skipped` com o motivo.
   */
  private static projectItems(
    items: FeedItemInput[],
    channelType: ChannelType,
    callerRole: string,
    options: FeedGenerationOptions,
  ): { projected: ProjectedItem[]; skipped: FeedSkippedItem[] } {
    const projected: ProjectedItem[] = [];
    const skipped: FeedSkippedItem[] = [];

    for (const item of Array.isArray(items) ? items : []) {
      const property = item?.property;
      if (!property || typeof property !== "object" || !item.policy) {
        skipped.push({ code: "(invalid)", reason: "feed item lacks property or policy" });
        continue;
      }
      const code = property.code ?? property.id ?? "(unknown)";
      const blockReason = publicationBlockReason(property, options.require_published === true);
      if (blockReason) {
        skipped.push({ code, reason: blockReason });
        continue;
      }

      const projection = ExposurePolicyEvaluator.projectForChannel({
        property,
        unit: item.unit,
        media_assets: item.media_assets,
        policy: item.policy,
        context: { action: "publish", channel_type: channelType, caller_role: callerRole },
        approval_record: item.approval_record,
        listing: item.listing,
      });

      // Se negado pela política/approval gate, ignora no feed
      if (!projection || projection.evaluation.decision === "deny") {
        skipped.push({ code, reason: projection?.evaluation.reasons[0] ?? "denied by exposure policy" });
        continue;
      }

      const visibleMedia = PUBLIC_CHANNELS.has(channelType)
        ? projection.media_assets.filter((m) => m.visibility !== "confidential" && m.visibility !== "off_market")
        : projection.media_assets;
      projected.push({
        projection: { ...projection, media_assets: visibleMedia },
        code,
        codeField: property.code ? "code" : "id",
      });
    }
    return { projected, skipped };
  }

  /**
   * Gera feed no padrão canônico PIBRAS XML.
   */
  public static generatePibrasXml(
    items: FeedItemInput[],
    channelType: ChannelType = "portal",
    callerRole = "portal_feed",
    options: FeedGenerationOptions = {},
  ): string {
    return PortalXMLGenerator.generatePibrasXmlReport(items, channelType, callerRole, options).xml;
  }

  /**
   * Gera o feed PIBRAS XML e relata o que foi efetivamente emitido
   * (contagem, códigos, campos) e o que foi ignorado.
   */
  public static generatePibrasXmlReport(
    items: FeedItemInput[],
    channelType: ChannelType = "portal",
    callerRole = "portal_feed",
    options: FeedGenerationOptions = {},
  ): FeedGenerationReport {
    const { projected, skipped } = PortalXMLGenerator.projectItems(items, channelType, callerRole, options);
    const track = new EmissionTracker(fieldGate(options.allowed_fields));
    const namespace = escapeXml(options.namespace ? slugifyNamespace(options.namespace) || FEED_NAMESPACE : FEED_NAMESPACE);
    const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', "<Listings>"];

    for (const { projection, code, codeField } of projected) {
      const p = projection.property;
      const u = projection.unit;
      const priceMasked = priceMaskedIn(projection);
      const salePrice = priceOf(p.asking_price, priceMasked);
      const rentPrice = priceOf(p.rent_price, priceMasked);
      const emitSale = track.take("asking_price", salePrice !== null);
      const emitRent = track.take("rent_price", rentPrice !== null);
      const addressDisplay = addressDisplayOf(projection);

      track.structural(codeField);
      track.structural("transaction_type");
      lines.push("  <Listing>");
      lines.push(`    <ExternalId namespace="${namespace}" key="property_${codeField}">${escapeXml(code)}</ExternalId>`);
      lines.push(`    <TransactionType>${escapeXml(p.transaction_type ?? "sale")}</TransactionType>`);
      if (track.take("headline", Boolean(p.headline))) {
        lines.push(`    <Title>${escapeXml(p.headline)}</Title>`);
      }
      lines.push(`    <PriceDisplay>${emitSale || emitRent ? "visible" : "on_request"}</PriceDisplay>`);
      if (emitSale) lines.push(`    <Price>${escapeXml(salePrice)}</Price>`);
      if (emitRent) lines.push(`    <RentPrice>${escapeXml(rentPrice)}</RentPrice>`);
      lines.push(`    <AddressDisplay>${addressDisplay}</AddressDisplay>`);
      if (track.take("address.neighborhood_raw", Boolean(u?.address?.neighborhood_raw))) {
        lines.push(`    <Neighborhood>${escapeXml(u?.address?.neighborhood_raw)}</Neighborhood>`);
      }
      if (track.take("address.city", Boolean(u?.address?.city))) {
        lines.push(`    <City>${escapeXml(u?.address?.city)}</City>`);
      }
      if (track.take("usable_area_m2", Boolean(u?.usable_area_m2))) {
        lines.push(`    <LivingArea>${escapeXml(u?.usable_area_m2)}</LivingArea>`);
      }
      if (track.take("bedrooms", isCount(u?.bedrooms))) {
        lines.push(`    <Bedrooms>${escapeXml(u?.bedrooms)}</Bedrooms>`);
      }
      if (track.take("media_assets", projection.media_assets.length > 0)) {
        lines.push("    <Media>");
        for (const media of projection.media_assets) {
          lines.push(`      <Item role="${escapeXml(media.media_role)}">${escapeXml(media.url)}</Item>`);
        }
        lines.push("    </Media>");
      }
      lines.push("  </Listing>");
    }

    lines.push("</Listings>");
    return {
      xml: lines.join("\n"),
      emitted_count: projected.length,
      emitted_codes: projected.map((item) => item.code),
      emitted_fields: track.list(),
      skipped,
    };
  }

  /**
   * Gera feed no padrão ZAP / VivaReal XML (<Carga><Imoveis>...).
   */
  public static generateZapXml(
    items: FeedItemInput[],
    channelType: ChannelType = "portal",
    callerRole = "portal_feed",
    options: FeedGenerationOptions = {},
  ): string {
    return PortalXMLGenerator.generateZapXmlReport(items, channelType, callerRole, options).xml;
  }

  /** Gera o feed ZAP XML com relatório de emissão. */
  public static generateZapXmlReport(
    items: FeedItemInput[],
    channelType: ChannelType = "portal",
    callerRole = "portal_feed",
    options: FeedGenerationOptions = {},
  ): FeedGenerationReport {
    const { projected, skipped } = PortalXMLGenerator.projectItems(items, channelType, callerRole, options);
    const track = new EmissionTracker(fieldGate(options.allowed_fields));
    const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', "<Carga>", "  <Imoveis>"];

    for (const { projection, code, codeField } of projected) {
      const p = projection.property;
      const u = projection.unit;
      const transaction: TransactionType = p.transaction_type ?? "sale";
      const priceMasked = priceMaskedIn(projection);
      const isSale = transaction === "sale" || transaction === "sale_rent";
      const isRent = transaction !== "sale";
      const salePrice = isSale ? priceOf(p.asking_price, priceMasked) : null;
      const rentPrice = isRent ? priceOf(p.rent_price, priceMasked) : null;
      const typeLabel = u?.property_type ? PROPERTY_TYPE_LABELS_PT[u.property_type] : "Apartamento";

      track.structural(codeField);
      track.structural("transaction_type");
      lines.push("    <Imovel>");
      lines.push(`      <CodigoImovel>${escapeXml(code)}</CodigoImovel>`);
      if (track.take("property_type", true)) lines.push(`      <TipoImovel>${escapeXml(typeLabel)}</TipoImovel>`);
      lines.push(`      <Finalidade>${escapeXml(ZAP_TRANSACTION_LABELS[transaction] ?? "Venda")}</Finalidade>`);
      if (track.take("headline", Boolean(p.headline))) lines.push(`      <Titulo>${escapeXml(p.headline)}</Titulo>`);
      if (track.take("summary", Boolean(p.summary))) lines.push(`      <Descricao>${escapeXml(p.summary)}</Descricao>`);
      if (track.take("asking_price", salePrice !== null)) lines.push(`      <PrecoVenda>${escapeXml(salePrice)}</PrecoVenda>`);
      if (track.take("rent_price", rentPrice !== null)) lines.push(`      <PrecoLocacao>${escapeXml(rentPrice)}</PrecoLocacao>`);
      if (track.take("usable_area_m2", Boolean(u?.usable_area_m2))) lines.push(`      <AreaUtil>${escapeXml(u?.usable_area_m2)}</AreaUtil>`);
      if (track.take("bedrooms", isCount(u?.bedrooms))) lines.push(`      <QtdDormitorios>${escapeXml(u?.bedrooms)}</QtdDormitorios>`);
      if (track.take("suites", isCount(u?.suites))) lines.push(`      <QtdSuites>${escapeXml(u?.suites)}</QtdSuites>`);
      if (track.take("parking_spaces", isCount(u?.parking_spaces))) lines.push(`      <QtdVagas>${escapeXml(u?.parking_spaces)}</QtdVagas>`);

      lines.push("      <Endereco>");
      const addr = u?.address;
      if (track.take("address.street", Boolean(addr?.street))) lines.push(`        <Logradouro>${escapeXml(addr?.street)}</Logradouro>`);
      if (track.take("address.number", Boolean(addr?.number))) lines.push(`        <Numero>${escapeXml(addr?.number)}</Numero>`);
      if (track.take("address.neighborhood_raw", Boolean(addr?.neighborhood_raw))) lines.push(`        <Bairro>${escapeXml(addr?.neighborhood_raw)}</Bairro>`);
      if (track.take("address.city", Boolean(addr?.city))) lines.push(`        <Cidade>${escapeXml(addr?.city)}</Cidade>`);
      if (track.take("address.state", Boolean(addr?.state))) lines.push(`        <Estado>${escapeXml(addr?.state)}</Estado>`);
      lines.push("      </Endereco>");

      if (track.take("media_assets", projection.media_assets.length > 0)) {
        lines.push("      <Fotos>");
        for (const media of projection.media_assets) {
          lines.push(`        <Foto>${escapeXml(media.url)}</Foto>`);
        }
        lines.push("      </Fotos>");
      }

      lines.push("    </Imovel>");
    }

    lines.push("  </Imoveis>");
    lines.push("</Carga>");
    return {
      xml: lines.join("\n"),
      emitted_count: projected.length,
      emitted_codes: projected.map((item) => item.code),
      emitted_fields: track.list(),
      skipped,
    };
  }
}
