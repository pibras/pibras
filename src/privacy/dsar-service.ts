/**
 * Runtime executável de LGPD: DSAR, propagação a parceiros, anonimização,
 * retenção, revisão de decisão automatizada e auditoria de leitura sensível
 * (`docs/privacy-operations.md` §4, §5.1, §7 e o gate de produção do §8).
 *
 * Serviço puro: não persiste nada, não faz I/O e recebe relógio e gerador de
 * id injetáveis. Toda saída de DSAR é validada contra os schemas de
 * `types/mbras.ts` antes de ser devolvida, e nenhum registro de evidência ou
 * auditoria copia o valor pessoal tratado.
 */
import { createHmac, randomUUID } from "node:crypto";
import {
  AuditEvent as AuditEventSchema,
  DataSubjectRequest as DataSubjectRequestSchema,
  DataSubjectRequestType as DataSubjectRequestTypeSchema,
  DSARPropagation as DSARPropagationSchema,
  RetentionAction as RetentionActionSchema,
} from "../../types/mbras.ts";
import type {
  AuditEvent,
  AutomatedDecisionRecord,
  DataSubjectRequest,
  DSARPropagation,
  ExposurePolicy,
  Owner,
  Party,
  RetentionAction,
  RetentionPolicy,
  SharingEvent,
  SourceSystem,
} from "../../types/mbras.ts";

type DataSubjectRequestType = DataSubjectRequest["request_type"];
type AutomatedReviewStatus = AutomatedDecisionRecord["review_status"];

/** LGPD art. 19, II: declaração completa em até 15 dias do requerimento. */
export const LGPD_DSAR_RESPONSE_DAYS = 15;
export const ANONYMIZED_SUBJECT_NAME = "Titular anonimizado";
const DAY_MS = 86_400_000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const MIN_PEPPER_LENGTH = 16;

/** Campos pessoais de Party/Owner zerados na anonimização (além de `name` e `address`). */
const SUBJECT_PII_FIELDS: readonly string[] = [
  "legal_name", "tax_id", "email", "phone", "whatsapp", "preferred_contact", "notes",
];
/** Identificadores de origem que permitem reidentificar o titular na fonte. */
const PROVENANCE_IDENTIFIERS = ["source_record_id", "source_url", "raw_payload_ref"] as const;
/** Só compartilhamentos que podem ter entregue dados geram propagação. */
const PROPAGATING_SHARING_STATUSES: ReadonlySet<SharingEvent["status"]> = new Set<SharingEvent["status"]>([
  "delivered",
  "authorized",
]);

const PROPAGATION_ACTION: Readonly<Record<DataSubjectRequestType, RetentionAction | null>> = {
  access: null,
  portability: null,
  correction: "review",
  objection: "review",
  deletion: "delete",
};

export class PrivacyValidationError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PrivacyValidationError";
    this.code = code;
  }
}

export interface PrivacyServiceOptions {
  now?: (() => Date) | undefined;
  newId?: (() => string) | undefined;
}

export type SubjectRecord = Party | Owner;

/** SharingEvent do ledger com a referência pseudônima do titular (DDL `sharing_event.subject_ref_hash`). */
export type SubjectSharingEvent = SharingEvent & { subject_ref_hash?: string | null | undefined };

/* ------------------------------------------------------------------ *
 * Utilitários
 * ------------------------------------------------------------------ */

function clockOf(options: PrivacyServiceOptions): { now: () => Date; newId: () => string } {
  return { now: options.now ?? (() => new Date()), newId: options.newId ?? randomUUID };
}

function fail(code: string, message: string): never {
  throw new PrivacyValidationError(code, message);
}

function parseInstant(value: unknown, name: string): Date {
  const parsed = typeof value === "string" ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(parsed.getTime())) fail("invalid_timestamp", `${name} must be an ISO-8601 timestamp`);
  return parsed;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function requireText(value: unknown, name: string): string {
  if (!nonEmpty(value)) fail("missing_field", `${name} is required`);
  return value;
}

/** Valida contra o schema de `types/mbras.ts` sem ecoar valores na mensagem de erro. */
function conform<T>(schema: { safeParse(value: unknown): { success: boolean; data?: unknown; error?: { issues: Array<{ path: PropertyKey[] }> } } }, value: T, name: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const paths = (result.error?.issues ?? []).map((issue) => issue.path.map(String).join(".") || "(root)");
    fail("schema_violation", `${name} violates its schema at: ${[...new Set(paths)].join(", ")}`);
  }
  return result.data as T;
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

export type SubjectKeyKind = "cpf" | "cnpj" | "email" | "other";

/** CPF/CNPJ formatado: só dígitos e pontuação usual (`.`, `-`, `/`, espaço). */
const TAX_ID_SHAPE = /^[\d.\-/\s]+$/;

/**
 * Normaliza a chave do titular antes do HMAC: CPF (11 dígitos) e CNPJ (14)
 * viram só dígitos, então `111.444.777-35` e `11144477735` geram o mesmo hash;
 * e-mail e demais chaves usam NFKC, `trim` e minúsculas.
 */
export function normalizeSubjectKey(subjectKey: string): { kind: SubjectKeyKind; value: string } {
  const text = requireText(subjectKey, "subjectKey").normalize("NFKC").trim();
  if (TAX_ID_SHAPE.test(text)) {
    const digits = text.replace(/\D/g, "");
    if (digits.length === 11) return { kind: "cpf", value: digits };
    if (digits.length === 14) return { kind: "cnpj", value: digits };
  }
  return { kind: text.includes("@") ? "email" : "other", value: text.toLowerCase() };
}

export interface SubjectRef {
  subject_ref_hash: string;
  /** Versão do pepper usada (rotação); `null` quando o chamador não a informou. */
  pepper_id: string | null;
  key_kind: SubjectKeyKind;
}

/** Referência pseudônima com a versão do pepper, para rotação controlada. */
export function computeSubjectRef(
  tenantId: string,
  subjectKey: string,
  pepper: string,
  options: { pepper_id?: string | null | undefined } = {},
): SubjectRef {
  requireText(tenantId, "tenantId");
  if (typeof pepper !== "string" || pepper.length < MIN_PEPPER_LENGTH) {
    fail("weak_pepper", `pepper must have at least ${MIN_PEPPER_LENGTH} characters`);
  }
  const pepperId = options.pepper_id ?? null;
  if (pepperId !== null && !nonEmpty(pepperId)) fail("invalid_pepper_id", "pepper_id must be a non-empty string");
  const key = normalizeSubjectKey(subjectKey);
  const hash = createHmac("sha256", pepper).update(`${tenantId}:${key.value}`).digest("hex");
  return { subject_ref_hash: hash, pepper_id: pepperId, key_kind: key.kind };
}

/**
 * Referência pseudônima do titular para o ledger. HMAC com segredo (pepper):
 * hash puro de CPF é reversível por enumeração e continua sendo dado pessoal.
 */
export function computeSubjectRefHash(tenantId: string, subjectKey: string, pepper: string): string {
  return computeSubjectRef(tenantId, subjectKey, pepper).subject_ref_hash;
}

/* ------------------------------------------------------------------ *
 * DSAR: criação e ciclo de vida
 * ------------------------------------------------------------------ */

export interface CreateDataSubjectRequestInput {
  tenant_id: string;
  request_type: DataSubjectRequestType;
  party_id?: string | null | undefined;
  requested_at?: string | undefined;
  due_at?: string | undefined;
  legal_basis?: string | null | undefined;
  processing_purpose?: string | null | undefined;
  affected_record_ids?: readonly string[] | undefined;
  notes?: string | null | undefined;
}

/** Registra a solicitação com prazo LGPD: `due_at` nunca passa de 15 dias do pedido. */
export function createDataSubjectRequest(
  input: CreateDataSubjectRequestInput,
  options: PrivacyServiceOptions = {},
): DataSubjectRequest {
  const clock = clockOf(options);
  const now = clock.now();
  if (!(DataSubjectRequestTypeSchema.options as readonly string[]).includes(input.request_type)) {
    fail("invalid_request_type", "request_type is not a DataSubjectRequestType");
  }
  const affected = unique(input.affected_record_ids ?? []);
  if (!nonEmpty(input.party_id) && affected.length === 0) {
    fail("subject_not_identified", "a DSAR must identify the subject (party_id) or the affected records");
  }

  const requestedAt = input.requested_at === undefined ? now : parseInstant(input.requested_at, "requested_at");
  if (requestedAt.getTime() > now.getTime() + CLOCK_SKEW_MS) {
    fail("requested_at_in_future", "requested_at cannot be in the future");
  }
  const deadline = new Date(requestedAt.getTime() + LGPD_DSAR_RESPONSE_DAYS * DAY_MS);
  const dueAt = input.due_at === undefined ? deadline : parseInstant(input.due_at, "due_at");
  if (dueAt.getTime() <= requestedAt.getTime()) fail("due_at_not_after_request", "due_at must be after requested_at");
  if (dueAt.getTime() > deadline.getTime()) {
    fail("due_at_exceeds_lgpd_deadline", `due_at exceeds the ${LGPD_DSAR_RESPONSE_DAYS}-day LGPD response deadline`);
  }

  return conform(DataSubjectRequestSchema, {
    id: clock.newId(),
    tenant_id: input.tenant_id,
    party_id: input.party_id ?? null,
    request_type: input.request_type,
    status: "received",
    requested_at: requestedAt.toISOString(),
    due_at: dueAt.toISOString(),
    fulfilled_at: null,
    legal_basis: input.legal_basis ?? null,
    processing_purpose: input.processing_purpose ?? null,
    audit_log_ref: null,
    resolution_action: null,
    affected_record_ids: affected,
    notes: input.notes ?? null,
  } satisfies DataSubjectRequest, "data_subject_request");
}

export interface IdentityVerification {
  /** Operador que verificou (id interno, nunca dado do titular). */
  verified_by?: string | undefined;
  /** Momento da verificação; ausente = relógio do serviço. */
  verified_at?: string | undefined;
}

/** Marcador sem PII gravado em `notes` (o schema estrito do DSAR não tem metadado livre). */
export const IDENTITY_VERIFICATION_NOTE_PREFIX = "identity_verified";

function verificationNote(request: DataSubjectRequest, verification: IdentityVerification, options: PrivacyServiceOptions): string {
  const verifiedBy = requireText(verification.verified_by, "verified_by");
  const now = clockOf(options).now();
  const verifiedAt = verification.verified_at === undefined ? now : parseInstant(verification.verified_at, "verified_at");
  if (verifiedAt.getTime() > now.getTime() + CLOCK_SKEW_MS) fail("verified_at_in_future", "verified_at cannot be in the future");
  if (verifiedAt.getTime() < parseInstant(request.requested_at, "requested_at").getTime()) {
    fail("verified_before_request", "verified_at cannot precede requested_at");
  }
  return `${IDENTITY_VERIFICATION_NOTE_PREFIX}: verified_by=${verifiedBy}; verified_at=${verifiedAt.toISOString()}`;
}

/**
 * Identidade verificada de forma proporcional: libera execução e propagação.
 * Com `verification`, registra quem verificou e quando (sem dado do titular).
 */
export function markIdentityVerified(
  request: DataSubjectRequest,
  verification?: IdentityVerification,
  options: PrivacyServiceOptions = {},
): DataSubjectRequest {
  if (request.status !== "received" && request.status !== "verifying_identity") {
    fail("invalid_transition", `cannot verify identity of a request in status '${request.status}'`);
  }
  const note = verification === undefined ? null : verificationNote(request, verification, options);
  const notes = note === null ? {} : { notes: [request.notes, note].filter(nonEmpty).join("\n") };
  return conform(DataSubjectRequestSchema, { ...request, status: "in_progress", ...notes }, "data_subject_request");
}

function requireActionable(request: DataSubjectRequest, allowed: ReadonlyArray<DataSubjectRequest["status"]>): void {
  if (request.status === "received" || request.status === "verifying_identity") {
    fail("identity_not_verified", "the subject identity must be verified before acting on the request");
  }
  if (!allowed.includes(request.status)) {
    fail("request_not_actionable", `request in status '${request.status}' cannot be acted upon`);
  }
}

/* ------------------------------------------------------------------ *
 * Propagação a parceiros (§5.1 item 5, §7)
 * ------------------------------------------------------------------ */

export interface PlanDsarPropagationInput {
  request: DataSubjectRequest;
  /** Referência pseudônima do titular, comparada a `sharing_event.subject_ref_hash`. */
  subject_ref_hash: string;
  sharing_events: readonly SubjectSharingEvent[];
  /** Parceiros que sabidamente detêm dados do titular sem evento por titular (ledger legado). */
  partner_relationship_ids?: readonly string[] | undefined;
}

export interface DsarPropagationPlan {
  action: RetentionAction | null;
  propagations: DSARPropagation[];
  matched_sharing_event_ids: string[];
}

function propagationActionFor(request: DataSubjectRequest): RetentionAction | null {
  const action = PROPAGATION_ACTION[request.request_type];
  if (action === "delete" && request.resolution_action === "anonymize") return "anonymize";
  return action;
}

/** Gera uma DSARPropagation pendente por parceiro que recebeu dados do titular. */
export function planDsarPropagation(input: PlanDsarPropagationInput, options: PrivacyServiceOptions = {}): DsarPropagationPlan {
  const clock = clockOf(options);
  const { request } = input;
  requireActionable(request, ["in_progress", "fulfilled"]);
  const subjectRef = requireText(input.subject_ref_hash, "subject_ref_hash");
  const action = propagationActionFor(request);
  if (action === null) return { action: null, propagations: [], matched_sharing_event_ids: [] };

  const explicitPartners = new Set(input.partner_relationship_ids ?? []);
  const matched = input.sharing_events.filter(
    (event) =>
      event.tenant_id === request.tenant_id &&
      PROPAGATING_SHARING_STATUSES.has(event.status) &&
      (event.subject_ref_hash === subjectRef ||
        (!nonEmpty(event.subject_ref_hash) && explicitPartners.has(event.partner_relationship_id))),
  );
  const partners = unique([...matched.map((event) => event.partner_relationship_id), ...explicitPartners]).sort();
  const updatedAt = clock.now().toISOString();

  const propagations = partners.map((partnerId) =>
    conform(DSARPropagationSchema, {
      id: clock.newId(),
      data_subject_request_id: request.id,
      partner_relationship_id: partnerId,
      status: "pending",
      action,
      sent_at: null,
      acknowledged_at: null,
      fulfilled_at: null,
      due_at: request.due_at,
      evidence_ref: null,
      failure_code: null,
      updated_at: updatedAt,
    } satisfies DSARPropagation, "dsar_propagation"),
  );
  return { action, propagations, matched_sharing_event_ids: unique(matched.map((event) => event.id)) };
}

/* ------------------------------------------------------------------ *
 * Anonimização e eliminação
 * ------------------------------------------------------------------ */

export interface AnonymizationEvidence {
  record_id: string;
  entity_type: "party" | "owner";
  /** Nomes dos campos limpos; nunca os valores. */
  cleared_fields: string[];
  anonymized_at: string;
  data_subject_request_id: string | null;
}

export interface AnonymizationResult<T extends SubjectRecord> {
  record: T;
  evidence: AnonymizationEvidence;
  audit_event: AuditEvent;
}

export interface AnonymizeContext {
  actor: string;
  data_subject_request_id?: string | null | undefined;
}

function subjectEntityType(record: SubjectRecord): "party" | "owner" {
  if ("party_type" in record) return "party";
  if ("owner_type" in record) return "owner";
  return fail("unknown_subject_record", "record is neither a Party nor an Owner");
}

function clearPersonalFields(source: Record<string, unknown>): { fields: Record<string, unknown>; cleared: string[] } {
  const cleared: string[] = [];
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === "address") {
      if (value !== undefined && value !== null) cleared.push(key);
    } else if (key === "name") {
      if (value !== ANONYMIZED_SUBJECT_NAME) cleared.push(key);
      fields[key] = ANONYMIZED_SUBJECT_NAME;
    } else if (SUBJECT_PII_FIELDS.includes(key)) {
      if (value !== undefined && value !== null) cleared.push(key);
      fields[key] = null;
    } else if (key === "marketing_consent") {
      fields[key] = false;
    } else {
      fields[key] = value;
    }
  }
  return { fields, cleared };
}

/**
 * Anonimiza PII de Party/Owner preservando id, vínculos e trilha técnica.
 * A evidência lista apenas nomes de campos; nenhum valor pessoal é retido.
 */
export function anonymizePartyRecord<T extends SubjectRecord>(
  record: T,
  context: AnonymizeContext,
  options: PrivacyServiceOptions = {},
): AnonymizationResult<T> {
  const clock = clockOf(options);
  const actor = requireText(context.actor, "actor");
  const entityType = subjectEntityType(record);
  const anonymizedAt = clock.now().toISOString();
  const requestId = context.data_subject_request_id ?? null;

  const { fields, cleared: clearedFields } = clearPersonalFields(record as unknown as Record<string, unknown>);
  const clearedProvenance = PROVENANCE_IDENTIFIERS.filter(
    (key) => record.provenance[key] !== undefined && record.provenance[key] !== null,
  ).map((key) => `provenance.${key}`);
  const cleared = [...clearedFields, ...clearedProvenance];
  const provenance = { ...record.provenance, source_record_id: null, source_url: null, raw_payload_ref: null };
  const dsarIds = entityType === "party" && requestId
    ? { data_subject_request_ids: unique([...(record as Party).data_subject_request_ids, requestId]) }
    : {};
  const anonymized = {
    ...fields,
    ...dsarIds,
    provenance,
    audit: { ...record.audit, updated_at: anonymizedAt, updated_by: actor, version: record.audit.version + 1 },
  } as unknown as T;

  const evidence: AnonymizationEvidence = {
    record_id: record.id,
    entity_type: entityType,
    cleared_fields: cleared,
    anonymized_at: anonymizedAt,
    data_subject_request_id: requestId,
  };
  const auditEvent = conform(AuditEventSchema, {
    entity_type: entityType,
    entity_id: record.id,
    field: null,
    old_value: null,
    new_value: { anonymized_fields: cleared, data_subject_request_id: requestId },
    change_type: "update",
    actor,
    occurred_at: anonymizedAt,
  } satisfies AuditEvent, "audit_event");
  return { record: anonymized, evidence, audit_event: auditEvent };
}

export interface FulfillDeletionInput {
  request: DataSubjectRequest;
  records: readonly SubjectRecord[];
  actor: string;
  /** `anonymize` (padrão) preserva o registro sem PII; `delete` o marca para remoção física. */
  resolution_action?: "anonymize" | "delete" | undefined;
  /**
   * Propagações do pedido (ver `planDsarPropagation`). Qualquer uma fora de
   * `fulfilled`/`not_applicable` impede o `fulfilled`: o pedido segue
   * `in_progress` com `outcome: "partially_fulfilled"`.
   */
  propagations?: readonly DSARPropagation[] | undefined;
}

export type DeletionOutcome = "fulfilled" | "partially_fulfilled";

export interface DeletionFulfillment {
  request: DataSubjectRequest;
  /** `partially_fulfilled` = execução local feita, propagação a parceiros pendente. */
  outcome: DeletionOutcome;
  /** Propagações que ainda impedem a conclusão (pending, sent, acknowledged, failed). */
  outstanding_propagation_ids: string[];
  anonymized_records: SubjectRecord[];
  deleted_record_ids: string[];
  audit_events: AuditEvent[];
  evidence: AnonymizationEvidence[];
  fulfilled_late: boolean;
}

/** Só estes status encerram a propagação; `acknowledged` ainda não prova a eliminação. */
const CLOSED_PROPAGATION_STATUSES: ReadonlySet<DSARPropagation["status"]> = new Set<DSARPropagation["status"]>([
  "fulfilled",
  "not_applicable",
]);

function outstandingPropagations(request: DataSubjectRequest, propagations: readonly DSARPropagation[]): string[] {
  for (const propagation of propagations) {
    if (propagation?.data_subject_request_id !== request.id) {
      fail("propagation_not_linked_to_request", "every propagation must belong to the request being fulfilled");
    }
  }
  return propagations.filter((p) => !CLOSED_PROPAGATION_STATUSES.has(p.status)).map((p) => p.id);
}

function assertRecordsLinked(request: DataSubjectRequest, records: readonly SubjectRecord[]): void {
  const linked = new Set([...(request.party_id ? [request.party_id] : []), ...request.affected_record_ids]);
  for (const record of records) {
    if (!linked.has(record.id)) {
      fail("record_not_linked_to_request", "every record must be the request subject or listed in affected_record_ids");
    }
  }
}

/**
 * Executa um pedido de eliminação com prova sem PII. Só devolve o DSAR
 * `fulfilled` quando todas as propagações informadas estão encerradas.
 */
export function fulfillDeletionRequest(input: FulfillDeletionInput, options: PrivacyServiceOptions = {}): DeletionFulfillment {
  const { request } = input;
  if (request.request_type !== "deletion") fail("not_a_deletion_request", "only deletion requests can be fulfilled here");
  requireActionable(request, ["in_progress"]);
  const actor = requireText(input.actor, "actor");
  const action = input.resolution_action ?? "anonymize";
  if (action !== "anonymize" && action !== "delete") fail("invalid_resolution_action", "resolution_action must be anonymize or delete");
  assertRecordsLinked(request, input.records);
  const outstanding = outstandingPropagations(request, input.propagations ?? []);

  const fulfilledAt = (options.now ?? (() => new Date()))();
  const stamped: PrivacyServiceOptions = { ...options, now: () => fulfilledAt };
  const anonymized = action === "anonymize"
    ? input.records.map((record) => anonymizePartyRecord(record, { actor, data_subject_request_id: request.id }, stamped))
    : [];
  const deletionEvents = action === "delete"
    ? input.records.map((record) =>
        conform(AuditEventSchema, {
          entity_type: subjectEntityType(record),
          entity_id: record.id,
          field: null,
          old_value: null,
          new_value: { data_subject_request_id: request.id },
          change_type: "delete",
          actor,
          occurred_at: fulfilledAt.toISOString(),
        } satisfies AuditEvent, "audit_event"),
      )
    : [];

  const complete = outstanding.length === 0;
  const fulfilled = conform(DataSubjectRequestSchema, {
    ...request,
    status: complete ? "fulfilled" : "in_progress",
    fulfilled_at: complete ? fulfilledAt.toISOString() : null,
    resolution_action: action,
    affected_record_ids: unique([...request.affected_record_ids, ...input.records.map((record) => record.id)]),
    audit_log_ref: request.audit_log_ref ?? `auditlog:dsar:${request.id}`,
  } satisfies DataSubjectRequest, "data_subject_request");

  return {
    request: fulfilled,
    outcome: complete ? "fulfilled" : "partially_fulfilled",
    outstanding_propagation_ids: outstanding,
    anonymized_records: anonymized.map((result) => result.record),
    deleted_record_ids: action === "delete" ? input.records.map((record) => record.id) : [],
    audit_events: [...anonymized.map((result) => result.audit_event), ...deletionEvents],
    evidence: anonymized.map((result) => result.evidence),
    fulfilled_late: fulfilledAt.getTime() > parseInstant(request.due_at, "due_at").getTime(),
  };
}

/* ------------------------------------------------------------------ *
 * Acesso e portabilidade (LGPD art. 18, II e V)
 * ------------------------------------------------------------------ */

/**
 * Campos do próprio titular exportados. Ficam de fora `notes` (anotação interna
 * que pode citar terceiros), `provenance` e `audit` (ids de operadores).
 */
const SUBJECT_EXPORT_FIELDS: readonly string[] = [
  "id", "party_type", "owner_type", "name", "legal_name", "tax_id", "email", "phone", "whatsapp", "address",
  "preferred_contact", "marketing_consent", "legal_basis", "processing_purpose",
];

export interface SubjectExportInput {
  request: DataSubjectRequest;
  /** Registros do titular: devem ser o `party_id` do pedido ou constar em `affected_record_ids`. */
  records: readonly SubjectRecord[];
  actor: string;
  /** Ledger para informar com quem os dados foram compartilhados (só no acesso). */
  sharing_events?: readonly SubjectSharingEvent[] | undefined;
  subject_ref_hash?: string | undefined;
}

export interface SubjectSharingDisclosure {
  partner_relationship_id: string;
  shared_fields: string[];
  occurred_at: string;
  status: SharingEvent["status"];
}

export interface SubjectDataExport {
  request: DataSubjectRequest;
  format: "pibras.dsar.access.v1" | "pibras.dsar.portability.v1";
  generated_at: string;
  /** Somente dados do titular, sem PII de terceiros. */
  records: Array<Record<string, unknown>>;
  /** Compartilhamentos do titular (acesso); vazio na portabilidade. */
  sharing: SubjectSharingDisclosure[];
  /** Leitura integral de cada registro exportado (sem valores). */
  audit_events: SensitiveReadAuditEvent[];
}

function subjectView(record: SubjectRecord): Record<string, unknown> {
  const source = record as unknown as Record<string, unknown>;
  return structuredClone(
    Object.fromEntries(SUBJECT_EXPORT_FIELDS.filter((key) => source[key] !== undefined).map((key) => [key, source[key]])),
  );
}

function sharingDisclosure(request: DataSubjectRequest, input: SubjectExportInput): SubjectSharingDisclosure[] {
  const subjectRef = input.subject_ref_hash;
  if (!nonEmpty(subjectRef)) return [];
  return (input.sharing_events ?? [])
    .filter((event) => event.tenant_id === request.tenant_id && event.subject_ref_hash === subjectRef && PROPAGATING_SHARING_STATUSES.has(event.status))
    .map((event) => ({
      partner_relationship_id: event.partner_relationship_id,
      shared_fields: [...event.shared_fields],
      occurred_at: event.occurred_at,
      status: event.status,
    }));
}

function executeSubjectExport(
  input: SubjectExportInput,
  type: "access" | "portability",
  options: PrivacyServiceOptions,
): SubjectDataExport {
  const { request } = input;
  if (request.request_type !== type) fail(`not_${type}_request`, `only ${type} requests can be exported here`);
  requireActionable(request, ["in_progress"]);
  const actor = requireText(input.actor, "actor");
  if (!Array.isArray(input.records) || input.records.length === 0) fail("no_subject_records", "an export needs at least one subject record");
  assertRecordsLinked(request, input.records);

  const generatedAt = clockOf(options).now();
  const stamped: PrivacyServiceOptions = { ...options, now: () => generatedAt };
  const auditEvents = input.records.flatMap((record) => {
    const event = createSensitiveReadAuditEvent(
      { policy: { audit_sensitive_reads: true }, entity_type: subjectEntityType(record), entity_id: record.id, field: "*", actor },
      stamped,
    );
    return event ? [event] : [];
  });
  const fulfilled = conform(DataSubjectRequestSchema, {
    ...request,
    status: "fulfilled",
    fulfilled_at: generatedAt.toISOString(),
    affected_record_ids: unique([...request.affected_record_ids, ...input.records.map((record) => record.id)]),
    audit_log_ref: request.audit_log_ref ?? `auditlog:dsar:${request.id}`,
  } satisfies DataSubjectRequest, "data_subject_request");

  return {
    request: fulfilled,
    format: type === "access" ? "pibras.dsar.access.v1" : "pibras.dsar.portability.v1",
    generated_at: generatedAt.toISOString(),
    records: input.records.map(subjectView),
    sharing: type === "access" ? sharingDisclosure(request, input) : [],
    audit_events: auditEvents,
  };
}

/** Confirmação e acesso (art. 18, I-II): dados do titular e com quem foram compartilhados. */
export function executeAccessExport(input: SubjectExportInput, options: PrivacyServiceOptions = {}): SubjectDataExport {
  return executeSubjectExport(input, "access", options);
}

/** Portabilidade (art. 18, V): só os dados fornecidos pelo titular, em formato estruturado. */
export function executePortabilityExport(input: SubjectExportInput, options: PrivacyServiceOptions = {}): SubjectDataExport {
  return executeSubjectExport(input, "portability", options);
}

/* ------------------------------------------------------------------ *
 * Retenção (§7)
 * ------------------------------------------------------------------ */

export interface RetentionCandidate {
  id: string;
  entity_type: string;
  /** Início da contagem (ex.: fim da relação ou coleta). */
  retention_started_at: string;
  tenant_id?: string | null | undefined;
  retention_policy_id?: string | null | undefined;
  legal_hold?: boolean | undefined;
}

export type RetentionOutcome = "eligible" | "retained" | "legal_hold" | "not_applicable" | "review_required";

export interface RetentionDecision {
  record_id: string;
  entity_type: string;
  outcome: RetentionOutcome;
  /** Ação a executar quando `eligible`; nula nos demais casos. */
  action: RetentionAction | null;
  /** Campos alvo; vazio = registro inteiro. */
  fields: string[];
  expires_at: string | null;
  reason_code: string;
}

export interface RetentionEvaluation {
  policy_id: string;
  evaluated_at: string;
  decisions: RetentionDecision[];
  eligible: RetentionDecision[];
}

function validateRetentionPolicy(policy: RetentionPolicy): void {
  if (!nonEmpty(policy.legal_basis) || !nonEmpty(policy.processing_purpose)) {
    fail("retention_policy_without_basis", "retention must be tied to a legal basis and a processing purpose");
  }
  if (!Number.isInteger(policy.retention_period_days) || policy.retention_period_days < 0) {
    fail("invalid_retention_period", "retention_period_days must be a non-negative integer");
  }
  if (!(RetentionActionSchema.options as readonly string[]).includes(policy.action_on_expiry)) {
    fail("invalid_retention_action", "action_on_expiry is not a RetentionAction");
  }
}

/** Escopo do `applies_to`: `null` = não se aplica; `[]` = registro inteiro; senão campos. */
function retentionScope(policy: RetentionPolicy, entityType: string): string[] | null {
  const scope = policy.applies_to ?? [];
  if (scope.includes(entityType)) return [];
  const fields = scope.filter((entry) => entry.startsWith(`${entityType}.`)).map((entry) => entry.slice(entityType.length + 1));
  return fields.length > 0 ? fields : null;
}

function decideRetention(policy: RetentionPolicy, record: RetentionCandidate, now: Date): RetentionDecision {
  const base = { record_id: record.id, entity_type: record.entity_type, action: null, fields: [], expires_at: null };
  const governed =
    (!nonEmpty(record.tenant_id) || record.tenant_id === policy.tenant_id) &&
    (!nonEmpty(record.retention_policy_id) || record.retention_policy_id === policy.id);
  const fields = governed ? retentionScope(policy, record.entity_type) : null;
  if (fields === null) return { ...base, outcome: "not_applicable", reason_code: "outside_policy_scope" };

  const started = new Date(record.retention_started_at);
  // Sem data válida não se pode provar que o prazo não venceu: revisão humana.
  if (Number.isNaN(started.getTime())) return { ...base, fields, outcome: "review_required", reason_code: "invalid_retention_start" };
  const expiresAt = new Date(started.getTime() + policy.retention_period_days * DAY_MS);
  const scoped = { ...base, fields, expires_at: expiresAt.toISOString() };
  if (now.getTime() < expiresAt.getTime()) return { ...scoped, outcome: "retained", reason_code: "retention_period_running" };
  if (record.legal_hold === true) return { ...scoped, outcome: "legal_hold", reason_code: "legal_hold" };
  return { ...scoped, outcome: "eligible", action: policy.action_on_expiry, reason_code: "retention_period_expired" };
}

/** Classifica registros contra a RetentionPolicy; `legal_hold` bloqueia a purga. */
export function evaluateRetention(
  policy: RetentionPolicy,
  records: readonly RetentionCandidate[],
  options: PrivacyServiceOptions = {},
): RetentionEvaluation {
  validateRetentionPolicy(policy);
  const now = clockOf(options).now();
  const decisions = records.map((record) => decideRetention(policy, record, now));
  return {
    policy_id: policy.id,
    evaluated_at: now.toISOString(),
    decisions,
    eligible: decisions.filter((decision) => decision.outcome === "eligible"),
  };
}

/* ------------------------------------------------------------------ *
 * Decisão automatizada (§4, LGPD art. 20)
 * ------------------------------------------------------------------ */

export interface AutomatedDecisionReviewInput {
  record: AutomatedDecisionRecord;
  /** A decisão afeta interesses do titular (DDL `materially_affects_subject`). */
  material_effect: boolean;
  /** Disponibilidade de revisão declarada pelo operador (DDL `review_available`). */
  review_available?: boolean | undefined;
}

export interface AutomatedDecisionReviewResult {
  decision_id: string;
  material_effect: boolean;
  sole_automated: boolean;
  review_required: boolean;
  /** Sempre `true` quando há efeito material, independentemente do declarado. */
  review_available: boolean;
  review_status: AutomatedReviewStatus;
  compliant: boolean;
  violations: string[];
}

/** Garante canal de revisão para decisão com efeito material e checa a trilha da revisão. */
export function evaluateAutomatedDecisionReview(input: AutomatedDecisionReviewInput): AutomatedDecisionReviewResult {
  const { record } = input;
  const required = input.material_effect === true;
  const violations: string[] = [];
  if (required && input.review_available === false) violations.push("review_unavailable_for_material_decision");
  if (required && !nonEmpty(record.explanation_ref)) violations.push("explanation_ref_missing");
  if (record.review_status !== "not_requested" && !nonEmpty(record.review_request_ref)) violations.push("review_request_ref_missing");
  if (record.review_status === "completed" && !nonEmpty(record.reviewed_at)) violations.push("reviewed_at_missing");
  return {
    decision_id: record.id,
    material_effect: required,
    sole_automated: record.sole_automated,
    review_required: required,
    review_available: required ? true : input.review_available ?? true,
    review_status: record.review_status,
    compliant: violations.length === 0,
    violations,
  };
}

/* ------------------------------------------------------------------ *
 * Auditoria de leitura sensível
 * ------------------------------------------------------------------ */

/**
 * Evento de leitura no formato de `AuditEvent`. `AuditChangeType` (e o enum
 * `audit_change_type` do DDL) ainda não tem `read`; registrar a leitura como
 * `update` falsearia a trilha, então o tipo marca a diferença explicitamente.
 */
export type SensitiveReadAuditEvent = Omit<AuditEvent, "change_type"> & { change_type: "read" };

export interface SensitiveReadInput {
  policy: Pick<ExposurePolicy, "audit_sensitive_reads">;
  entity_type: string;
  entity_id: string;
  field: string;
  actor: string;
  source_system?: SourceSystem | undefined;
}

/**
 * Gera o evento quando a política audita leituras sensíveis. Só desliga com
 * `audit_sensitive_reads === false` (o DDL usa `DEFAULT true`). O valor lido
 * nunca é copiado para o evento.
 */
export function createSensitiveReadAuditEvent(
  input: SensitiveReadInput,
  options: PrivacyServiceOptions = {},
): SensitiveReadAuditEvent | null {
  if (input.policy.audit_sensitive_reads === false) return null;
  return {
    entity_type: requireText(input.entity_type, "entity_type"),
    entity_id: requireText(input.entity_id, "entity_id"),
    field: requireText(input.field, "field"),
    old_value: null,
    new_value: null,
    change_type: "read",
    ...(input.source_system ? { source_system: input.source_system } : {}),
    actor: requireText(input.actor, "actor"),
    occurred_at: clockOf(options).now().toISOString(),
  };
}
