import { createHash, randomUUID } from "node:crypto";

export type ProcessingJobType =
  | "resize"
  | "convert_webp"
  | "convert_avif"
  | "watermark"
  | "phash"
  | "compress_video"
  | "extract_metadata"
  | "strip_exif";
export type ProcessingJobStatus = "pending" | "processing" | "completed" | "failed";

export interface ProcessingJob {
  id: string;
  /** Chave determinística (asset, tipo, parâmetros) para evitar jobs duplicados. */
  idempotency_key: string;
  media_asset_id: string;
  storage_key: string;
  job_type: ProcessingJobType;
  status: ProcessingJobStatus;
  params: ProcessingParams;
  result: ProcessingResult | null;
  error: string | null;
  attempts: number;
  max_attempts: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  /**
   * Job cuja saída é a entrada deste (ex.: watermark sobre a variante
   * redimensionada). Só pode iniciar depois que a dependência concluir.
   */
  depends_on_job_id?: string | null | undefined;
}

/** Tempo máximo padrão em "processing" antes de o job ser considerado travado. */
export const DEFAULT_PROCESSING_TIMEOUT_SECONDS = 15 * 60;

export interface ProcessingParams {
  /** Target width for resize operations. */
  target_width?: number | undefined;
  /** Target height for resize operations. */
  target_height?: number | undefined;
  /** Resize fit mode: "inside" preserva proporção; "cover" recorta. */
  fit?: "inside" | "cover" | undefined;
  /** Quality (1-100) for compression. */
  quality?: number | undefined;
  /** Watermark text overlay. */
  watermark_text?: string | undefined;
  /** Watermark position. */
  watermark_position?: "bottom-right" | "bottom-left" | "center" | "tiled" | undefined;
  /** Watermark opacity (0.0 - 1.0). */
  watermark_opacity?: number | undefined;
  /** Output format. */
  output_format?: string | undefined;
  /** Remove EXIF/GPS/XMP do arquivo gerado. */
  strip_metadata?: boolean | undefined;
}

export interface ProcessingResult {
  output_storage_key: string;
  output_url: string;
  width?: number | undefined;
  height?: number | undefined;
  size_bytes?: number | undefined;
  phash?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface MediaVariant {
  variant_name: string;
  storage_key: string;
  url: string;
  width: number;
  height: number;
  format: string;
  size_bytes: number;
}

/** Transição inválida de um job de processamento. */
export class ProcessingJobStateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProcessingJobStateError";
  }
}

/**
 * Definições de variantes padrão PIBRAS para processamento de imagens.
 */
export const MEDIA_VARIANTS = {
  thumbnail: { width: 400, height: 300, quality: 80, format: "webp" },
  gallery: { width: 1200, height: 900, quality: 85, format: "webp" },
  full: { width: 2400, height: 1800, quality: 90, format: "webp" },
  original: { width: 0, height: 0, quality: 100, format: "preserve" },
} as const;

/**
 * Marca do operador aplicada às imagens.
 *
 * Lida de PIBRAS_OPERATOR_BRAND em tempo de execução. O padrão "PIBRAS" é
 * neutro: nenhum patrocinador fica embutido no código do padrão, e cada
 * operador define a própria marca sem editar o fonte.
 */
export const OPERATOR_BRAND = process.env["PIBRAS_OPERATOR_BRAND"] ?? "PIBRAS";

/**
 * Configuração de watermark por canal de distribuição.
 * `text` usa OPERATOR_BRAND, resolvido em tempo de execução a partir do
 * ambiente. O padrão é neutro: nenhuma marca de patrocinador fica embutida.
 */
export const WATERMARK_PROFILES = {
  portal: {
    text: OPERATOR_BRAND,
    position: "bottom-right" as const,
    opacity: 0.35,
  },
  website: {
    text: OPERATOR_BRAND,
    position: "bottom-right" as const,
    opacity: 0.25,
  },
  off_market_pdf: {
    text: `CONFIDENCIAL • ${OPERATOR_BRAND}`,
    position: "tiled" as const,
    opacity: 0.12,
  },
  crm: null, // Sem watermark para uso interno
  broker_network: null,
} as const;

/** Serialização estável (chaves ordenadas) para compor a chave de idempotência. */
function stableParams(params: ProcessingParams): string {
  const entries = Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

/**
 * Chave de idempotência do job: sha256(asset | tipo | parâmetros), mais a
 * chave da dependência quando o job consome a saída de outro.
 */
export function buildProcessingJobKey(
  mediaAssetId: string,
  jobType: ProcessingJobType,
  params: ProcessingParams,
  dependsOnKey?: string | undefined,
): string {
  const base = `${mediaAssetId}|${jobType}|${stableParams(params)}`;
  return createHash("sha256").update(dependsOnKey ? `${base}|after:${dependsOnKey}` : base).digest("hex");
}

function nowMs(now: Date | undefined): number {
  const ms = (now ?? new Date()).getTime();
  if (!Number.isFinite(ms)) throw new RangeError("now must be a valid Date");
  return ms;
}

export class MediaProcessor {
  /**
   * Cria o pipeline de processamento completo para uma imagem recém-uploadeada.
   * Gera jobs para: thumbnail, gallery, full (WebP), pHash e metadados.
   * As variantes derivadas são geradas sem metadados (strip_metadata).
   *
   * Com `public_channels: true`, acrescenta um job `strip_exif` que gera uma
   * cópia sanitizada do original (sem GPS/EXIF) para distribuição pública.
   */
  public static createImagePipeline(params: {
    media_asset_id: string;
    storage_key: string;
    include_phash?: boolean;
    public_channels?: boolean;
    /**
     * Canal cujo watermark é aplicado sobre a variante gallery redimensionada
     * (job encadeado por depends_on_job_id). Canais sem perfil não geram job.
     */
    watermark_channel?: keyof typeof WATERMARK_PROFILES | undefined;
  }): ProcessingJob[] {
    const now = new Date().toISOString();
    const base = { media_asset_id: params.media_asset_id, storage_key: params.storage_key, created_at: now };
    const jobs: ProcessingJob[] = [];

    if (params.public_channels === true) {
      jobs.push(MediaProcessor.createJob({ ...base, job_type: "strip_exif", params: { strip_metadata: true } }));
    }

    // 1. Thumbnail (400x300 WebP, recortado)
    jobs.push(
      MediaProcessor.createJob({
        ...base,
        job_type: "resize",
        params: {
          target_width: MEDIA_VARIANTS.thumbnail.width,
          target_height: MEDIA_VARIANTS.thumbnail.height,
          fit: "cover",
          quality: MEDIA_VARIANTS.thumbnail.quality,
          output_format: MEDIA_VARIANTS.thumbnail.format,
          strip_metadata: true,
        },
      })
    );

    // 2. Gallery (1200x900 WebP)
    jobs.push(
      MediaProcessor.createJob({
        ...base,
        job_type: "resize",
        params: {
          target_width: MEDIA_VARIANTS.gallery.width,
          target_height: MEDIA_VARIANTS.gallery.height,
          fit: "inside",
          quality: MEDIA_VARIANTS.gallery.quality,
          output_format: MEDIA_VARIANTS.gallery.format,
          strip_metadata: true,
        },
      })
    );

    // 3. Full-size WebP (limitado a 2400x1800)
    jobs.push(
      MediaProcessor.createJob({
        ...base,
        job_type: "convert_webp",
        params: {
          target_width: MEDIA_VARIANTS.full.width,
          target_height: MEDIA_VARIANTS.full.height,
          fit: "inside",
          quality: MEDIA_VARIANTS.full.quality,
          output_format: "webp",
          strip_metadata: true,
        },
      })
    );

    // 4. pHash para deduplicação visual
    if (params.include_phash !== false) {
      jobs.push(MediaProcessor.createJob({ ...base, job_type: "phash", params: {} }));
    }

    // 5. Extração de metadados (EXIF, GPS, câmera) — uso interno apenas.
    jobs.push(MediaProcessor.createJob({ ...base, job_type: "extract_metadata", params: {} }));

    // 6. Watermark encadeado à variante gallery (nunca sobre o original).
    const gallery = jobs.find((job) => job.job_type === "resize" && job.params.target_width === MEDIA_VARIANTS.gallery.width);
    if (params.watermark_channel !== undefined && gallery) {
      const watermark = MediaProcessor.createWatermarkJob({
        media_asset_id: params.media_asset_id,
        storage_key: params.storage_key,
        channel: params.watermark_channel,
        depends_on: gallery,
      });
      if (watermark) jobs.push(watermark);
    }

    return jobs;
  }

  /**
   * Remove de `candidates` os jobs cuja chave de idempotência já existe em
   * `existing` (ou repetida no próprio lote). Evita duplicar o pipeline quando
   * createImagePipeline é chamado mais de uma vez para o mesmo asset.
   */
  public static filterNewJobs(existing: ProcessingJob[], candidates: ProcessingJob[]): ProcessingJob[] {
    const seen = new Set(existing.map((job) => job.idempotency_key));
    const fresh: ProcessingJob[] = [];
    for (const job of candidates) {
      if (seen.has(job.idempotency_key)) continue;
      seen.add(job.idempotency_key);
      fresh.push(job);
    }
    return fresh;
  }

  /**
   * Cria o job de watermark para uma imagem em um canal específico. Com
   * `depends_on` (ex.: o resize gallery), o job fica encadeado: só inicia
   * depois da dependência e usa a saída dela como entrada (resolveInputKey).
   */
  public static createWatermarkJob(params: {
    media_asset_id: string;
    storage_key: string;
    channel: keyof typeof WATERMARK_PROFILES;
    depends_on?: ProcessingJob | undefined;
  }): ProcessingJob | null {
    const profile = WATERMARK_PROFILES[params.channel];
    if (!profile) return null; // Canal sem watermark (uso interno)
    const dependency = params.depends_on;
    if (dependency && dependency.media_asset_id !== params.media_asset_id) {
      throw new ProcessingJobStateError(`Job ${dependency.id} belongs to another media asset`);
    }

    return MediaProcessor.createJob({
      media_asset_id: params.media_asset_id,
      storage_key: params.storage_key,
      job_type: "watermark",
      params: {
        watermark_text: profile.text,
        watermark_position: profile.position,
        watermark_opacity: profile.opacity,
        strip_metadata: true,
      },
      depends_on: dependency,
    });
  }

  /**
   * Indica se o job pode iniciar: pendente e, se encadeado, com a dependência
   * concluída na lista `jobs`.
   */
  public static isRunnable(job: ProcessingJob, jobs: readonly ProcessingJob[]): boolean {
    if (job.status !== "pending") return false;
    if (!job.depends_on_job_id) return true;
    return jobs.some((other) => other.id === job.depends_on_job_id && other.status === "completed");
  }

  /**
   * Chave de entrada efetiva: a saída da dependência concluída, ou o
   * storage_key original para jobs sem dependência. null se a dependência
   * ainda não concluiu (ou falhou).
   */
  public static resolveInputKey(job: ProcessingJob, jobs: readonly ProcessingJob[]): string | null {
    if (!job.depends_on_job_id) return job.storage_key;
    const dependency = jobs.find((other) => other.id === job.depends_on_job_id);
    return dependency?.status === "completed" ? (dependency.result?.output_storage_key ?? null) : null;
  }

  /**
   * Reivindica um job pendente para execução: status "processing" e started_at.
   * Lança ProcessingJobStateError se o job não estiver pendente ou, quando
   * `options.jobs` é informado, se a dependência ainda não concluiu.
   */
  public static markProcessing(
    job: ProcessingJob,
    options?: { now?: Date | undefined; jobs?: readonly ProcessingJob[] | undefined },
  ): ProcessingJob {
    if (job.status !== "pending") {
      throw new ProcessingJobStateError(`Job ${job.id} cannot start from status '${job.status}'`);
    }
    if (options?.jobs && !MediaProcessor.isRunnable(job, options.jobs)) {
      throw new ProcessingJobStateError(`Job ${job.id} depends on ${job.depends_on_job_id}, which has not completed`);
    }
    return { ...job, status: "processing", started_at: new Date(nowMs(options?.now)).toISOString() };
  }

  /**
   * Job em "processing" há mais que o timeout (padrão 15 min): o worker caiu
   * ou travou. started_at ausente ou inválido também conta como travado.
   */
  public static isJobStale(
    job: ProcessingJob,
    options?: { now?: Date | undefined; timeout_seconds?: number | undefined },
  ): boolean {
    if (job.status !== "processing") return false;
    const timeout = options?.timeout_seconds;
    const timeoutSeconds = timeout !== undefined && Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_PROCESSING_TIMEOUT_SECONDS;
    const started = job.started_at ? Date.parse(job.started_at) : NaN;
    if (!Number.isFinite(started)) return true;
    return nowMs(options?.now) - started > timeoutSeconds * 1000;
  }

  /**
   * Libera um job travado: conta a tentativa e volta a "pending" (ou
   * "failed" se esgotou). Jobs não travados são devolvidos inalterados.
   */
  public static releaseStaleJob(
    job: ProcessingJob,
    options?: { now?: Date | undefined; timeout_seconds?: number | undefined },
  ): ProcessingJob {
    if (!MediaProcessor.isJobStale(job, options)) return job;
    const failed = MediaProcessor.recordFailure(job, "processing timeout: worker did not report completion");
    return failed.status === "pending" ? { ...failed, started_at: null } : failed;
  }

  /**
   * Registra a conclusão bem-sucedida de um job de processamento.
   */
  public static recordSuccess(job: ProcessingJob, result: ProcessingResult): ProcessingJob {
    MediaProcessor.assertNotTerminal(job);
    const now = new Date().toISOString();
    return {
      ...job,
      status: "completed",
      result,
      error: null,
      attempts: job.attempts + 1,
      started_at: job.started_at ?? now,
      completed_at: now,
    };
  }

  /**
   * Registra uma falha no processamento.
   */
  public static recordFailure(job: ProcessingJob, error: string): ProcessingJob {
    MediaProcessor.assertNotTerminal(job);
    const nextAttempts = job.attempts + 1;
    const message = String(error ?? "").trim() || "(empty error message)";
    return {
      ...job,
      status: nextAttempts >= job.max_attempts ? "failed" : "pending",
      error: message,
      attempts: nextAttempts,
      started_at: job.started_at ?? new Date().toISOString(),
    };
  }

  private static assertNotTerminal(job: ProcessingJob): void {
    if (job.status === "completed" || job.status === "failed") {
      throw new ProcessingJobStateError(`Job ${job.id} is terminal (${job.status})`);
    }
  }

  private static createJob(params: {
    media_asset_id: string;
    storage_key: string;
    job_type: ProcessingJobType;
    params: ProcessingParams;
    created_at?: string;
    depends_on?: ProcessingJob | undefined;
  }): ProcessingJob {
    const now = params.created_at ?? new Date().toISOString();
    return {
      id: randomUUID(),
      idempotency_key: buildProcessingJobKey(params.media_asset_id, params.job_type, params.params, params.depends_on?.idempotency_key),
      depends_on_job_id: params.depends_on?.id ?? null,
      media_asset_id: params.media_asset_id,
      storage_key: params.storage_key,
      job_type: params.job_type,
      status: "pending",
      params: params.params,
      result: null,
      error: null,
      attempts: 0,
      max_attempts: 3,
      created_at: now,
      started_at: null,
      completed_at: null,
    };
  }
}
