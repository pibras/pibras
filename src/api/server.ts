import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import {
  RawReceiver,
  GenericCSVMapper,
  KenloMapper,
  ZapXMLMapper,
  UnitMatcher,
  SurvivorshipArbitrator,
  ExposurePolicyEvaluator,
  PortalXMLGenerator,
  FeedDispatcher,
  resolveSourceTrustTier,
  type RawIngestionPayload,
  type KenloRawPayload,
  type UnitMatchCandidate,
  type ApprovalRecord,
  type FeedItemInput,
  type ListingDisplayInput,
  type SharingGovernance,
} from "../core.ts";
import { TwentyCRMSync } from "../distribution/twenty-crm-sync.ts";
import {
  ChannelType as ChannelTypeSchema,
  ExposureLevel as ExposureLevelSchema,
  PolicyAction as PolicyActionSchema,
  PolicyDecision as PolicyDecisionSchema,
  PolicyEffect as PolicyEffectSchema,
  SourceSystem as SourceSystemSchema,
} from "../../types/mbras.ts";
import type { Property, Unit, ExposurePolicy, MediaAsset, TrustTier } from "../../types/mbras.ts";

export interface ServerOptions {
  port?: number | undefined;
  host?: string | undefined;
}

/** Versão do padrão servida em `/health` (mesma de `package.json` e `openapi.yaml`). */
export const API_VERSION = "0.2.0";
/** Limite rígido do corpo JSON (1 MiB). Acima disso a resposta é 413. */
export const MAX_JSON_BODY_BYTES = 1_048_576;
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 15_000;
const MAX_STRING_FIELD_LENGTH = 256;
const MAX_FEED_ITEMS = 1_000;
const MAX_POLICY_RULES = 200;
const ARBITRATION_ENTITY_TYPES = ["property", "unit", "building", "party"] as const;
const FEED_FORMATS = ["zap", "pibras"] as const;

/** Erro com status HTTP e código estável; a mensagem nunca carrega dados do corpo. */
export class HttpError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function badRequest(message: string): HttpError {
  return new HttpError(400, "INVALID_REQUEST", message);
}

function payloadTooLarge(limit: number): HttpError {
  return new HttpError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${limit} bytes`);
}

/**
 * Lê o corpo como bytes e só decodifica UTF-8 no fim, para não corromper
 * caracteres multibyte divididos entre chunks. Corpo ausente ou JSON malformado
 * viram 400; corpo acima de `maxBytes` vira 413 sem ser acumulado.
 */
export function parseJsonBody<T = unknown>(req: IncomingMessage, maxBytes: number = MAX_JSON_BODY_BYTES): Promise<T> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(payloadTooLarge(maxBytes));
      return;
    }

    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    const fail = (error: HttpError): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      received += bytes.length;
      if (received > maxBytes) {
        fail(payloadTooLarge(maxBytes));
        return;
      }
      chunks.push(bytes);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks, received).toString("utf8");
      if (text.trim() === "") {
        reject(new HttpError(400, "EMPTY_BODY", "Request body is required"));
        return;
      }
      try {
        resolve(JSON.parse(text) as T);
      } catch {
        reject(new HttpError(400, "MALFORMED_JSON", "Request body is not valid JSON"));
      }
    });
    req.on("error", () => fail(new HttpError(400, "BODY_READ_ERROR", "Request body could not be read")));
  });
}

export function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data, null, 2));
}

export function sendXml(res: ServerResponse, statusCode: number, xml: string): void {
  res.writeHead(statusCode, { "Content-Type": "application/xml; charset=utf-8" });
  res.end(xml);
}

/**
 * Extrai e valida a credencial portadora exigida por `openapi.yaml`.
 *
 * O token esperado vem de PIBRAS_API_TOKEN. Sem essa variável o servidor
 * recusa toda rota autenticada: falhar fechado é a única opção segura. A
 * comparação é feita em bytes UTF-8, então tokens multibyte com o mesmo
 * número de unidades UTF-16 não chegam a `timingSafeEqual` com tamanhos
 * diferentes (o que lançaria RangeError e viraria 500).
 */
export function authorize(req: IncomingMessage): { ok: true } | { ok: false; status: 401 | 403; error: string } {
  const expected = process.env["PIBRAS_API_TOKEN"];
  const header = req.headers.authorization;

  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    return { ok: false, status: 401, error: "Missing bearer credential" };
  }
  if (!expected) {
    return { ok: false, status: 403, error: "Server has no PIBRAS_API_TOKEN configured; authenticated routes are disabled" };
  }
  const presented = Buffer.from(header.slice("Bearer ".length).trim(), "utf8");
  const reference = Buffer.from(expected, "utf8");
  if (presented.length !== reference.length || !timingSafeEqual(presented, reference)) {
    return { ok: false, status: 403, error: "Invalid bearer credential" };
  }
  return { ok: true };
}

/* ------------------------------------------------------------------ *
 * Validação de entrada (fronteira do sistema)
 * ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, name: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw badRequest(`${name} must be a JSON object`);
  return value;
}

function requireNonEmptyObject(value: unknown, name: string): Record<string, unknown> {
  const object = requireObject(value, name);
  if (Object.keys(object).length === 0) throw badRequest(`${name} must not be empty`);
  return object;
}

function optionalObject(value: unknown, name: string): Record<string, unknown> | null {
  return value === undefined || value === null ? null : requireObject(value, name);
}

/** Entidade canônica mínima: objeto com `id` textual. */
function requireEntity(value: unknown, name: string): Record<string, unknown> {
  const entity = requireObject(value, name);
  if (typeof entity["id"] !== "string" || entity["id"] === "") throw badRequest(`${name}.id must be a non-empty string`);
  return entity;
}

function requireNonEmptyString(value: unknown, name: string, maxLength: number = MAX_STRING_FIELD_LENGTH): string {
  if (typeof value !== "string" || value.trim() === "") throw badRequest(`${name} must be a non-empty string`);
  if (value.length > maxLength) throw badRequest(`${name} exceeds ${maxLength} characters`);
  return value;
}

function optionalString(value: unknown, name: string): string | null | undefined {
  if (value === undefined || value === null) return value;
  return requireNonEmptyString(value, name);
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw badRequest(`${name} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function requireArray(value: unknown, name: string, maxItems: number, allowEmpty = false): unknown[] {
  if (!Array.isArray(value)) throw badRequest(`${name} must be an array`);
  if (!allowEmpty && value.length === 0) throw badRequest(`${name} must not be empty`);
  if (value.length > maxItems) throw badRequest(`${name} exceeds ${maxItems} items`);
  return value;
}

function optionalStringArray(value: unknown, name: string, allowed?: readonly string[]): string[] {
  if (value === undefined || value === null) return [];
  return requireArray(value, name, MAX_POLICY_RULES, true).map((item, index) =>
    allowed ? requireEnum(item, allowed, `${name}[${index}]`) : requireNonEmptyString(item, `${name}[${index}]`),
  );
}

function optionalObjectArray(value: unknown, name: string): Record<string, unknown>[] | undefined {
  if (value === undefined || value === null) return undefined;
  return requireArray(value, name, MAX_FEED_ITEMS, true).map((item, index) => requireObject(item, `${name}[${index}]`));
}

function requireTrustTier(value: unknown, name: string): TrustTier {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 6) {
    throw badRequest(`${name} must be an integer between 1 and 6`);
  }
  return value;
}

const RULE_ACTIONS: readonly string[] = [...PolicyActionSchema.options, "*"];

function validateRule(value: unknown, name: string): void {
  const rule = requireObject(value, name);
  requireEnum(rule["effect"], PolicyEffectSchema.options, `${name}.effect`);
  optionalStringArray(rule["actions"], `${name}.actions`, RULE_ACTIONS);
  optionalStringArray(rule["fields"], `${name}.fields`);
  optionalStringArray(rule["roles"], `${name}.roles`);
  if (rule["priority"] !== undefined && !Number.isInteger(rule["priority"])) throw badRequest(`${name}.priority must be an integer`);
  if (rule["conditions"] !== undefined) requireObject(rule["conditions"], `${name}.conditions`);
}

/** Validação estrutural da ExposurePolicy; normaliza listas ausentes para `[]`. */
function requirePolicy(value: unknown, name: string): ExposurePolicy {
  const policy = requireObject(value, name);
  requireEnum(policy["exposure_level"], ExposureLevelSchema.options, `${name}.exposure_level`);
  requireEnum(policy["default_decision"], PolicyDecisionSchema.options, `${name}.default_decision`);
  const rules = policy["rules"] === undefined ? [] : requireArray(policy["rules"], `${name}.rules`, MAX_POLICY_RULES, true);
  rules.forEach((rule, index) => validateRule(rule, `${name}.rules[${index}]`));
  return {
    ...policy,
    rules,
    allowed_channels: optionalStringArray(policy["allowed_channels"], `${name}.allowed_channels`),
    requires_approval_for: optionalStringArray(policy["requires_approval_for"], `${name}.requires_approval_for`, PolicyActionSchema.options),
  } as unknown as ExposurePolicy;
}

function optionalApprovalRecord(value: unknown, name: string): ApprovalRecord | null {
  const record = optionalObject(value, name);
  if (!record) return null;
  return {
    approved_by: optionalString(record["approved_by"], `${name}.approved_by`) ?? null,
    approved_at: optionalString(record["approved_at"], `${name}.approved_at`) ?? null,
    approval_scope: optionalString(record["approval_scope"], `${name}.approval_scope`) ?? null,
  };
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw badRequest(`${name} must be a boolean`);
  return value;
}

const PRICE_DISPLAYS = ["visible", "on_request", "hidden"] as const;
const ADDRESS_DISPLAYS = ["full", "approximate", "hidden"] as const;

/** Exibição do Listing: enums fechados, valor desconhecido vira 400 (nunca "visível" por omissão). */
function optionalListing(value: unknown, name: string): ListingDisplayInput | null {
  const listing = optionalObject(value, name);
  if (!listing) return null;
  const pick = <T extends string>(key: string, allowed: readonly T[]): T | undefined =>
    listing[key] === undefined || listing[key] === null ? undefined : requireEnum(listing[key], allowed, `${name}.${key}`);
  return {
    price_display: pick("price_display", PRICE_DISPLAYS),
    address_display: pick("address_display", ADDRESS_DISPLAYS),
    exposure_level: pick("exposure_level", ExposureLevelSchema.options),
  };
}

const GOVERNANCE_ID_FIELDS = [
  "tenant_id", "partner_relationship_id", "processing_purpose_id", "legal_basis_assessment_id", "field_allowlist_id",
] as const;

/** Referências LGPD do compartilhamento; com elas o feed passa pelo FeedDispatcher. */
function optionalGovernance(value: unknown, name: string): SharingGovernance | null {
  const governance = optionalObject(value, name);
  if (!governance) return null;
  const version = governance["field_allowlist_version"];
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw badRequest(`${name}.field_allowlist_version must be a positive integer`);
  }
  const ids = Object.fromEntries(
    GOVERNANCE_ID_FIELDS.map((key) => [key, requireNonEmptyString(governance[key], `${name}.${key}`)]),
  ) as Record<(typeof GOVERNANCE_ID_FIELDS)[number], string>;
  return {
    ...ids,
    field_allowlist_version: version,
    allowed_fields: requireArray(governance["allowed_fields"], `${name}.allowed_fields`, MAX_POLICY_RULES).map((field, index) =>
      requireNonEmptyString(field, `${name}.allowed_fields[${index}]`),
    ),
    correlation_id: optionalString(governance["correlation_id"], `${name}.correlation_id`) ?? undefined,
    delivery_confirmed: optionalBoolean(governance["delivery_confirmed"], `${name}.delivery_confirmed`),
  };
}

/** Entidade canônica persistida: `id` e `provenance.trust_tier` válidos (o arbitrador lê ambos). */
function optionalCanonicalEntity(value: unknown, name: string): Record<string, unknown> | null {
  const entity = optionalObject(value, name);
  if (!entity) return null;
  requireEntity(entity, name);
  const provenance = requireObject(entity["provenance"], `${name}.provenance`);
  requireTrustTier(provenance["trust_tier"], `${name}.provenance.trust_tier`);
  return entity;
}

/**
 * Contagens e áreas da unidade fazem parte do contrato numérico do padrão;
 * texto aqui é entrada inválida (400), não algo a ser escapado no feed.
 */
const NUMERIC_UNIT_FIELDS = [
  "usable_area_m2", "total_area_m2", "lot_area_m2", "bedrooms", "suites", "bathrooms", "parking_spaces", "floor",
] as const;

function requireNumericFields(entity: Record<string, unknown>, fields: readonly string[], name: string): void {
  for (const field of fields) {
    const value = entity[field];
    if (value !== undefined && value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
      throw badRequest(`${name}.${field} must be a finite number`);
    }
  }
}

function validateFeedItem(value: unknown, name: string): FeedItemInput {
  const item = requireObject(value, name);
  const unit = optionalObject(item["unit"], `${name}.unit`);
  if (unit) requireNumericFields(unit, NUMERIC_UNIT_FIELDS, `${name}.unit`);
  return {
    property: requireEntity(item["property"], `${name}.property`) as unknown as Property,
    unit: unit ? (requireEntity(unit, `${name}.unit`) as unknown as Unit) : null,
    media_assets: optionalObjectArray(item["media_assets"], `${name}.media_assets`) as MediaAsset[] | undefined,
    policy: requirePolicy(item["policy"], `${name}.policy`),
    approval_record: optionalApprovalRecord(item["approval_record"], `${name}.approval_record`),
    listing: optionalListing(item["listing"], `${name}.listing`),
  };
}

async function readObjectBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return requireObject(await parseJsonBody(req), "body");
}

/* ------------------------------------------------------------------ *
 * Rotas
 * ------------------------------------------------------------------ */

async function handleIngestRaw(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readObjectBody(req);
  const payload = body["payload"];
  const validPayload =
    (isPlainObject(payload) && Object.keys(payload).length > 0) ||
    (Array.isArray(payload) && payload.length > 0 && payload.every(isPlainObject));
  if (!validPayload) throw badRequest("payload must be a non-empty JSON object or array of objects");
  const receipt = RawReceiver.receive({
    source_system: requireEnum(body["source_system"], SourceSystemSchema.options, "source_system"),
    payload: payload as RawIngestionPayload["payload"],
    source_record_id: optionalString(body["source_record_id"], "source_record_id"),
    source_url: optionalString(body["source_url"], "source_url"),
    ingested_by: optionalString(body["ingested_by"], "ingested_by"),
    sync_batch_id: optionalString(body["sync_batch_id"], "sync_batch_id"),
  });
  sendJson(res, 201, { success: true, data: receipt });
}

function batchOptions(body: Record<string, unknown>): { batch_id: string } | undefined {
  const batchId = optionalString(body["batch_id"], "batch_id");
  return batchId ? { batch_id: batchId } : undefined;
}

async function handleIngestCsvRow(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readObjectBody(req);
  const row = requireNonEmptyObject(body["row"], "row");
  sendJson(res, 201, { success: true, data: GenericCSVMapper.mapRow(row, batchOptions(body)) });
}

async function handleIngestKenlo(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = requireNonEmptyObject(await parseJsonBody(req), "body");
  const code = body["codigo"];
  if (!((typeof code === "string" && code.trim() !== "") || (typeof code === "number" && Number.isFinite(code)))) {
    throw badRequest("codigo must identify the Kenlo record");
  }
  sendJson(res, 201, { success: true, data: KenloMapper.map(body as KenloRawPayload) });
}

async function handleIngestZapXml(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readObjectBody(req);
  const xmlItem = requireNonEmptyString(body["xml_item"], "xml_item", MAX_JSON_BODY_BYTES);
  sendJson(res, 201, { success: true, data: ZapXMLMapper.mapXmlItem(xmlItem, batchOptions(body)) });
}

async function handleDedupeMatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readObjectBody(req);
  const incoming = requireObject(body["incoming_unit"], "incoming_unit") as unknown as Unit;
  const inventory = (optionalObjectArray(body["existing_inventory"], "existing_inventory") ?? []).map((candidate, index) =>
    requireEntity(candidate, `existing_inventory[${index}]`),
  ) as unknown as UnitMatchCandidate[];
  sendJson(res, 200, { success: true, data: UnitMatcher.match(incoming, inventory) });
}

/**
 * O tier de confiança vem da fonte (`resolveSourceTrustTier`), nunca do
 * chamador: um tier declarado mais confiável que o da fonte é escalada (400);
 * um divergente menos confiável é ignorado.
 */
function incomingTrustTier(body: Record<string, unknown>, source: (typeof SourceSystemSchema.options)[number]): TrustTier {
  const derived = resolveSourceTrustTier(source);
  const claimed = body["incoming_trust_tier"];
  if (claimed !== undefined && claimed !== null && requireTrustTier(claimed, "incoming_trust_tier") < derived) {
    throw badRequest(`incoming_trust_tier cannot exceed the authority of source '${source}' (tier ${derived})`);
  }
  return derived;
}

async function handleArbitrate(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readObjectBody(req);
  const currentData = optionalObject(body["current_data"], "current_data");
  if (currentData && Object.keys(currentData).length === 0) throw badRequest("current_data must not be empty");
  const currentTier = body["current_trust_tier"];
  if (currentData && (currentTier === undefined || currentTier === null)) {
    throw badRequest("current_trust_tier is required with current_data");
  }
  const source = requireEnum(body["incoming_source"], SourceSystemSchema.options, "incoming_source");
  // A matriz de autoridade nunca vem do chamador: aceitá-la permitiria que o
  // próprio cliente decidisse quem pode sobrescrever campos protegidos.
  const result = SurvivorshipArbitrator.arbitrate({
    entity_type: requireEnum(body["entity_type"], ARBITRATION_ENTITY_TYPES, "entity_type"),
    entity_id: optionalString(body["entity_id"], "entity_id") ?? null,
    current_data: currentData,
    current_trust_tier: currentTier === undefined || currentTier === null ? null : requireTrustTier(currentTier, "current_trust_tier"),
    incoming_data: requireNonEmptyObject(body["incoming_data"], "incoming_data"),
    incoming_source: source,
    incoming_trust_tier: incomingTrustTier(body, source),
    ingestion_record_id: optionalString(body["ingestion_record_id"], "ingestion_record_id"),
  });
  sendJson(res, 200, { success: true, data: result });
}

async function handlePolicyProject(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readObjectBody(req);
  const unit = optionalObject(body["unit"], "unit");
  const projection = ExposurePolicyEvaluator.projectForChannel({
    property: requireEntity(body["property"], "property") as unknown as Property,
    unit: unit ? (requireEntity(unit, "unit") as unknown as Unit) : null,
    media_assets: optionalObjectArray(body["media_assets"], "media_assets") as MediaAsset[] | undefined,
    policy: requirePolicy(body["policy"], "policy"),
    context: {
      action: "publish",
      channel_type: requireEnum(body["channel_type"], ChannelTypeSchema.options, "channel_type"),
      caller_role: requireNonEmptyString(body["caller_role"], "caller_role"),
    },
    listing: optionalListing(body["listing"], "listing"),
  });
  sendJson(res, 200, { success: true, data: projection });
}

async function handleCrmInbound(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readObjectBody(req);
  type TwentyPayload = Parameters<typeof TwentyCRMSync.fromTwentyCRM>[0]["twentyPayload"];
  const result = TwentyCRMSync.fromTwentyCRM({
    twentyPayload: requireNonEmptyObject(body["payload"], "payload") as unknown as TwentyPayload,
    currentProperty: optionalCanonicalEntity(body["currentProperty"], "currentProperty") as unknown as Property | null,
    currentUnit: optionalCanonicalEntity(body["currentUnit"], "currentUnit") as unknown as Unit | null,
  });
  sendJson(res, 200, { success: true, data: result });
}

/**
 * Feed de portal. `require_published` é ligado por padrão (rascunhos não saem);
 * com `governance`, o lote passa pelo FeedDispatcher e a resposta é JSON com o
 * XML e o SharingEvent do ledger.
 */
async function handleFeedsPortal(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readObjectBody(req);
  const items = requireArray(body["items"], "items", MAX_FEED_ITEMS).map((item, index) => validateFeedItem(item, `items[${index}]`));
  const format = body["format"] === undefined ? "pibras" : requireEnum(body["format"], FEED_FORMATS, "format");
  const requirePublished = optionalBoolean(body["require_published"], "require_published") ?? true;
  const governance = optionalGovernance(body["governance"], "governance");
  if (!governance) {
    const options = { require_published: requirePublished };
    const xml = format === "zap"
      ? PortalXMLGenerator.generateZapXml(items, "portal", "portal_feed", options)
      : PortalXMLGenerator.generatePibrasXml(items, "portal", "portal_feed", options);
    sendXml(res, 200, xml);
    return;
  }
  const dispatched = FeedDispatcher.dispatch({
    ...governance,
    channel_type: "portal",
    caller_role: "portal_feed",
    items,
    require_published: requirePublished,
    format,
  });
  sendJson(res, 200, {
    success: true,
    data: {
      format,
      xml: dispatched.payload,
      record_count: dispatched.record_count,
      sharing_event: dispatched.sharing_event,
      skipped: dispatched.skipped,
    },
  });
}

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const ROUTES: ReadonlyMap<string, RouteHandler> = new Map<string, RouteHandler>([
  ["POST /api/v1/ingest/raw", handleIngestRaw],
  ["POST /api/v1/ingest/csv-row", handleIngestCsvRow],
  ["POST /api/v1/ingest/kenlo", handleIngestKenlo],
  ["POST /api/v1/ingest/zap-xml", handleIngestZapXml],
  ["POST /api/v1/dedupe/match", handleDedupeMatch],
  ["POST /api/v1/survivorship/arbitrate", handleArbitrate],
  ["POST /api/v1/policy/project", handlePolicyProject],
  ["POST /api/v1/crm/twenty/from", handleCrmInbound],
  ["POST /api/v1/feeds/portal", handleFeedsPortal],
]);

/* ------------------------------------------------------------------ *
 * Servidor
 * ------------------------------------------------------------------ */

function safePathname(rawUrl: string | undefined): string {
  try {
    // Base fixa: o Host do chamador não participa do roteamento e, malformado,
    // faria `new URL` lançar fora do tratamento de erro.
    return new URL(rawUrl ?? "/", "http://localhost").pathname;
  } catch {
    return "/";
  }
}

/**
 * Erros de entrada conhecidos viram 4xx. `XmlInputError` (mapper ZAP) carrega
 * só limites internos na mensagem: tamanho vira 413, estrutura vira 400.
 */
function toHttpError(error: unknown): HttpError | null {
  if (error instanceof HttpError) return error;
  if (error instanceof Error && error.name === "XmlInputError") {
    return /byte limit/i.test(error.message)
      ? new HttpError(413, "XML_TOO_LARGE", error.message.slice(0, 200))
      : new HttpError(400, "INVALID_XML", error.message.slice(0, 200));
  }
  return null;
}

function sendError(res: ServerResponse, error: unknown, method: string, pathname: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const known = toHttpError(error);
  if (known) {
    // 413: o restante do corpo não será lido; fechar evita reaproveitar a conexão.
    if (known.status === 413) res.setHeader("Connection", "close");
    sendJson(res, known.status, { success: false, error: known.message, code: known.code });
    return;
  }
  const errorId = randomUUID();
  const detail = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : "non-Error thrown";
  console.error(`[pibras-api] error_id=${errorId} ${method} ${pathname} failed (${detail})`);
  sendJson(res, 500, { success: false, error: "Internal server error", error_id: errorId });
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method?.toUpperCase() ?? "GET";
  const pathname = safePathname(req.url);

  // Wildcard CORS numa API autenticada permitiria que qualquer página
  // enviasse requisições; a origem permitida é explícita.
  res.setHeader("Access-Control-Allow-Origin", process.env["PIBRAS_ALLOWED_ORIGIN"] ?? "http://localhost:3000");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    // /health permanece público para liveness probes; todo o resto exige
    // credencial portadora, conforme openapi.yaml.
    if (pathname !== "/health") {
      const auth = authorize(req);
      if (!auth.ok) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="pibras"');
        sendJson(res, auth.status, { success: false, error: auth.error });
        return;
      }
    }

    if (pathname === "/health" && method === "GET") {
      sendJson(res, 200, { status: "ok", version: API_VERSION, timestamp: new Date().toISOString() });
      return;
    }

    const handler = ROUTES.get(`${method} ${pathname}`);
    if (!handler) {
      sendJson(res, 404, { success: false, error: "Route not found", path: pathname });
      return;
    }
    await handler(req, res);
  } catch (error) {
    sendError(res, error, method, pathname);
  }
}

export function createPibrasApiServer(): Server {
  return createServer({ requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: HEADERS_TIMEOUT_MS }, (req, res) => {
    void handleRequest(req, res);
  });
}

/**
 * Sobe o servidor de referência. `npm run serve` executa este módulo
 * diretamente; antes, nenhum listener era aberto e o processo encerrava
 * imediatamente.
 */
export function startPibrasApiServer(options: ServerOptions = {}): Server {
  const port = options.port ?? Number(process.env["PORT"] ?? 3000);
  const host = options.host ?? process.env["HOST"] ?? "127.0.0.1";
  const server = createPibrasApiServer();
  server.listen(port, host, () => {
    console.log(`PIBRAS reference API listening on http://${host}:${port}`);
    if (!process.env["PIBRAS_API_TOKEN"]) {
      console.warn("PIBRAS_API_TOKEN is not set: authenticated routes will reject every request.");
    }
  });
  return server;
}

if (import.meta.main) {
  startPibrasApiServer();
}
