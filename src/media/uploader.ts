import { randomUUID, createHash } from "node:crypto";
import type { AuditStamp, Provenance, MediaAsset } from "../../types/mbras.ts";

export type StorageProvider = "r2" | "s3" | "local";

export type UploadScope = "property" | "unit" | "building";

export interface UploadRequest {
  file_buffer: Buffer;
  original_filename: string;
  content_type: string;
  scope: UploadScope;
  entity_id: string;
  building_id?: string | null | undefined;
  media_type?: MediaAsset["media_type"] | undefined;
  media_role?: MediaAsset["media_role"] | undefined;
  order_index?: number | undefined;
  caption?: string | null | undefined;
  provenance: Provenance;
  /** Exposição inicial. Padrão: "confidential" para documentos, "public" para o resto. */
  visibility?: MediaAsset["visibility"] | undefined;
  media_rights?: MediaAsset["media_rights"] | undefined;
  /** Base pública das URLs (sobrepõe PIBRAS_MEDIA_BASE_URL). */
  media_base_url?: string | undefined;
  /**
   * Tamanho máximo aceito em bytes (padrão: MAX_UPLOAD_BYTES). Pode reduzir o
   * limite, nunca elevá-lo acima de MAX_ALLOWED_SIZE_BYTES.
   */
  max_size_bytes?: number | undefined;
  /**
   * Confere a assinatura binária (magic bytes) contra o content_type
   * declarado. Padrão false por compatibilidade; recomendado em toda borda
   * que recebe arquivo de terceiros.
   */
  verify_magic_bytes?: boolean | undefined;
}

export interface UploadResult {
  media_asset: MediaAsset;
  storage_key: string;
  checksum_sha256: string;
  size_bytes: number;
}

/** Upload rejeitado por validação de entrada. */
export class MediaUploadError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "MediaUploadError";
  }
}

/** Tamanho máximo padrão de upload: 50 MiB. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Teto absoluto: `max_size_bytes` não eleva o limite acima disto (R4-10). */
export const MAX_ALLOWED_SIZE_BYTES = 50 * 1024 * 1024;

type SignatureCheck = (bytes: Buffer) => boolean;

const startsWith = (signature: readonly number[], offset = 0): SignatureCheck => (bytes) =>
  bytes.length >= offset + signature.length && signature.every((byte, idx) => bytes[offset + idx] === byte);

const ascii = (text: string): number[] => [...text].map((ch) => ch.charCodeAt(0));

/** Caixa ISO-BMFF ("....ftyp<brand>"): MP4, MOV, AVIF, HEIC. */
const isoBmff = (brands?: readonly string[]): SignatureCheck => (bytes) => {
  if (!startsWith(ascii("ftyp"), 4)(bytes) || bytes.length < 12) return false;
  if (!brands) return true;
  const brand = bytes.subarray(8, 12).toString("latin1");
  return brands.includes(brand);
};

/** Assinaturas binárias por MIME da allowlist. */
const MAGIC_BYTE_CHECKS: Readonly<Record<string, SignatureCheck>> = {
  "image/jpeg": startsWith([0xff, 0xd8, 0xff]),
  "image/jpg": startsWith([0xff, 0xd8, 0xff]),
  "image/png": startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/webp": (bytes) => startsWith(ascii("RIFF"))(bytes) && startsWith(ascii("WEBP"), 8)(bytes),
  "image/gif": (bytes) => startsWith(ascii("GIF87a"))(bytes) || startsWith(ascii("GIF89a"))(bytes),
  "image/tiff": (bytes) => startsWith([0x49, 0x49, 0x2a, 0x00])(bytes) || startsWith([0x4d, 0x4d, 0x00, 0x2a])(bytes),
  "image/avif": isoBmff(["avif", "avis"]),
  "image/heic": isoBmff(["heic", "heix", "hevc", "hevx", "mif1", "msf1"]),
  "image/heif": isoBmff(["mif1", "msf1", "heic", "heix"]),
  "video/mp4": isoBmff(),
  "video/quicktime": (bytes) => isoBmff()(bytes) || startsWith(ascii("moov"), 4)(bytes) || startsWith(ascii("mdat"), 4)(bytes),
  "video/webm": startsWith([0x1a, 0x45, 0xdf, 0xa3]),
  "application/pdf": startsWith(ascii("%PDF-")),
};

/** Indica se o conteúdo começa com a assinatura esperada para o MIME declarado. */
export function verifyMagicBytes(fileBuffer: Buffer, contentType: string): boolean {
  const check = ownValue(MAGIC_BYTE_CHECKS, normalizeMime(contentType));
  return check !== undefined && Buffer.isBuffer(fileBuffer) && check(fileBuffer);
}

/** Limite efetivo de tamanho; lança para valores inválidos ou acima do teto absoluto. */
export function resolveUploadSizeLimit(requested: number | undefined): number {
  if (requested === undefined) return MAX_UPLOAD_BYTES;
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    throw new MediaUploadError("max_size_bytes must be a positive integer");
  }
  if (requested > MAX_ALLOWED_SIZE_BYTES) {
    throw new MediaUploadError(`max_size_bytes cannot exceed the ${MAX_ALLOWED_SIZE_BYTES} byte ceiling`);
  }
  return requested;
}

/**
 * Host neutro usado quando PIBRAS_MEDIA_BASE_URL não está configurado.
 * O TLD ".invalid" (RFC 2606) nunca resolve: deixa evidente a falta de
 * configuração sem embutir domínio de operador no código.
 */
export const DEFAULT_MEDIA_BASE_URL = "https://media.pibras.invalid";

const UPLOAD_SCOPES: ReadonlySet<string> = new Set<UploadScope>(["property", "unit", "building"]);
/** Identificador seguro para compor caminhos: sem "/", "..", nem caracteres especiais. */
const SAFE_ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/gif": "gif",
  "image/tiff": "tiff",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "application/pdf": "pdf",
};

function normalizeMime(contentType: string): string {
  return String(contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

/** Consulta só chaves próprias: "constructor" não pode passar pela allowlist. */
function ownValue<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** Valida e devolve o entity_id; lança MediaUploadError para ids inseguros (path traversal). */
export function assertSafeEntityId(entityId: unknown): string {
  if (typeof entityId !== "string" || !SAFE_ENTITY_ID.test(entityId)) {
    throw new MediaUploadError("entity_id must be 1-128 chars of [A-Za-z0-9_-] (no path separators)");
  }
  return entityId;
}

/**
 * Gera storage_key estruturado para organização determinística no object storage:
 * {scope}/{entity_id}/{uuid}.{ext}
 * Ex: property/a1b2c3d4/9f8e7d6c-....jpg
 */
export function buildStorageKey(params: {
  scope: string;
  entity_id: string;
  filename: string;
}): string {
  if (!UPLOAD_SCOPES.has(params.scope)) {
    throw new MediaUploadError(`Unsupported storage scope '${params.scope}'`);
  }
  const entityId = assertSafeEntityId(params.entity_id);
  const rawExt = params.filename.includes(".") ? params.filename.split(".").pop() ?? "" : "";
  const ext = /^[a-z0-9]{1,8}$/.test(rawExt.toLowerCase()) ? rawExt.toLowerCase() : "bin";
  return `${params.scope}/${entityId}/${randomUUID()}.${ext}`;
}

/**
 * Extrai extensão normalizada do content-type MIME.
 */
export function mimeToExtension(contentType: string): string {
  return ownValue(MIME_EXTENSIONS, normalizeMime(contentType)) ?? "bin";
}

/** Indica se o content-type está na allowlist de upload. */
export function isSupportedMediaContentType(contentType: string): boolean {
  return ownValue(MIME_EXTENSIONS, normalizeMime(contentType)) !== undefined;
}

/**
 * Detecta media_type PIBRAS a partir do content-type MIME.
 */
export function detectMediaType(contentType: string): MediaAsset["media_type"] {
  const mime = normalizeMime(contentType);
  if (mime.startsWith("image/")) return "photo";
  if (mime.startsWith("video/")) return "video";
  if (mime === "application/pdf") return "document";
  return "photo";
}

/** Base de URL de mídia: opção > PIBRAS_MEDIA_BASE_URL > DEFAULT_MEDIA_BASE_URL. */
export function resolveMediaBaseUrl(override?: string | undefined): string {
  const candidate = override ?? process.env["PIBRAS_MEDIA_BASE_URL"] ?? DEFAULT_MEDIA_BASE_URL;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch (error) {
    throw new MediaUploadError(`Invalid media base URL '${candidate}': ${(error as Error).message}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new MediaUploadError(`Media base URL must be http(s), got '${url.protocol}'`);
  }
  return candidate.replace(/\/+$/, "");
}

function assertUploadRequest(request: UploadRequest): void {
  if (!Buffer.isBuffer(request.file_buffer) || request.file_buffer.length === 0) {
    throw new MediaUploadError("file_buffer must be a non-empty Buffer");
  }
  const limit = resolveUploadSizeLimit(request.max_size_bytes);
  if (request.file_buffer.length > limit) {
    throw new MediaUploadError(`File exceeds the ${limit} byte limit`);
  }
  if (!isSupportedMediaContentType(request.content_type)) {
    throw new MediaUploadError(`Unsupported content_type '${request.content_type}'`);
  }
  if (request.verify_magic_bytes === true && !verifyMagicBytes(request.file_buffer, request.content_type)) {
    throw new MediaUploadError(`File content does not match the declared content_type '${normalizeMime(request.content_type)}'`);
  }
  if (!UPLOAD_SCOPES.has(request.scope)) {
    throw new MediaUploadError(`Unsupported scope '${String(request.scope)}'`);
  }
  assertSafeEntityId(request.entity_id);
  if (request.building_id != null) assertSafeEntityId(request.building_id);
}

export class MediaUploader {
  /**
   * Processa um upload de mídia: calcula checksum, gera storage_key, e retorna
   * um MediaAsset pronto para persistência. O upload efetivo para S3/R2 é
   * responsabilidade do caller (este módulo é storage-agnostic).
   *
   * Lança MediaUploadError para content-type fora da allowlist, arquivo vazio
   * ou acima do limite, e entity_id inseguro.
   */
  public static processUpload(request: UploadRequest): UploadResult {
    assertUploadRequest(request);
    const now = new Date().toISOString();
    const mediaAssetId = randomUUID();

    // SHA-256 do conteúdo binário para deduplicação de mídia idêntica
    const checksumSha256 = createHash("sha256").update(request.file_buffer).digest("hex");
    const sizeBytes = request.file_buffer.length;

    const ext = mimeToExtension(request.content_type);
    const storageKey = buildStorageKey({
      scope: request.scope,
      entity_id: request.entity_id,
      filename: `upload.${ext}`,
    });

    const mediaType = request.media_type ?? detectMediaType(request.content_type);
    const baseUrl = resolveMediaBaseUrl(request.media_base_url);

    const audit: AuditStamp = {
      created_at: now,
      updated_at: now,
      created_by: "media_uploader",
      updated_by: null,
      version: 1,
      record_state: "draft",
    };

    const mediaAsset: MediaAsset = {
      id: mediaAssetId,
      scope: request.scope,
      property_id: request.scope === "property" ? request.entity_id : null,
      unit_id: request.scope === "unit" ? request.entity_id : null,
      building_id: request.building_id ?? (request.scope === "building" ? request.entity_id : null),
      media_type: mediaType,
      media_role: request.media_role ?? "gallery",
      url: `${baseUrl}/${storageKey}`,
      storage_key: storageKey,
      width: null,
      height: null,
      duration_s: null,
      order_index: request.order_index ?? 0,
      caption: request.caption ?? null,
      media_rights: request.media_rights ?? "owned",
      // Documentos (matrícula, contratos) nunca nascem públicos.
      visibility: request.visibility ?? (mediaType === "document" ? "confidential" : "public"),
      is_cover: request.media_role === "cover",
      checksum: checksumSha256,
      ai_tags: [],
      provenance: request.provenance,
      audit,
    };

    return {
      media_asset: mediaAsset,
      storage_key: storageKey,
      checksum_sha256: checksumSha256,
      size_bytes: sizeBytes,
    };
  }

  /**
   * Detecta uploads duplicados comparando SHA-256 checksums.
   * Retorna o ID do asset existente se for uma duplicata exata.
   */
  public static findExactDuplicate(
    checksumSha256: string,
    existingAssets: Array<{ id: string; checksum: string | null }>
  ): string | null {
    if (!checksumSha256) return null;
    const match = existingAssets.find((a) => a.checksum === checksumSha256);
    return match ? match.id : null;
  }
}
