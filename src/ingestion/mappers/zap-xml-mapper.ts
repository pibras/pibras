import { randomUUID } from "node:crypto";
import type {
  Unit,
  Property,
  Address,
  MediaAsset,
  Money,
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
  toText,
} from "../../dedupe/normalizer.ts";
import {
  parseBRLToCentavos,
  parseAreaM2,
  parseInteger,
  parseNonNegativeInteger,
  classifyPropertyType,
  classifyTransactionType,
  classifyPropertyStatus,
} from "./generic-csv-mapper.ts";
import { RawReceiver, deriveEntityId } from "../raw-receiver.ts";

export interface XMLItemParsed {
  code?: string | undefined;
  propertyType?: string | undefined;
  transactionType?: string | undefined;
  status?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  priceSale?: string | undefined;
  priceRent?: string | undefined;
  /** Moeda declarada em atributo (currency/moeda) do preço, quando houver. */
  priceCurrency?: string | undefined;
  condoFee?: string | undefined;
  iptuAnnual?: string | undefined;
  usableArea?: string | undefined;
  totalArea?: string | undefined;
  lotArea?: string | undefined;
  bedrooms?: string | undefined;
  suites?: string | undefined;
  bathrooms?: string | undefined;
  parkingSpaces?: string | undefined;
  street?: string | undefined;
  number?: string | undefined;
  complement?: string | undefined;
  unitNumber?: string | undefined;
  tower?: string | undefined;
  floor?: string | undefined;
  neighborhood?: string | undefined;
  city?: string | undefined;
  state?: string | undefined;
  postalCode?: string | undefined;
  latitude?: string | undefined;
  longitude?: string | undefined;
  photoUrls: string[];
  features: string[];
  /** Atributos do elemento do item (ex.: <Listing id="X" status="active">). */
  itemAttributes?: Record<string, string> | undefined;
  /** Diagnósticos de malformação do fragmento. */
  diagnostics?: XmlDiagnostic[] | undefined;
}

export interface ZapXMLMappedBundle {
  unit: Unit;
  property: Property;
  media_assets: MediaAsset[];
  raw_receipt: ReturnType<typeof RawReceiver.receive>;
  /** Avisos de qualidade (inclui "xml_malformed:<código>" e "status_unrecognized"). */
  warnings: string[];
}

/* ------------------------------------------------------------------ *
 * Scanner XML linear.
 *
 * Substitui as regex `<tag(?:\s+[^>]*)?>([\s\S]*?)</tag>`, que tinham custo
 * polinomial em tags abertas sem fechamento. Cada índice da entrada é visitado
 * um número constante de vezes; falhas que exigiriam reescanear (tag sem ">"
 * ou aspas não fechadas) encerram a leitura em vez de recomeçar adiante.
 * Entidades declaradas em DOCTYPE nunca são expandidas.
 * ------------------------------------------------------------------ */

/** Limite de tamanho de um feed/item XML (5 MiB). */
export const MAX_XML_INPUT_BYTES = 5 * 1024 * 1024;
const MAX_XML_DEPTH = 64;
const MAX_XML_ELEMENTS = 200_000;

const MAX_XML_DIAGNOSTICS = 50;

/** Malformação detectada pelo scanner (R4-08). */
export type XmlDiagnosticCode = "unterminated_tag" | "unmatched_closing_tag" | "unclosed_elements";

export interface XmlDiagnostic {
  code: XmlDiagnosticCode;
  /** Offset (em caracteres) onde o problema foi detectado. */
  position: number;
  detail: string;
}

export class XmlInputError extends Error {
  public readonly diagnostics: readonly XmlDiagnostic[];

  public constructor(message: string, diagnostics: readonly XmlDiagnostic[] = []) {
    super(message);
    this.name = "XmlInputError";
    this.diagnostics = diagnostics;
  }
}

export interface XmlElementNode {
  /** Nome local em minúsculas, sem prefixo de namespace ("ns:Tag" -> "tag"). */
  key: string;
  /** Atributos com nome em minúsculas e valor já decodificado. */
  attributes: Record<string, string>;
  children: XmlElementNode[];
  /** Texto direto (decodificado, incluindo CDATA). */
  text: string;
  innerStart: number;
  innerEnd: number;
  /** Offset do "<" de abertura. */
  outerStart?: number | undefined;
  /** Offset logo após o fechamento (ou fim da entrada, se não fechado). */
  outerEnd?: number | undefined;
}

export interface XmlParseResult {
  root: XmlElementNode;
  /** Até MAX_XML_DIAGNOSTICS ocorrências, na ordem do documento. */
  diagnostics: XmlDiagnostic[];
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

/** Decodifica as 5 entidades XML e referências numéricas válidas. */
export function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/gi, (match, body: string) => {
    const lower = body.toLowerCase();
    if (lower.startsWith("#")) {
      const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
      const valid = code === 0x9 || code === 0xa || code === 0xd || (code >= 0x20 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff));
      return valid ? String.fromCodePoint(code) : match;
    }
    return XML_ENTITIES[lower] ?? match;
  });
}

function assertXmlSize(xml: string): void {
  if (xml.length > MAX_XML_INPUT_BYTES || Buffer.byteLength(xml, "utf8") > MAX_XML_INPUT_BYTES) {
    throw new XmlInputError(`XML input exceeds the ${MAX_XML_INPUT_BYTES} byte limit`);
  }
}

function isNameStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_]/.test(ch);
}

function isNameChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\w.:-]/.test(ch);
}

function parseAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  let i = 0;
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i] ?? "")) i++;
    const nameStart = i;
    while (i < source.length && isNameChar(source[i])) i++;
    if (i === nameStart) { i++; continue; }
    const name = source.slice(nameStart, i).toLowerCase();
    while (i < source.length && /\s/.test(source[i] ?? "")) i++;
    if (source[i] !== "=") { attributes[name] = ""; continue; }
    i++;
    while (i < source.length && /\s/.test(source[i] ?? "")) i++;
    const quote = source[i];
    if (quote === "\"" || quote === "'") {
      const close = source.indexOf(quote, i + 1);
      const end = close === -1 ? source.length : close;
      attributes[name] = decodeXmlEntities(source.slice(i + 1, end));
      i = end + 1;
    } else {
      const valueStart = i;
      while (i < source.length && !/\s/.test(source[i] ?? "")) i++;
      attributes[name] = decodeXmlEntities(source.slice(valueStart, i));
    }
  }
  return attributes;
}

type OpenTagScan =
  | { kind: "tag"; key: string; attributes: Record<string, string>; end: number; selfClosing: boolean }
  | { kind: "not_a_tag" }
  | { kind: "unterminated" };

/** Nome local de um nome qualificado: "ns:Listing" -> "listing". */
function localElementKey(qualifiedName: string): string {
  return qualifiedName.slice(qualifiedName.lastIndexOf(":") + 1).toLowerCase();
}

function scanOpenTag(xml: string, start: number): OpenTagScan {
  if (!isNameStart(xml[start + 1])) return { kind: "not_a_tag" };
  let i = start + 1;
  while (i < xml.length && isNameChar(xml[i])) i++;
  const key = localElementKey(xml.slice(start + 1, i));
  const attrStart = i;
  let quote: string | null = null;
  for (; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      const selfClosing = xml[i - 1] === "/";
      const attrSource = xml.slice(attrStart, selfClosing ? i - 1 : i);
      return { kind: "tag", key, attributes: parseAttributes(attrSource), end: i, selfClosing };
    }
  }
  return { kind: "unterminated" };
}

function newNode(key: string, attributes: Record<string, string>, innerStart: number, outerStart: number): XmlElementNode {
  return { key, attributes, children: [], text: "", innerStart, innerEnd: innerStart, outerStart, outerEnd: innerStart };
}

/**
 * Converte XML em árvore leve de elementos. Tolerante a tags não fechadas
 * (fechadas no fim) e a fechamentos órfãos (ignorados). Para saber se a
 * entrada estava malformada, use parseXmlDocumentWithDiagnostics.
 */
export function parseXmlDocument(xml: string): XmlElementNode {
  return parseXmlDocumentWithDiagnostics(xml).root;
}

/**
 * Como parseXmlDocument, mas devolve também os diagnósticos de malformação:
 * tag sem ">" (`unterminated_tag`), fechamento sem abertura correspondente
 * (`unmatched_closing_tag`) e elementos fechados implicitamente ou ainda
 * abertos no fim da entrada (`unclosed_elements`). Um feed truncado no
 * download sempre produz pelo menos um diagnóstico.
 */
export function parseXmlDocumentWithDiagnostics(xml: string): XmlParseResult {
  const source = toText(xml);
  assertXmlSize(source);
  const length = source.length;
  const root = newNode("#root", {}, 0, 0);
  const stack: XmlElementNode[] = [root];
  const diagnostics: XmlDiagnostic[] = [];
  const report = (code: XmlDiagnosticCode, position: number, detail: string): void => {
    if (diagnostics.length < MAX_XML_DIAGNOSTICS) diagnostics.push({ code, position, detail });
  };
  let elementCount = 0;
  let i = 0;

  const current = (): XmlElementNode => stack[stack.length - 1] ?? root;

  while (i < length) {
    const lt = source.indexOf("<", i);
    const textEnd = lt === -1 ? length : lt;
    if (textEnd > i) current().text += decodeXmlEntities(source.slice(i, textEnd));
    if (lt === -1) break;
    i = lt;

    if (source.startsWith("<![CDATA[", i)) {
      const end = source.indexOf("]]>", i + 9);
      current().text += source.slice(i + 9, end === -1 ? length : end);
      i = end === -1 ? length : end + 3;
      continue;
    }
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4);
      i = end === -1 ? length : end + 3;
      continue;
    }
    if (source.startsWith("<?", i)) {
      const end = source.indexOf("?>", i + 2);
      i = end === -1 ? length : end + 2;
      continue;
    }
    if (source.startsWith("<!", i)) {
      const end = source.indexOf(">", i + 2);
      i = end === -1 ? length : end + 1;
      continue;
    }
    if (source.startsWith("</", i)) {
      const end = source.indexOf(">", i + 2);
      if (end === -1) {
        report("unterminated_tag", i, "closing tag without '>'");
        break;
      }
      const key = localElementKey(source.slice(i + 2, end).trim());
      const closed = closeElement(stack, key, i, end + 1);
      if (closed === null) report("unmatched_closing_tag", i, `</${key}> has no matching open element`);
      else if (closed.length > 0) report("unclosed_elements", i, `implicitly closed by </${key}>: ${closed.join(", ")}`);
      i = end + 1;
      continue;
    }

    const scan = scanOpenTag(source, i);
    if (scan.kind === "unterminated") {
      report("unterminated_tag", i, "open tag without '>'");
      break;
    }
    if (scan.kind === "not_a_tag") {
      current().text += "<";
      i += 1;
      continue;
    }
    elementCount++;
    if (elementCount > MAX_XML_ELEMENTS) throw new XmlInputError(`XML exceeds ${MAX_XML_ELEMENTS} elements`);
    const node = newNode(scan.key, scan.attributes, scan.end + 1, i);
    current().children.push(node);
    if (!scan.selfClosing) {
      stack.push(node);
      if (stack.length - 1 > MAX_XML_DEPTH) throw new XmlInputError(`XML nesting exceeds depth ${MAX_XML_DEPTH}`);
    }
    i = scan.end + 1;
  }

  if (stack.length > 1) {
    const open = stack.slice(1).map((node) => node.key);
    report("unclosed_elements", length, `open at end of input: ${open.slice(0, 10).join(", ")}${open.length > 10 ? ", ..." : ""}`);
  }
  for (let depth = stack.length - 1; depth >= 1; depth--) {
    const open = stack[depth];
    if (open) {
      open.innerEnd = length;
      open.outerEnd = length;
    }
  }
  root.innerEnd = length;
  root.outerEnd = length;
  return { root, diagnostics };
}

/**
 * Fecha o elemento aberto mais interno com o nome. Devolve os nomes dos
 * elementos internos fechados implicitamente, ou null quando não há
 * elemento aberto com esse nome (fechamento órfão, ignorado).
 */
function closeElement(stack: XmlElementNode[], key: string, position: number, closeEnd: number): string[] | null {
  for (let depth = stack.length - 1; depth >= 1; depth--) {
    if (stack[depth]?.key !== key) continue;
    const implicitlyClosed: string[] = [];
    for (let inner = stack.length - 1; inner >= depth; inner--) {
      const node = stack[inner];
      if (!node) continue;
      node.innerEnd = position;
      node.outerEnd = inner === depth ? closeEnd : position;
      if (inner !== depth) implicitlyClosed.push(node.key);
    }
    stack.length = depth;
    return implicitlyClosed;
  }
  return null;
}

/** Busca em profundidade (ordem do documento) do primeiro elemento com o nome. */
export function findFirstElement(node: XmlElementNode, tagName: string): XmlElementNode | undefined {
  const key = tagName.toLowerCase();
  const pending: XmlElementNode[] = [...node.children].reverse();
  while (pending.length > 0) {
    const next = pending.pop();
    if (!next) break;
    if (next.key === key) return next;
    for (let idx = next.children.length - 1; idx >= 0; idx--) {
      const child = next.children[idx];
      if (child) pending.push(child);
    }
  }
  return undefined;
}

/** Elementos mais externos com o nome, em ordem do documento. */
export function findOutermostElements(node: XmlElementNode, tagName: string): XmlElementNode[] {
  const key = tagName.toLowerCase();
  const found: XmlElementNode[] = [];
  const pending: XmlElementNode[] = [...node.children].reverse();
  while (pending.length > 0) {
    const next = pending.pop();
    if (!next) break;
    if (next.key === key) {
      found.push(next);
      continue;
    }
    for (let idx = next.children.length - 1; idx >= 0; idx--) {
      const child = next.children[idx];
      if (child) pending.push(child);
    }
  }
  return found;
}

function leafText(node: XmlElementNode | undefined): string | undefined {
  if (!node || node.children.length > 0) return undefined;
  const text = node.text.trim();
  return text.length > 0 ? text : undefined;
}

function nodeContent(source: string, node: XmlElementNode): string | undefined {
  const content = node.children.length === 0 ? node.text.trim() : source.slice(node.innerStart, node.innerEnd).trim();
  return content.length > 0 ? content : undefined;
}

/**
 * Conteúdo do primeiro elemento com o nome: texto decodificado (entidades e
 * CDATA) para elementos folha; XML interno bruto para elementos com filhos.
 */
export function extractTagContent(xmlChunk: string, tagName: string): string | undefined {
  const source = toText(xmlChunk);
  const node = findFirstElement(parseXmlDocument(source), tagName);
  return node ? nodeContent(source, node) : undefined;
}

/** Conteúdo de todos os elementos mais externos com o nome. */
export function extractAllTagContents(xmlChunk: string, tagName: string): string[] {
  const source = toText(xmlChunk);
  return findOutermostElements(parseXmlDocument(source), tagName)
    .map((node) => nodeContent(source, node))
    .filter((content): content is string => content !== undefined);
}

/**
 * Extrai o identificador da unidade a partir do complemento do endereço.
 *
 * Feeds brasileiros trazem a unidade no complemento ("Apto 71", "Cj 402",
 * "Casa 3"); o campo <Numero> pertence ao logradouro. Retorna null quando o
 * complemento não carrega um identificador reconhecível, para que a chave de
 * deduplicação não seja construída sobre um valor errado.
 */
export function extractUnitNumber(complement?: unknown): string | null {
  const text = toText(complement).trim();
  if (!text) return null;
  const match = text.match(/\b(?:apto?|apartamento|unidade|cj|conjunto|sala|casa|lote)\.?\s*([0-9]+[a-z]?)\b/i);
  if (match?.[1]) return match[1].toUpperCase();
  const bare = text.match(/^([0-9]+[a-z]?)$/i);
  return bare?.[1] ? bare[1].toUpperCase() : null;
}

const MEDIA_CONTAINERS = ["Fotos", "Media", "Midias", "Imagens", "Photos", "Images"];
const MEDIA_URL_ATTRIBUTES = ["url", "href", "src"];

/**
 * Coleta URLs de fotos apenas dentro de blocos de mídia. Itens marcados com
 * medium/tipo diferente de imagem (vídeo, tour) são ignorados, e só URLs
 * http(s) válidas são aceitas.
 */
function collectPhotoUrls(item: XmlElementNode): string[] {
  const urls: string[] = [];
  const pushCandidate = (candidate: string): void => {
    for (const token of candidate.split(/\s+/)) {
      const url = toHttpUrl(token);
      if (url && !urls.includes(url)) urls.push(url);
    }
  };

  for (const containerName of MEDIA_CONTAINERS) {
    for (const container of findOutermostElements(item, containerName)) {
      const pending: XmlElementNode[] = [container];
      while (pending.length > 0) {
        const node = pending.pop();
        if (!node) break;
        const medium = (node.attributes["medium"] ?? node.attributes["tipo"] ?? node.attributes["type"] ?? "").toLowerCase();
        if (medium && !["image", "photo", "foto", "imagem"].includes(medium)) continue;
        for (const attr of MEDIA_URL_ATTRIBUTES) {
          const value = node.attributes[attr];
          if (value) pushCandidate(value);
        }
        const text = leafText(node);
        if (text) pushCandidate(text);
        for (let idx = node.children.length - 1; idx >= 0; idx--) {
          const child = node.children[idx];
          if (child) pending.push(child);
        }
      }
    }
    if (urls.length > 0) break;
  }
  return urls;
}

function collectFeatures(item: XmlElementNode): string[] {
  const container = findFirstElement(item, "Caracteristicas") ?? findFirstElement(item, "Features");
  if (!container) return [];
  const features: string[] = [];
  const pending: XmlElementNode[] = [...container.children].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) break;
    const text = leafText(node);
    if (text && !features.includes(text)) features.push(text);
    for (let idx = node.children.length - 1; idx >= 0; idx--) {
      const child = node.children[idx];
      if (child) pending.push(child);
    }
  }
  return features;
}

/**
 * Blocos aninhados cujos campos homônimos (Numero, Status, Tipo, Price) não
 * descrevem o imóvel: contato do anunciante e simulação de financiamento.
 * As buscas de campo do item não descem neles (R4-08).
 */
const NON_PROPERTY_CONTAINERS: ReadonlySet<string> = new Set([
  "contactinfo", "contact", "contato", "anunciante", "advertiser", "corretor", "broker",
  "imobiliaria", "financiamento", "financing",
]);

/** Primeiro elemento com o nome, sem descer em blocos de contato/financiamento. */
function findFirstFieldElement(node: XmlElementNode, tagName: string): XmlElementNode | undefined {
  const key = tagName.toLowerCase();
  const pending: XmlElementNode[] = [...node.children].reverse();
  while (pending.length > 0) {
    const next = pending.pop();
    if (!next) break;
    if (next.key === key) return next;
    if (NON_PROPERTY_CONTAINERS.has(next.key)) continue;
    for (let idx = next.children.length - 1; idx >= 0; idx--) {
      const child = next.children[idx];
      if (child) pending.push(child);
    }
  }
  return undefined;
}

function firstLeaf(item: XmlElementNode, ...tagNames: string[]): string | undefined {
  for (const name of tagNames) {
    const text = leafText(findFirstFieldElement(item, name));
    if (text !== undefined) return text;
  }
  return undefined;
}

function firstElement(item: XmlElementNode, ...tagNames: string[]): XmlElementNode | undefined {
  for (const name of tagNames) {
    const node = findFirstFieldElement(item, name);
    if (node && leafText(node) !== undefined) return node;
  }
  return undefined;
}

/** Elementos que delimitam um imóvel dentro de um feed. */
const ITEM_ELEMENT_KEYS: readonly string[] = ["listing", "imovel", "property"];

/** O elemento do item quando o fragmento o inclui ("<Listing id=..>...</Listing>"). */
function itemElement(root: XmlElementNode): XmlElementNode | undefined {
  const [only, ...others] = root.children;
  return only && others.length === 0 && ITEM_ELEMENT_KEYS.includes(only.key) ? only : undefined;
}

function describeDiagnostics(diagnostics: readonly XmlDiagnostic[]): string {
  return diagnostics.slice(0, 3).map((d) => `${d.code}@${d.position}: ${d.detail}`).join("; ");
}

function parseCoordinate(val: string | undefined, limit: number): number | null {
  if (!val) return null;
  const num = Number(val.replace(",", "."));
  return Number.isFinite(num) && num !== 0 && Math.abs(num) <= limit ? num : null;
}

function priceWithCurrency(raw: string | undefined, currency: string | undefined, warnings: string[]): Money | undefined {
  const parsed = parseBRLToCentavos(raw);
  if (!parsed) {
    if (raw !== undefined) warnings.push("price_unparseable");
    return undefined;
  }
  // Preço de venda/locação zero vem de "consulte": nunca vira anúncio por R$ 0 (R4-04).
  if (parsed.amount === 0) {
    warnings.push("price_zero");
    return undefined;
  }
  const declared = currency?.trim().toUpperCase();
  if (!declared || declared === "BRL" || declared === "R$") return parsed;
  if (declared === "USD" || declared === "EUR") return { amount: parsed.amount, currency: declared };
  warnings.push(`price_currency_unsupported:${declared}`);
  return undefined;
}

export class ZapXMLMapper {
  /**
   * Extrai blocos individuais de imóveis de um feed XML completo (ZAP, VivaReal, OLX ou PIBRAS).
   * Lança XmlInputError quando o feed excede MAX_XML_INPUT_BYTES.
   */
  public static splitXmlItems(xmlContent: string, options?: { strict?: boolean | undefined }): string[] {
    return ZapXMLMapper.splitXmlItemsWithDiagnostics(xmlContent, options).items;
  }

  /**
   * Como splitXmlItems, mas devolve os diagnósticos do feed inteiro. Cada item
   * é devolvido com o próprio elemento ("<Listing id=..>...</Listing>"), para
   * preservar os atributos dele. Com `strict: true`, um feed malformado lança
   * XmlInputError em vez de produzir itens possivelmente truncados.
   */
  public static splitXmlItemsWithDiagnostics(
    xmlContent: string,
    options?: { strict?: boolean | undefined },
  ): { items: string[]; diagnostics: XmlDiagnostic[] } {
    const source = toText(xmlContent);
    const { root, diagnostics } = parseXmlDocumentWithDiagnostics(source);
    if (options?.strict === true && diagnostics.length > 0) {
      throw new XmlInputError(`Malformed XML feed: ${describeDiagnostics(diagnostics)}`, diagnostics);
    }
    for (const tag of ITEM_ELEMENT_KEYS) {
      const items = findOutermostElements(root, tag)
        .filter((node) => source.slice(node.innerStart, node.innerEnd).trim().length > 0 || Object.keys(node.attributes).length > 0)
        .map((node) => source.slice(node.outerStart ?? node.innerStart, node.outerEnd ?? node.innerEnd).trim());
      if (items.length > 0) return { items, diagnostics };
    }
    return { items: [], diagnostics };
  }

  /**
   * Converte um fragmento XML de um imóvel em dados estruturados.
   */
  public static parseItem(itemXml: string): XMLItemParsed {
    const { root, diagnostics } = parseXmlDocumentWithDiagnostics(toText(itemXml));
    const item = root;
    const itemAttributes = { ...(itemElement(root)?.attributes ?? {}) };
    const attributeCode = itemAttributes["id"] ?? itemAttributes["codigo"] ?? itemAttributes["code"] ?? itemAttributes["externalid"];

    const priceSaleNode = firstElement(item, "PrecoVenda", "ValorVenda", "Price", "ListPrice", "SalePrice");
    const priceRentNode = firstElement(item, "PrecoLocacao", "ValorLocacao", "RentPrice", "RentalPrice");
    const currencyAttr = (node: XmlElementNode | undefined): string | undefined =>
      node?.attributes["currency"] ?? node?.attributes["moeda"];
    const stateNode = firstElement(item, "UF", "Estado", "State");

    return {
      code: firstLeaf(item, "ExternalId", "CodigoImovel", "ListingID", "Code") ?? (attributeCode?.trim() || undefined),
      itemAttributes,
      diagnostics,
      propertyType: firstLeaf(item, "TipoImovel", "PropertyType", "Tipo"),
      transactionType: firstLeaf(item, "TransactionType", "Finalidade", "TipoNegocio"),
      status: firstLeaf(item, "Status", "StatusImovel", "Situacao"),
      title: firstLeaf(item, "Title", "Titulo"),
      description: firstLeaf(item, "Description", "Descricao"),
      priceSale: leafText(priceSaleNode),
      priceRent: leafText(priceRentNode),
      priceCurrency: currencyAttr(priceSaleNode) ?? currencyAttr(priceRentNode),
      condoFee: firstLeaf(item, "ValorCondominio", "CondoFee", "TaxaCondominio", "PropertyAdministrationFee"),
      iptuAnnual: firstLeaf(item, "ValorIPTU", "IPTU", "PropertyTax", "YearlyTax"),
      usableArea: firstLeaf(item, "AreaUtil", "AreaPrivativa", "LivingArea"),
      totalArea: firstLeaf(item, "AreaTotal", "TotalArea"),
      lotArea: firstLeaf(item, "AreaTerreno", "LotArea"),
      bedrooms: firstLeaf(item, "QtdDormitorios", "Bedrooms", "Quartos"),
      suites: firstLeaf(item, "QtdSuites", "Suites"),
      bathrooms: firstLeaf(item, "QtdBanheiros", "Bathrooms"),
      parkingSpaces: firstLeaf(item, "QtdVagas", "Garage", "Vagas"),
      // <Endereco> só vale como logradouro quando é folha; como bloco
      // agrupador ele contém os demais campos.
      street: firstLeaf(item, "Logradouro", "Street", "Endereco", "Address"),
      number: firstLeaf(item, "Numero", "Number", "StreetNumber"),
      complement: firstLeaf(item, "Complemento", "Complement"),
      unitNumber: firstLeaf(item, "Unidade", "NumeroUnidade", "UnitNumber"),
      tower: firstLeaf(item, "Torre", "Bloco", "Tower"),
      floor: firstLeaf(item, "Andar", "Floor"),
      neighborhood: firstLeaf(item, "Bairro", "Neighborhood"),
      city: firstLeaf(item, "Cidade", "City"),
      state: stateNode?.attributes["abbreviation"] ?? leafText(stateNode),
      postalCode: firstLeaf(item, "CEP", "PostalCode"),
      latitude: firstLeaf(item, "Latitude"),
      longitude: firstLeaf(item, "Longitude"),
      photoUrls: collectPhotoUrls(item),
      features: collectFeatures(item),
    };
  }

  /**
   * Mapeia um fragmento XML para as entidades canônicas PIBRAS.
   * Itens de feed entram com `published: false` — publicação exige aprovação.
   */
  public static mapXmlItem(
    itemXml: string,
    options?: {
      batch_id?: string;
      source_system?: "zap_vivareal" | "olx" | "xml_generic";
      /** Lança XmlInputError (com diagnostics) se o fragmento estiver malformado. */
      strict?: boolean | undefined;
      /** IDs de ingestão e de entidade derivados de (fonte, código, digest). */
      deterministic_ids?: boolean | undefined;
    },
  ): ZapXMLMappedBundle {
    const sourceSystem = options?.source_system ?? "zap_vivareal";
    const deterministic = options?.deterministic_ids === true;
    const rawXml = toText(itemXml);
    const parsed = this.parseItem(rawXml);
    const diagnostics = parsed.diagnostics ?? [];
    if (options?.strict === true && diagnostics.length > 0) {
      throw new XmlInputError(`Malformed XML item: ${describeDiagnostics(diagnostics)}`, diagnostics);
    }
    // Item truncado ou malformado: entra com aviso explícito, nunca em silêncio.
    const warnings: string[] = [...new Set(diagnostics.map((d) => `xml_malformed:${d.code}`))];

    // O digest é calculado sobre o XML original, não sobre a interpretação,
    // para que a prova de origem seja reproduzível a partir do feed.
    const receipt = RawReceiver.receive({
      source_system: sourceSystem,
      source_record_id: parsed.code,
      payload: { raw_xml: rawXml },
      sync_batch_id: options?.batch_id,
      deterministic_id: deterministic,
    });

    const now = new Date().toISOString();
    const unitId = deterministic ? deriveEntityId(receipt, "unit") : randomUUID();
    const propertyId = deterministic ? deriveEntityId(receipt, "property") : randomUUID();

    const state = normalizeUF(parsed.state);
    if (parsed.state !== undefined && state === null) warnings.push("state_unrecognized");
    const street = parsed.street ?? null;
    const number = parsed.number ?? null;
    const neighborhood = parsed.neighborhood ?? null;
    const city = parsed.city ?? null;

    const address: Address = {
      street,
      number,
      complement: parsed.complement ?? null,
      neighborhood_id: null,
      neighborhood_raw: neighborhood,
      city,
      state,
      postal_code: normalizePostalCode(parsed.postalCode) || null,
      country: "BR",
      latitude: parseCoordinate(parsed.latitude, 90),
      longitude: parseCoordinate(parsed.longitude, 180),
      formatted: formatAddressLine({ street, number, neighborhood, city, state }),
    };

    const usableArea = parseAreaM2(parsed.usableArea);
    const totalArea = parseAreaM2(parsed.totalArea);
    const lotArea = parseAreaM2(parsed.lotArea);
    const bedrooms = parseNonNegativeInteger(parsed.bedrooms);
    const suites = parseNonNegativeInteger(parsed.suites);
    const bathrooms = parseNonNegativeInteger(parsed.bathrooms);
    const parking = parseNonNegativeInteger(parsed.parkingSpaces);
    const floor = parseInteger(parsed.floor);

    const askingPrice = priceWithCurrency(parsed.priceSale, parsed.priceCurrency, warnings);
    const rentPrice = priceWithCurrency(parsed.priceRent, parsed.priceCurrency, warnings);
    const condoFee = parseBRLToCentavos(parsed.condoFee);
    const iptuAnnual = parseBRLToCentavos(parsed.iptuAnnual);

    // O <Numero> do feed é o número do logradouro, não da unidade. Reutilizá-lo
    // como unit_number colapsava todos os apartamentos de um mesmo endereço
    // na mesma chave determinística de deduplicação.
    const unitToken = normalizeUnitToken(parsed.unitNumber) ?? normalizeUnitToken(extractUnitNumber(parsed.complement));
    const unitNumber = unitToken ? unitToken.toUpperCase() : null;
    const tower = parsed.tower
      ?? (extractEmbeddedTowerToken(parsed.unitNumber) ?? extractEmbeddedTowerToken(parsed.complement))?.toUpperCase()
      ?? null;
    const dedupeKey = buildUnitDedupeKey({
      address,
      tower,
      floor: floor ?? null,
      unit_number: unitNumber,
    });
    const addrKey = buildNormalizedAddressKey(address);
    const areaSig = buildAreaSignature({
      usable_area_m2: usableArea ?? null,
      bedrooms: bedrooms ?? null,
      suites: suites ?? null,
      parking_spaces: parking ?? null,
    });

    const propertyType = classifyPropertyType(parsed.propertyType);
    if (!propertyType.recognized) warnings.push("property_type_unrecognized");
    const transaction = classifyTransactionType(parsed.transactionType);
    const status = classifyPropertyStatus(parsed.status);
    if (parsed.status !== undefined && !status.recognized) warnings.push("status_unrecognized");

    const audit: AuditStamp = {
      created_at: now,
      updated_at: now,
      created_by: "zap_xml_connector",
      updated_by: null,
      version: 1,
      record_state: "draft",
      completeness_score: usableArea && askingPrice && parsed.neighborhood ? 85 : 55,
      ...(warnings.length > 0 ? { data_quality: { missing_fields: [], warnings } } : {}),
    };

    const unit: Unit = {
      id: unitId,
      building_id: null,
      matricula: null,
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
      lot_area_m2: lotArea ?? null,
      bedrooms: bedrooms ?? null,
      suites: suites ?? null,
      bathrooms: bathrooms ?? null,
      parking_spaces: parking ?? null,
      features: parsed.features,
      condo_fee: condoFee,
      iptu_annual: iptuAnnual,
      provenance: receipt.provenance,
      audit,
    };

    const externalIds = parsed.code
      ? [{ namespace: sourceSystem, key: "code", value: parsed.code }]
      : [];

    const property: Property = {
      id: propertyId,
      code: parsed.code ?? null,
      external_ids: externalIds,
      unit_id: unitId,
      building_id: null,
      transaction_type: transaction.value,
      property_status: status.value,
      availability: "available",
      asking_price: askingPrice,
      rent_price: rentPrice,
      min_accepted_price: undefined,
      exclusive: false,
      exclusivity_until: null,
      headline: parsed.title ?? `Imóvel em ${parsed.neighborhood || parsed.city || "local não informado"}`,
      summary: parsed.description ?? null,
      primary_broker_id: null,
      published: false,
      last_price_change_at: null,
      owners: [],
      brokers: [],
      provenance: receipt.provenance,
      audit,
    };

    const mediaAssets: MediaAsset[] = parsed.photoUrls.map((url, idx) => ({
      id: deterministic ? deriveEntityId(receipt, `media:${idx}`) : randomUUID(),
      scope: "property",
      property_id: propertyId,
      unit_id: unitId,
      building_id: null,
      media_type: "photo",
      media_role: idx === 0 ? "cover" : "gallery",
      url,
      storage_key: null,
      width: null,
      height: null,
      duration_s: null,
      order_index: idx,
      caption: null,
      visibility: "public",
      is_cover: idx === 0,
      checksum: null,
      ai_tags: [],
      provenance: receipt.provenance,
      audit,
    }));

    return {
      unit,
      property,
      media_assets: mediaAssets,
      raw_receipt: receipt,
      warnings,
    };
  }
}
