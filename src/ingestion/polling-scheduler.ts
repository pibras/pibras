import { randomUUID } from "node:crypto";
import type { SourceSystem } from "../../types/mbras.ts";

export type PollingStatus = "idle" | "running" | "paused" | "circuit_broken";

export interface PollingJobConfig {
  id?: string;
  source_id: string;
  source_system: SourceSystem;
  poll_interval_seconds?: number;
  max_consecutive_failures?: number;
  base_backoff_seconds?: number;
  last_sync_timestamp?: string | null;
  /** Duração do lease de execução; após expirar, outro worker pode assumir. */
  lease_seconds?: number;
  /** Margem de sobreposição aplicada ao início efetivo da janela delta. */
  overlap_seconds?: number;
  /** Espera mínima em circuit_broken antes de uma tentativa half-open. */
  circuit_reset_seconds?: number;
}

export interface PollingJobState {
  id: string;
  source_id: string;
  source_system: SourceSystem;
  status: PollingStatus;
  poll_interval_seconds: number;
  max_consecutive_failures: number;
  base_backoff_seconds: number;
  lease_seconds: number;
  overlap_seconds: number;
  circuit_reset_seconds: number;
  last_sync_timestamp: string | null;
  current_lock_token: string | null;
  lease_expires_at: string | null;
  last_run_started_at: string | null;
  last_run_finished_at: string | null;
  consecutive_failures: number;
  next_poll_at: string;
  last_error: string | null;
  last_records_fetched: number | null;
  /** true enquanto a execução corrente é a sonda half-open do circuit breaker. */
  half_open: boolean;
}

export interface DeltaWindow {
  /** Cursor persistido (último sync confirmado). */
  start_time: string;
  end_time: string;
  /**
   * Início a usar na consulta à origem: start_time menos overlap_seconds.
   * Cobre registros com latência de indexação na origem; o consumidor deve
   * deduplicar por id/digest os itens já vistos.
   */
  effective_start_time: string;
  overlap_seconds: number;
  lock_token: string;
  lease_expires_at: string;
  half_open: boolean;
}

/** Tentativa de finalizar uma execução sem possuir o lock corrente. */
export class PollingLockError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PollingLockError";
  }
}

const DEFAULT_INTERVAL_SECONDS = 300;
const DEFAULT_MAX_FAILURES = 5;
const DEFAULT_BASE_BACKOFF_SECONDS = 30;
const DEFAULT_LEASE_SECONDS = 15 * 60;
const DEFAULT_OVERLAP_SECONDS = 120;
const DEFAULT_CIRCUIT_RESET_SECONDS = 15 * 60;
const INITIAL_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const MAX_ERROR_LENGTH = 500;

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Instante do relógio injetado; Date inválido é rejeitado em vez de gerar NaN. */
function clockMs(now: Date | undefined): number {
  if (now === undefined) return Date.now();
  const ms = now.getTime();
  if (!Number.isFinite(ms)) throw new RangeError("options.now must be a valid Date");
  return ms;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const trimmed = message.trim();
  return (trimmed.length > 0 ? trimmed : "(empty error message)").slice(0, MAX_ERROR_LENGTH);
}

export class PollingScheduler {
  /**
   * Inicializa um novo estado de job de polling delta. O job é elegível
   * imediatamente (next_poll_at = agora).
   */
  public static createJob(config: PollingJobConfig): PollingJobState {
    const now = new Date().toISOString();

    return {
      id: config.id ?? randomUUID(),
      source_id: config.source_id,
      source_system: config.source_system,
      status: "idle",
      poll_interval_seconds: positiveOr(config.poll_interval_seconds, DEFAULT_INTERVAL_SECONDS),
      max_consecutive_failures: positiveOr(config.max_consecutive_failures, DEFAULT_MAX_FAILURES),
      base_backoff_seconds: positiveOr(config.base_backoff_seconds, DEFAULT_BASE_BACKOFF_SECONDS),
      lease_seconds: positiveOr(config.lease_seconds, DEFAULT_LEASE_SECONDS),
      overlap_seconds: nonNegativeOr(config.overlap_seconds, DEFAULT_OVERLAP_SECONDS),
      circuit_reset_seconds: positiveOr(config.circuit_reset_seconds, DEFAULT_CIRCUIT_RESET_SECONDS),
      last_sync_timestamp: config.last_sync_timestamp ?? null,
      current_lock_token: null,
      lease_expires_at: null,
      last_run_started_at: null,
      last_run_finished_at: null,
      consecutive_failures: 0,
      next_poll_at: now,
      last_error: null,
      last_records_fetched: null,
      half_open: false,
    };
  }

  /**
   * Tenta adquirir o lock para iniciar uma execução de polling delta.
   * Retorna window null quando:
   * - o job está pausado;
   * - o job está rodando com lease válido (lease expirado é recuperado);
   * - next_poll_at ainda não chegou (salvo `force`);
   * - o circuito está aberto e o período de reset não terminou. Depois dele,
   *   uma única execução half-open é liberada.
   */
  public static acquireDeltaWindow(
    job: PollingJobState,
    options?: { now?: Date | undefined; force?: boolean | undefined },
  ): { job: PollingJobState; window: DeltaWindow | null } {
    const now = options?.now ?? new Date();
    const nowMs = now.getTime();
    const blocked = { job, window: null };

    if (job.status === "paused") return blocked;

    if (job.status === "running") {
      const leaseExpiry =
        parseTime(job.lease_expires_at) ??
        (parseTime(job.last_run_started_at) ?? nowMs) + positiveOr(job.lease_seconds, DEFAULT_LEASE_SECONDS) * 1000;
      if (leaseExpiry > nowMs) return blocked;
      // Lease expirado: o worker anterior caiu. Segue para nova aquisição.
    } else {
      const nextPoll = parseTime(job.next_poll_at) ?? 0;
      if (!options?.force && nextPoll > nowMs) return blocked;
    }

    const halfOpen = job.status === "circuit_broken" || (job.status === "running" && job.half_open);
    const lockToken = randomUUID();
    const leaseExpiresAt = new Date(nowMs + positiveOr(job.lease_seconds, DEFAULT_LEASE_SECONDS) * 1000).toISOString();

    const cursorMs = parseTime(job.last_sync_timestamp);
    const startTime = cursorMs !== null && job.last_sync_timestamp
      ? job.last_sync_timestamp
      : new Date(nowMs - INITIAL_LOOKBACK_MS).toISOString();
    const overlapSeconds = nonNegativeOr(job.overlap_seconds, DEFAULT_OVERLAP_SECONDS);
    const effectiveStart = new Date(Date.parse(startTime) - overlapSeconds * 1000).toISOString();
    const endTime = now.toISOString();

    const updatedJob: PollingJobState = {
      ...job,
      status: "running",
      current_lock_token: lockToken,
      lease_expires_at: leaseExpiresAt,
      last_run_started_at: endTime,
      half_open: halfOpen,
    };

    return {
      job: updatedJob,
      window: {
        start_time: startTime,
        end_time: endTime,
        effective_start_time: effectiveStart,
        overlap_seconds: overlapSeconds,
        lock_token: lockToken,
        lease_expires_at: leaseExpiresAt,
        half_open: halfOpen,
      },
    };
  }

  /**
   * Finaliza uma execução bem sucedida de polling delta.
   * Lança PollingLockError se o token da janela não for o lock corrente
   * (execução que perdeu o lease para outro worker). `options.now` injeta o
   * relógio (testes e reprocessamento determinístico).
   */
  public static recordSuccess(
    job: PollingJobState,
    window: DeltaWindow,
    recordsFetched: number,
    options?: { now?: Date | undefined },
  ): PollingJobState {
    if (!job.current_lock_token || job.current_lock_token !== window.lock_token) {
      throw new PollingLockError(`Job ${job.id}: lock token mismatch; the window no longer owns the lease`);
    }
    if (!Number.isSafeInteger(recordsFetched) || recordsFetched < 0) {
      throw new RangeError(`recordsFetched must be a non-negative integer, got ${recordsFetched}`);
    }

    const nowMs = clockMs(options?.now);
    const previousCursor = parseTime(job.last_sync_timestamp);
    const windowEnd = parseTime(window.end_time);
    // O cursor nunca retrocede.
    const lastSync = previousCursor !== null && windowEnd !== null && previousCursor > windowEnd
      ? job.last_sync_timestamp
      : window.end_time;

    return {
      ...job,
      status: "idle",
      current_lock_token: null,
      lease_expires_at: null,
      last_sync_timestamp: lastSync,
      last_run_finished_at: new Date(nowMs).toISOString(),
      consecutive_failures: 0,
      next_poll_at: new Date(nowMs + job.poll_interval_seconds * 1000).toISOString(),
      last_error: null,
      last_records_fetched: recordsFetched,
      half_open: false,
    };
  }

  /**
   * Registra uma falha de polling, aplicando backoff exponencial e disparando circuit breaker se necessário.
   *
   * Se o job está com lock ativo, `options.lock_token` precisa ser o token
   * corrente; caso contrário lança PollingLockError. Falha na sonda half-open
   * reabre o circuito imediatamente. `options.now` injeta o relógio.
   */
  public static recordFailure(
    job: PollingJobState,
    error: Error | string,
    options?: { lock_token?: string | undefined; now?: Date | undefined },
  ): PollingJobState {
    if (job.current_lock_token !== null && options?.lock_token !== job.current_lock_token) {
      throw new PollingLockError(`Job ${job.id}: failure reported without the current lock token`);
    }

    const nowMs = clockMs(options?.now);
    const failures = job.consecutive_failures + 1;
    const isCircuitBroken = job.half_open || failures >= job.max_consecutive_failures;

    // Backoff: base * 2^(failures - 1), limitado a 2^6.
    const backoffSeconds = job.base_backoff_seconds * Math.pow(2, Math.min(failures - 1, 6));
    const delaySeconds = isCircuitBroken
      ? Math.max(backoffSeconds, positiveOr(job.circuit_reset_seconds, DEFAULT_CIRCUIT_RESET_SECONDS))
      : backoffSeconds;

    return {
      ...job,
      status: isCircuitBroken ? "circuit_broken" : "idle",
      current_lock_token: null,
      lease_expires_at: null,
      last_run_finished_at: new Date(nowMs).toISOString(),
      consecutive_failures: failures,
      next_poll_at: new Date(nowMs + delaySeconds * 1000).toISOString(),
      last_error: describeError(error),
      half_open: false,
    };
  }
}
