/**
 * Perceptual Hash (pHash) para deduplicação visual de imagens.
 *
 * Implementação simplificada usando Average Hash (aHash) como proxy
 * para uso sem dependências externas. Em produção, substituir por
 * uma implementação DCT-based (phash) via sharp/imagehash.
 *
 * O hash perceptual (16 hex, 64 bits) é distinto do checksum SHA-256
 * (64 hex) gravado pelo uploader: hashes de tamanhos diferentes nunca casam.
 */

/** Comprimento padrão (em hex) do hash de 64 bits. */
export const PHASH_HEX_LENGTH = 16;

/**
 * Amplitude mínima de luminância (max - min) para um hash informativo.
 * Imagens uniformes ou quase uniformes (placeholders, paredes brancas)
 * produzem bits ruidosos que colidem entre si.
 */
export const MIN_LUMINANCE_RANGE = 8;

/** Hash sentinela devolvido para imagens de baixa variância. */
export const LOW_VARIANCE_HASH = "0".repeat(PHASH_HEX_LENGTH);

const HEX_PATTERN = /^[0-9a-f]+$/i;

/** Hash hexadecimal não vazio. */
export function isValidHexHash(hash: unknown): hash is string {
  return typeof hash === "string" && hash.length > 0 && HEX_PATTERN.test(hash);
}

/**
 * Hash sem informação perceptual: todos os nibbles iguais a 0 ou a f
 * (sentinela de baixa variância ou imagem uniforme).
 */
export function isDegenerateHash(hash: string): boolean {
  return /^0+$/.test(hash) || /^f+$/i.test(hash);
}

/**
 * Calcula a distância de Hamming entre dois hashes hexadecimais.
 * Retorna o número de bits diferentes (menor = mais similar).
 * Threshold recomendado: ≤ 8 para "mesma foto".
 *
 * Hashes vazios, não hexadecimais ou de comprimentos diferentes recebem a
 * distância máxima — nunca 0 —, para que dados inválidos não casem.
 */
export function hammingDistance(hash1: string, hash2: string): number {
  const maxDistance = Math.max(
    typeof hash1 === "string" ? hash1.length : 0,
    typeof hash2 === "string" ? hash2.length : 0,
    PHASH_HEX_LENGTH,
  ) * 4;
  if (!isValidHexHash(hash1) || !isValidHexHash(hash2) || hash1.length !== hash2.length) {
    return maxDistance;
  }

  let distance = 0;
  for (let i = 0; i < hash1.length; i++) {
    const xor = parseInt(hash1.charAt(i), 16) ^ parseInt(hash2.charAt(i), 16);
    // Brian Kernighan's bit counting
    let bits = xor;
    while (bits) {
      bits &= bits - 1;
      distance++;
    }
  }
  return distance;
}

/**
 * Verifica se dois hashes representam a mesma imagem visual.
 * Threshold padrão: Hamming distance ≤ 8 (64-bit hash).
 * Hashes degenerados (sem informação perceptual) nunca casam.
 */
export function isVisualMatch(hash1: string, hash2: string, threshold = 8): boolean {
  if (!isValidHexHash(hash1) || !isValidHexHash(hash2)) return false;
  if (isDegenerateHash(hash1) || isDegenerateHash(hash2)) return false;
  return hammingDistance(hash1, hash2) <= threshold;
}

export interface PHashMatchResult {
  is_match: boolean;
  distance: number;
  threshold: number;
  hash_a: string;
  hash_b: string;
}

/**
 * Compara dois conjuntos de hashes (ex: todas as fotos de dois imóveis).
 * Retorna o melhor match (menor distância). Hashes inválidos ou degenerados
 * são ignorados.
 */
export function findBestVisualMatch(
  hashesA: string[],
  hashesB: string[],
  threshold = 8
): PHashMatchResult | null {
  const usable = (hashes: string[]): string[] =>
    (Array.isArray(hashes) ? hashes : []).filter((h) => isValidHexHash(h) && !isDegenerateHash(h));
  const setA = usable(hashesA);
  const setB = usable(hashesB);
  if (setA.length === 0 || setB.length === 0) return null;

  let bestMatch: PHashMatchResult | null = null;

  for (const ha of setA) {
    for (const hb of setB) {
      const dist = hammingDistance(ha, hb);
      if (!bestMatch || dist < bestMatch.distance) {
        bestMatch = {
          is_match: dist <= threshold,
          distance: dist,
          threshold,
          hash_a: ha,
          hash_b: hb,
        };
      }
    }
  }

  return bestMatch;
}

/**
 * Calcula um hash perceptual simplificado (Average Hash) a partir de
 * dados de luminância brutos. Em produção, usar a implementação
 * DCT do sharp ou phash-image.
 *
 * Entrada: array de valores de luminância (0-255) de uma imagem
 * redimensionada para 8x8 (64 pixels).
 *
 * Saída: hash hexadecimal de 16 caracteres (64 bits). Imagens de baixa
 * variância (amplitude < MIN_LUMINANCE_RANGE) devolvem LOW_VARIANCE_HASH,
 * que isVisualMatch nunca considera um casamento.
 */
export function computeAverageHash(luminanceValues: number[]): string {
  if (!Array.isArray(luminanceValues) || luminanceValues.length !== 64) {
    const got = Array.isArray(luminanceValues) ? luminanceValues.length : typeof luminanceValues;
    throw new Error(`Expected 64 luminance values (8x8), got ${got}`);
  }
  if (luminanceValues.some((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 255)) {
    throw new RangeError("Luminance values must be finite numbers between 0 and 255");
  }

  const min = Math.min(...luminanceValues);
  const max = Math.max(...luminanceValues);
  if (max - min < MIN_LUMINANCE_RANGE) return LOW_VARIANCE_HASH;

  const mean = luminanceValues.reduce((sum, v) => sum + v, 0) / 64;
  let hashBits = "";
  for (const v of luminanceValues) {
    hashBits += v >= mean ? "1" : "0";
  }

  // Convert 64-bit binary string to 16-char hex
  let hex = "";
  for (let i = 0; i < 64; i += 4) {
    const nibble = hashBits.slice(i, i + 4);
    hex += parseInt(nibble, 2).toString(16);
  }

  return hex;
}
