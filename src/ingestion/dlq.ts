import { randomUUID } from "node:crypto";
import type { SourceSystem, RecordState } from "../../types/mbras.ts";
import { computePayloadDigest } from "./raw-receiver.ts";

export type DLQErrorCode =
  | "SCHEMA_VALIDATION_ERROR"
  | "MAPPING_ERROR"
  | "CORRUPT_PAYLOAD"
  | "NETWORK_OR_TIMEOUT"
  | "RATE_LIMITED"
  | "UNAUTHORIZED"
  | "DUPLICATE_DROP"
  | "UNKNOWN";

export type QuarantineStatus = "quarantined" | "retrying" | "resolved" | "dropped";

/**
 * Códigos que não se resolvem repetindo o mesmo payload: exigem correção de
 * dados, de mapeamento ou de credencial. Por padrão não têm retry automático.
 */
export const PERMANENT_DLQ_ERROR_CODES: ReadonlySet<DLQErrorCode> = new Set<DLQErrorCode>([
  "SCHEMA_VALIDATION_ERROR",
  "MAPPING_ERROR",
  "CORRUPT_PAYLOAD",
  "UNAUTHORIZED",
  "DUPLICATE_DROP",
]);

export function isPermanentDLQError(code: DLQErrorCode): boolean {
  return PERMANENT_DLQ_ERROR_CODES.has(code);
}

/** Transição inválida da máquina de estados da DLQ (ex.: reabrir registro terminal). */
export class DLQTransitionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "DLQTransitionError";
  }
}

export type DeadLetterPayload = Record<string, unknown> | Array<Record<string, unknown>> | string;

export interface DeadLetterRecord {
  id: string;
  source_system: SourceSystem;
  source_record_id: string | null;
  sync_batch_id: string | null;
  /**
   * Payload com campos pessoais redigidos (R4-12). O original é recuperável
   * pelo digest no RawStore. Vira null nas transições terminais
   * (resolved/dropped): a quarentena não retém dado após encerrar.
   */
  raw_payload: DeadLetterPayload | null;
  /** SHA-256 do payload original (antes da redação). */
  raw_payload_sha256: string;
  error_code: DLQErrorCode;
  error_message: string;
  /** Stack (com PII redigida) para uso interno; omitido por toSafeJSON. */
  error_stack: string | null;
  retry_count: number;
  max_retries: number;
  next_retry_at: string | null;
  status: QuarantineStatus;
  record_state: RecordState;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  resolution_notes: string | null;
}

export interface DLQEnqueueInput {
  source_system: SourceSystem;
  source_record_id?: string | null | undefined;
  sync_batch_id?: string | null | undefined;
  raw_payload: DeadLetterPayload;
  error_code: DLQErrorCode;
  error: Error | string;
  /**
   * Tentativas automáticas. Omitido: 5 para erros transitórios e 0 para
   * códigos permanentes. Um valor explícito prevalece (ex.: reprocessar um
   * lote após corrigir o mapper).
   */
  max_retries?: number | undefined;
}

export interface BackoffOptions {
  /** Teto do atraso em segundos (padrão: 24h). */
  maxSeconds?: number | undefined;
  /** Fração de jitter aleatório subtraída do atraso (0–1). Padrão 0 (determinístico). */
  jitterRatio?: number | undefined;
  /** Relógio injetável para testes. */
  now?: Date | undefined;
}

/** Registro serializável para logs, CLI e APIs: sem `error_stack`. */
export type SafeDeadLetterRecord = Omit<DeadLetterRecord, "error_stack">;

const MAX_ERROR_MESSAGE_LENGTH = 2000;
const MAX_REDACTION_DEPTH = 32;

export const REDACTED_VALUE = "[REDACTED]";

/** Segmentos de nome de campo que indicam dado pessoal ou credencial. */
const PII_KEY_SEGMENTS: ReadonlySet<string> = new Set([
  "cpf", "cnpj", "rg", "email", "phone", "telefone", "celular", "whatsapp", "owner", "owners",
  "proprietario", "proprietarios", "password", "senha", "token", "secret",
]);

/** Prefixos de grupos de contato ("contact_email", "contato", "contactInfo"). */
const PII_KEY_PREFIXES: readonly string[] = ["contact", "contato"];

/** CPF, CNPJ, e-mail e telefone em texto livre (mensagens de erro, linhas CSV, XML). */
const PII_TEXT_PATTERNS: readonly RegExp[] = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /\b\d{2}\.?\d{3}\.?\d{3}\/\d{4}-?\d{2}\b/g,
  /\b\d{3}\.?\d{3}\.?\d{3}-\d{2}\b/g,
  /\b(?:\d{11}|\d{14})\b/g,
  /(?:\+?55[\s-]?)?(?:\(\d{2}\)\s?|\b\d{2}[\s-])?\b9?\d{4}[-\s]\d{4}\b/g,
];

/** "contactEmail" / "tax-id" -> segmentos minúsculos ["contact", "email"] / ["tax", "id"]. */
function keySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Indica se o nome do campo denota dado pessoal ou credencial. */
export function isPiiFieldName(key: string): boolean {
  const segments = keySegments(key);
  if (segments.length === 0) return false;
  if (segments.join("_") === "tax_id" || segments.join("") === "taxid") return true;
  if (PII_KEY_PREFIXES.some((prefix) => segments[0]?.startsWith(prefix))) return true;
  return segments.some((segment) => PII_KEY_SEGMENTS.has(segment));
}

/** Redige CPF, CNPJ, e-mail e telefone em texto livre. */
export function redactPiiText(text: string): string {
  return PII_TEXT_PATTERNS.reduce((current, pattern) => current.replace(pattern, REDACTED_VALUE), text);
}

/**
 * Cópia do payload com dados pessoais redigidos: o valor inteiro de campos
 * pessoais (cpf, cnpj, tax_id, email, phone, whatsapp, owner(s), contact_*,
 * password, token...) vira "[REDACTED]", e padrões de CPF/CNPJ/e-mail/telefone
 * são removidos de qualquer texto. Nunca altera o objeto de entrada.
 */
export function redactPii<T>(value: T): T {
  return redactValue(value, 0) as T;
}

function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return redactPiiText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_REDACTION_DEPTH) return REDACTED_VALUE;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    output[key] = isPiiFieldName(key) ? REDACTED_VALUE : redactValue(item, depth + 1);
  }
  return output;
}

function describeError(error: unknown): string {
  let message: string;
  if (typeof error === "string") message = error;
  else if (error instanceof Error) message = error.message;
  else message = String(error);
  const trimmed = redactPiiText(message.trim());
  return trimmed.length > 0 ? trimmed.slice(0, MAX_ERROR_MESSAGE_LENGTH) : "(empty error message)";
}

function errorStack(error: unknown): string | null {
  return error instanceof Error && typeof error.stack === "string" ? redactPiiText(error.stack) : null;
}

export class DeadLetterQueue {
  private static readonly DEFAULT_MAX_RETRIES = 5;
  private static readonly BASE_BACKOFF_SECONDS = 30;
  /** Teto do backoff: 24 horas. */
  public static readonly MAX_BACKOFF_SECONDS = 24 * 60 * 60;

  /**
   * Calcula o próximo instante de retry usando backoff exponencial
   * base * 2^(retry_count), limitado a MAX_BACKOFF_SECONDS. O teto impede
   * Date inválido (e RangeError em toISOString) para contagens altas.
   */
  public static calculateNextRetry(
    retryCount: number,
    baseSeconds = DeadLetterQueue.BASE_BACKOFF_SECONDS,
    options: BackoffOptions = {},
  ): string {
    const count = Number.isFinite(retryCount) && retryCount > 0 ? Math.floor(retryCount) : 0;
    const base = Number.isFinite(baseSeconds) && baseSeconds > 0 ? baseSeconds : DeadLetterQueue.BASE_BACKOFF_SECONDS;
    const maxSeconds =
      options.maxSeconds !== undefined && Number.isFinite(options.maxSeconds) && options.maxSeconds > 0
        ? options.maxSeconds
        : DeadLetterQueue.MAX_BACKOFF_SECONDS;
    let delaySeconds = Math.min(base * 2 ** Math.min(count, 32), maxSeconds);

    const jitter = options.jitterRatio ?? 0;
    if (Number.isFinite(jitter) && jitter > 0) {
      delaySeconds -= delaySeconds * Math.min(jitter, 1) * Math.random();
    }

    const nowMs = options.now?.getTime() ?? Date.now();
    return new Date(nowMs + delaySeconds * 1000).toISOString();
  }

  /**
   * Cria um registro imutável de Dead Letter / Quarentena para um payload que falhou no processamento.
   */
  public static enqueue(input: DLQEnqueueInput): DeadLetterRecord {
    const now = new Date().toISOString();
    const id = randomUUID();
    const requested = input.max_retries;
    const maxRetries =
      requested !== undefined && Number.isSafeInteger(requested) && requested >= 0
        ? requested
        : isPermanentDLQError(input.error_code) ? 0 : DeadLetterQueue.DEFAULT_MAX_RETRIES;

    const nextRetryAt = maxRetries > 0 ? DeadLetterQueue.calculateNextRetry(0) : null;

    return {
      id,
      source_system: input.source_system,
      source_record_id: input.source_record_id ?? null,
      sync_batch_id: input.sync_batch_id ?? null,
      raw_payload: redactPii(input.raw_payload),
      raw_payload_sha256: computePayloadDigest(input.raw_payload),
      error_code: input.error_code,
      error_message: describeError(input.error),
      error_stack: errorStack(input.error),
      retry_count: 0,
      max_retries: maxRetries,
      next_retry_at: nextRetryAt,
      status: "quarantined",
      record_state: "rejected",
      created_at: now,
      updated_at: now,
      resolved_at: null,
      resolution_notes: null,
    };
  }

  /**
   * Processa uma tentativa de retry: incrementa contador ou marca como dropped se exceder max_retries.
   *
   * - `newError` null/undefined significa sucesso; qualquer outro valor —
   *   inclusive string vazia — é falha.
   * - Registros terminais (resolved/dropped) não reabrem: lança DLQTransitionError.
   * - Falha com `error_code` permanente encerra o registro como dropped.
   */
  public static recordRetryAttempt(
    record: DeadLetterRecord,
    newError?: Error | string | null,
    options?: { error_code?: DLQErrorCode | undefined },
  ): DeadLetterRecord {
    if (record.status === "resolved" || record.status === "dropped") {
      throw new DLQTransitionError(`DLQ record ${record.id} is terminal (${record.status}) and cannot be retried`);
    }

    const now = new Date().toISOString();
    const nextCount = record.retry_count + 1;

    if (newError !== undefined && newError !== null) {
      const errorCode = options?.error_code ?? record.error_code;
      const permanent = options?.error_code !== undefined && isPermanentDLQError(options.error_code);
      const isExhausted = permanent || nextCount >= record.max_retries;

      return {
        ...record,
        // Encerrado como dropped, o payload deixa a quarentena.
        raw_payload: isExhausted ? null : record.raw_payload,
        retry_count: nextCount,
        error_code: errorCode,
        error_message: describeError(newError),
        error_stack: errorStack(newError),
        next_retry_at: isExhausted ? null : DeadLetterQueue.calculateNextRetry(nextCount),
        status: isExhausted ? "dropped" : "retrying",
        updated_at: now,
      };
    }

    // Sucesso no retry: o payload deixa a quarentena (o digest permanece).
    return {
      ...record,
      raw_payload: null,
      retry_count: nextCount,
      status: "resolved",
      record_state: "active",
      resolved_at: now,
      next_retry_at: null,
      resolution_notes: "Successfully processed on retry attempt",
      updated_at: now,
    };
  }

  /**
   * Visão segura para logs, CLI e respostas de API: sem `error_stack` e com
   * payload e mensagem redigidos (reaplica a redação para registros antigos).
   */
  public static toSafeJSON(record: DeadLetterRecord): SafeDeadLetterRecord {
    const { error_stack: _omitted, ...rest } = record;
    return {
      ...rest,
      raw_payload: rest.raw_payload === null ? null : redactPii(rest.raw_payload),
      error_message: redactPiiText(rest.error_message),
    };
  }
}
