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
}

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

/** Chave de idempotência do job: sha256(asset | tipo | parâmetros). */
export function buildProcessingJobKey(mediaAssetId: string, jobType: ProcessingJobType, params: ProcessingParams): string {
  return createHash("sha256").update(`${mediaAssetId}|${jobType}|${stableParams(params)}`).digest("hex");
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
   * Cria o pipeline de watermark para uma imagem em um canal específico.
   */
  public static createWatermarkJob(params: {
    media_asset_id: string;
    storage_key: string;
    channel: keyof typeof WATERMARK_PROFILES;
  }): ProcessingJob | null {
    const profile = WATERMARK_PROFILES[params.channel];
    if (!profile) return null; // Canal sem watermark (uso interno)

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
    });
  }

  /**
   * Reivindica um job pendente para execução: status "processing" e started_at.
   * Lança ProcessingJobStateError se o job não estiver pendente.
   */
  public static markProcessing(job: ProcessingJob): ProcessingJob {
    if (job.status !== "pending") {
      throw new ProcessingJobStateError(`Job ${job.id} cannot start from status '${job.status}'`);
    }
    return { ...job, status: "processing", started_at: new Date().toISOString() };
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
  }): ProcessingJob {
    const now = params.created_at ?? new Date().toISOString();
    return {
      id: randomUUID(),
      idempotency_key: buildProcessingJobKey(params.media_asset_id, params.job_type, params.params),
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
