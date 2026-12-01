import type { Unit, DedupeReviewState } from "../../types/mbras.ts";
import {
  buildUnitDedupeKey,
  buildNormalizedAddressKey,
  isMatchableDedupeKey,
  isSpecificAddressKey,
  normalizeTowerToken,
  normalizeUnitToken,
  parseMatricula,
  parseNormalizedAddressKey,
  type ParsedMatricula,
} from "./normalizer.ts";
import { isVisualMatch } from "../media/phash.ts";

export interface MatchResult {
  candidate_unit_id: string | null;
  confidence: number;
  review_state: DedupeReviewState;
  match_reasons: string[];
  /** Outros candidatos em empate próximo com o melhor (ambiguidade). */
  alternative_candidate_ids: string[];
}

export interface UnitMatchCandidate {
  id: string;
  matricula?: string | null | undefined;
  /** Cartório de Registro de Imóveis da matrícula, quando conhecido. */
  registry_office?: string | null | undefined;
  dedupe_key?: string | null | undefined;
  normalized_address_key?: string | null | undefined;
  usable_area_m2?: number | null | undefined;
  bedrooms?: number | null | undefined;
  suites?: number | null | undefined;
  parking_spaces?: number | null | undefined;
  unit_number?: string | null | undefined;
  tower?: string | null | undefined;
  /** IPTU anual em centavos para comparação numérica. */
  iptu_annual_amount?: number | null | undefined;
  /** Taxa de condomínio em centavos para comparação numérica. */
  condo_fee_amount?: number | null | undefined;
  /** Hashes perceptuais (16 hex) das fotos associadas para deduplicação visual. */
  media_checksums?: string[] | null | undefined;
}

/** Limiares normativos de docs/entity-resolution.md. */
export const DEDUPE_AUTO_MATCH_THRESHOLD = 0.95;
export const DEDUPE_REVIEW_THRESHOLD = 0.75;
/** Diferença máxima entre os dois melhores candidatos para declarar ambiguidade. */
export const DEDUPE_AMBIGUITY_DELTA = 0.05;

/** Teto quando há evidência de unidades distintas: abaixo da faixa de revisão. */
const DIVERGENT_IDENTITY_CAP = 0.7;
/** Teto heurístico sem confirmação do número da unidade: no máximo revisão. */
const UNCONFIRMED_UNIT_CAP = 0.9;
/** Teto de confiança quando há ambiguidade: mantém o resultado fora de auto_matched. */
const AMBIGUOUS_CAP = 0.94;

interface IdentityView {
  matricula: ParsedMatricula | null;
  dedupeKey: string | null;
  addressKey: string | null;
  unit: string | null;
  tower: string | null;
}

interface ScoredCandidate {
  id: string;
  score: number;
  reasons: string[];
}

type MatriculaRelation = "same" | "different" | "unknown";

function matriculaFromKey(key: string | null): ParsedMatricula | null {
  if (!key || !key.startsWith("mat:")) return null;
  const segments = key.split(":");
  const number = segments[segments.length - 1] ?? "";
  if (!/^\d+$/.test(number)) return null;
  return { number, registry: segments.length === 3 ? (segments[1] ?? null) : null };
}

function buildView(params: {
  matricula: unknown;
  registry_office: unknown;
  dedupe_key: unknown;
  address_key: unknown;
  unit_number: unknown;
  tower: unknown;
}): IdentityView {
  const dedupeKey = isMatchableDedupeKey(params.dedupe_key) ? params.dedupe_key.trim() : null;
  const parsed = parseMatricula(params.matricula, params.registry_office) ?? matriculaFromKey(dedupeKey);
  const keyMatricula = matriculaFromKey(dedupeKey);
  const matricula = parsed && !parsed.registry && keyMatricula?.registry && keyMatricula.number === parsed.number
    ? { number: parsed.number, registry: keyMatricula.registry }
    : parsed;
  return {
    matricula,
    dedupeKey,
    addressKey: isSpecificAddressKey(params.address_key) ? (params.address_key as string) : null,
    unit: normalizeUnitToken(params.unit_number),
    tower: normalizeTowerToken(params.tower),
  };
}

function compareMatricula(a: ParsedMatricula | null, b: ParsedMatricula | null): MatriculaRelation {
  if (!a || !b) return "unknown";
  // Matrículas só são únicas dentro de um cartório: com cartórios distintos
  // os números não dizem nada sobre identidade.
  if (a.registry && b.registry && a.registry !== b.registry) return "unknown";
  return a.number === b.number ? "same" : "different";
}

/** Estado/cidade conflitantes entre duas chaves de endereço (comarcas distintas). */
function localityConflict(a: string | null, b: string | null): boolean {
  const pa = parseNormalizedAddressKey(a);
  const pb = parseNormalizedAddressKey(b);
  if (!pa || !pb) return false;
  const stateConflict = pa.state !== "" && pb.state !== "" && pa.state !== pb.state;
  const cityConflict = pa.city !== "" && pb.city !== "" && pa.city !== pb.city;
  return stateConflict || cityConflict;
}

function validHashes(hashes: unknown): string[] {
  if (!Array.isArray(hashes)) return [];
  return hashes.filter((h): h is string => typeof h === "string" && /^[0-9a-f]{16}$/i.test(h));
}

function positiveNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : null;
}

function round2(score: number): number {
  return Math.min(1.0, Number(score.toFixed(2)));
}

export class UnitMatcher {
  /**
   * Avalia uma unidade candidata contra uma lista de unidades existentes no inventário.
   *
   * Invariante (docs/entity-resolution.md): merge errado é mais caro que
   * duplicata temporária. Por isso:
   * - unidades, torres ou matrículas divergentes nunca passam de 0,70;
   * - auto_matched heurístico exige número de unidade confirmado;
   * - chaves degeneradas (sem logradouro/número/unidade) são ignoradas;
   * - empate próximo entre os dois melhores força needs_review;
   * - confirmed_unique devolve candidate_unit_id null.
   */
  public static match(
    incoming: Unit,
    existingInventory: UnitMatchCandidate[]
  ): MatchResult {
    const incomingRecord = incoming as unknown as Record<string, unknown>;
    const incomingDedupeKey =
      incoming.dedupe_key ??
      buildUnitDedupeKey({
        matricula: incoming.matricula,
        registry_office: incomingRecord["registry_office"],
        address: incoming.address,
        tower: incoming.tower,
        floor: incoming.floor,
        unit_number: incoming.unit_number,
      });

    const incomingView = buildView({
      matricula: incoming.matricula,
      registry_office: incomingRecord["registry_office"],
      dedupe_key: incomingDedupeKey,
      address_key: incoming.normalized_address_key ?? buildNormalizedAddressKey(incoming.address),
      unit_number: incoming.unit_number,
      tower: incoming.tower,
    });

    const inventory = Array.isArray(existingInventory) ? existingInventory : [];
    const scored: ScoredCandidate[] = [];
    for (const existing of inventory) {
      if (!existing || typeof existing.id !== "string" || existing.id.length === 0) continue;
      scored.push(UnitMatcher.scoreCandidate(incoming, incomingView, existing));
    }

    return UnitMatcher.decide(scored);
  }

  private static scoreCandidate(incoming: Unit, inc: IdentityView, existing: UnitMatchCandidate): ScoredCandidate {
    const cand = buildView({
      matricula: existing.matricula,
      registry_office: existing.registry_office,
      dedupe_key: existing.dedupe_key,
      address_key: existing.normalized_address_key,
      unit_number: existing.unit_number,
      tower: existing.tower,
    });
    const reasons: string[] = [];
    const sameLocality = !localityConflict(inc.addressKey, cand.addressKey);
    const unitConflict = inc.unit !== null && cand.unit !== null && inc.unit !== cand.unit;
    const towerConflict = inc.tower !== null && cand.tower !== null && inc.tower !== cand.tower;
    const matricula = compareMatricula(inc.matricula, cand.matricula);

    let score = 0;
    let unitConfirmed = false;

    // 1. Matrícula idêntica no mesmo cartório (ou cartório não informado).
    if (matricula === "same" && sameLocality) {
      const registryNote = inc.matricula?.registry && cand.matricula?.registry ? "" : " (registry office unverified)";
      score = 1.0;
      unitConfirmed = true;
      reasons.push(`Exact matricula match${registryNote}`);
    } else if (inc.dedupeKey && cand.dedupeKey && inc.dedupeKey === cand.dedupeKey && !inc.dedupeKey.startsWith("mat:")) {
      // 2. Chave determinística idêntica e não degenerada (98%).
      score = 0.98;
      unitConfirmed = true;
      reasons.push("Exact deterministic dedupe_key match");
    } else {
      // 3. Heurística.
      const heuristic = UnitMatcher.heuristicScore(incoming, inc, existing, cand);
      score = heuristic.score;
      unitConfirmed = heuristic.unitConfirmed;
      reasons.push(...heuristic.reasons);
    }

    // 4. Evidência de unidades distintas: teto abaixo da faixa de revisão.
    const divergences: string[] = [];
    if (unitConflict) divergences.push(`unit_number diverges (${inc.unit} != ${cand.unit})`);
    if (towerConflict) divergences.push(`tower diverges (${inc.tower} != ${cand.tower})`);
    if (matricula === "different") divergences.push("matriculas differ");
    if (divergences.length > 0 && score > DIVERGENT_IDENTITY_CAP) {
      score = DIVERGENT_IDENTITY_CAP;
      reasons.push(`Distinct-unit evidence: ${divergences.join("; ")}; capped at ${DIVERGENT_IDENTITY_CAP}`);
    } else if (divergences.length > 0) {
      reasons.push(`Distinct-unit evidence: ${divergences.join("; ")}`);
    }

    // 5. Sem confirmação da unidade, a heurística nunca chega a auto_matched.
    if (!unitConfirmed && score > UNCONFIRMED_UNIT_CAP) {
      score = UNCONFIRMED_UNIT_CAP;
      reasons.push(`Unit number not confirmed on both sides; capped at ${UNCONFIRMED_UNIT_CAP}`);
    }

    return { id: existing.id, score: round2(score), reasons };
  }

  private static heuristicScore(
    incoming: Unit,
    inc: IdentityView,
    existing: UnitMatchCandidate,
    cand: IdentityView,
  ): { score: number; unitConfirmed: boolean; reasons: string[] } {
    let score = 0;
    let unitConfirmed = false;
    const reasons: string[] = [];

    // Endereço normalizado igual — só conta com logradouro e número.
    if (inc.addressKey && cand.addressKey && inc.addressKey === cand.addressKey) {
      score += 0.5;
      reasons.push("Normalized address match (+0.50)");
      if (inc.unit && cand.unit && inc.unit === cand.unit) {
        score += 0.35;
        unitConfirmed = true;
        reasons.push("Unit number match (+0.35)");
      }
    }

    // Metragem privativa (tolerância de 2% / 5%).
    const incomingArea = positiveNumber(incoming.usable_area_m2);
    const existingArea = positiveNumber(existing.usable_area_m2);
    if (incomingArea && existingArea) {
      const areaPctDiff = Math.abs(incomingArea - existingArea) / existingArea;
      if (areaPctDiff <= 0.02) {
        score += 0.15;
        reasons.push("Usable area within 2% diff (+0.15)");
      } else if (areaPctDiff <= 0.05) {
        score += 0.08;
        reasons.push("Usable area within 5% diff (+0.08)");
      }
    }

    if (incoming.bedrooms != null && existing.bedrooms != null && incoming.bedrooms === existing.bedrooms) {
      score += 0.05;
      reasons.push("Bedrooms match (+0.05)");
    }
    if (incoming.parking_spaces != null && existing.parking_spaces != null && incoming.parking_spaces === existing.parking_spaces) {
      score += 0.05;
      reasons.push("Parking spaces match (+0.05)");
    }

    const incomingIptu = positiveNumber(incoming.iptu_annual?.amount);
    const existingIptu = positiveNumber(existing.iptu_annual_amount);
    if (incomingIptu && existingIptu && Math.abs(incomingIptu - existingIptu) / existingIptu <= 0.05) {
      score += 0.05;
      reasons.push("IPTU annual within 5% (+0.05)");
    }

    const incomingCondo = positiveNumber(incoming.condo_fee?.amount);
    const existingCondo = positiveNumber(existing.condo_fee_amount);
    if (incomingCondo && existingCondo && Math.abs(incomingCondo - existingCondo) / existingCondo <= 0.05) {
      score += 0.05;
      reasons.push("Condo fee within 5% (+0.05)");
    }

    // pHash: apenas hashes perceptuais válidos (16 hex) e informativos.
    const incomingHashes = validHashes((incoming as unknown as Record<string, unknown>)["media_checksums"]);
    const existingHashes = validHashes(existing.media_checksums);
    if (incomingHashes.length > 0 && existingHashes.length > 0) {
      const visualMatch = incomingHashes.some((h1) => existingHashes.some((h2) => isVisualMatch(h1, h2)));
      if (visualMatch) {
        score += 0.1;
        reasons.push("Visual media match via pHash (+0.10)");
      }
    }

    return { score, unitConfirmed, reasons };
  }

  private static decide(scored: ScoredCandidate[]): MatchResult {
    const ranked = [...scored].sort((a, b) => b.score - a.score);
    const top = ranked[0];
    if (!top || top.score < DEDUPE_REVIEW_THRESHOLD) {
      return {
        candidate_unit_id: null,
        confidence: top?.score ?? 0,
        review_state: "confirmed_unique",
        match_reasons: top?.reasons ?? [],
        alternative_candidate_ids: [],
      };
    }

    const rivals = ranked
      .slice(1)
      .filter((c) => c.id !== top.id && c.score >= DEDUPE_REVIEW_THRESHOLD && top.score - c.score < DEDUPE_AMBIGUITY_DELTA);
    const alternatives = [...new Set(rivals.map((c) => c.id))];

    if (alternatives.length > 0) {
      return {
        candidate_unit_id: top.id,
        confidence: Math.min(top.score, AMBIGUOUS_CAP),
        review_state: "needs_review",
        match_reasons: [
          ...top.reasons,
          `Ambiguous match: ${alternatives.length} other candidate(s) within ${DEDUPE_AMBIGUITY_DELTA} of the best score`,
        ],
        alternative_candidate_ids: alternatives,
      };
    }

    return {
      candidate_unit_id: top.id,
      confidence: top.score,
      review_state: top.score >= DEDUPE_AUTO_MATCH_THRESHOLD ? "auto_matched" : "needs_review",
      match_reasons: top.reasons,
      alternative_candidate_ids: [],
    };
  }
}
