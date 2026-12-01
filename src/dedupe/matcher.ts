import type { Unit, DedupeReviewState } from "../../types/mbras.ts";
import {
  addressLocatorFromKey,
  buildUnitDedupeKey,
  buildNormalizedAddressKey,
  dedupeKeyWithoutNeighborhood,
  isMatchableDedupeKey,
  isSpecificAddressKey,
  normalizeUnitToken,
  parseMatricula,
  parseNormalizedAddressKey,
  parseUnitDedupeKey,
  resolveTowerToken,
  type AddressKeyParts,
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
  /** Hashes perceptuais (16 hex) das fotos associadas, para deduplicação visual. */
  media_phashes?: string[] | null | undefined;
  /**
   * Nome legado de `media_phashes`: o conteúdo sempre foi hash perceptual,
   * não checksum. Continua aceito; os dois campos são unidos.
   */
  media_checksums?: string[] | null | undefined;
}

/** Limiares normativos de docs/entity-resolution.md. */
export const DEDUPE_AUTO_MATCH_THRESHOLD = 0.95;
export const DEDUPE_REVIEW_THRESHOLD = 0.75;
/** Diferença máxima entre os dois melhores candidatos para declarar ambiguidade. */
export const DEDUPE_AMBIGUITY_DELTA = 0.05;
/**
 * Teto para matrícula igual sem cartório verificado nos dois lados e sem
 * corroboração por endereço ou unidade: o número só é único dentro de um
 * cartório (R4-01).
 */
export const UNVERIFIED_MATRICULA_CAP = 0.94;

/** Teto quando há evidência de unidades distintas: abaixo da faixa de revisão. */
const DIVERGENT_IDENTITY_CAP = 0.7;
/** Teto heurístico sem confirmação do número da unidade: no máximo revisão. */
const UNCONFIRMED_UNIT_CAP = 0.9;
/** Teto de confiança quando há ambiguidade: mantém o resultado fora de auto_matched. */
const AMBIGUOUS_CAP = 0.94;

interface IdentityView {
  matricula: ParsedMatricula | null;
  dedupeKey: string | null;
  /** Chave de endereço específica (com logradouro e número), ou null. */
  addressKey: string | null;
  /** Segmentos da chave de endereço, mesmo incompleta. */
  address: AddressKeyParts | null;
  /** "uf:cidade:logradouro:numero", sem bairro. */
  locator: string | null;
  /** Algum dado de endereço foi informado (mesmo malformado). */
  hasAddressInput: boolean;
  unit: string | null;
  tower: string | null;
}

interface ScoredCandidate {
  id: string;
  score: number;
  reasons: string[];
}

interface BaseScore {
  score: number;
  unitConfirmed: boolean;
  reasons: string[];
  /** Evidência de unidades distintas detectada pelo próprio sinal. */
  divergence?: string | undefined;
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
  const address = parseNormalizedAddressKey(params.address_key) ?? parseUnitDedupeKey(dedupeKey)?.address ?? null;
  return {
    matricula,
    dedupeKey,
    addressKey: isSpecificAddressKey(params.address_key) ? (params.address_key as string) : null,
    address,
    locator: isSpecificAddressKey(params.address_key) ? addressLocatorFromKey(params.address_key) : null,
    hasAddressInput: address !== null || (typeof params.address_key === "string" && params.address_key.trim().length > 0),
    unit: normalizeUnitToken(params.unit_number),
    tower: resolveTowerToken(params.tower, params.unit_number),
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
function localityConflict(a: AddressKeyParts | null, b: AddressKeyParts | null): boolean {
  if (!a || !b) return false;
  const stateConflict = a.state !== "" && b.state !== "" && a.state !== b.state;
  const cityConflict = a.city !== "" && b.city !== "" && a.city !== b.city;
  return stateConflict || cityConflict;
}

function hasStreetAndNumber(parts: AddressKeyParts | null): parts is AddressKeyParts {
  return parts !== null && parts.street !== "" && parts.number !== "";
}

/** Logradouro e número presentes nos dois lados e diferentes: prédios distintos. */
function streetNumberConflict(a: AddressKeyParts | null, b: AddressKeyParts | null): boolean {
  return hasStreetAndNumber(a) && hasStreetAndNumber(b) && (a.street !== b.street || a.number !== b.number);
}

/** Mesmo logradouro e mesmo número real (não "s/n") nos dois lados. */
function sameStreetAndNumber(a: AddressKeyParts | null, b: AddressKeyParts | null): boolean {
  return hasStreetAndNumber(a) && hasStreetAndNumber(b) && a.number !== "sn" && a.street === b.street && a.number === b.number;
}

function neighborhoodConflict(a: AddressKeyParts | null | undefined, b: AddressKeyParts | null | undefined): boolean {
  return Boolean(a && b && a.neighborhood !== "" && b.neighborhood !== "" && a.neighborhood !== b.neighborhood);
}

/**
 * Registro sem nenhuma chave de endereço, unidade ou torre: nada a corroborar
 * ou contradizer. Uma chave presente porém malformada NÃO conta como ausente.
 */
function isBareIdentity(view: IdentityView): boolean {
  return !view.hasAddressInput && view.unit === null && view.tower === null;
}

function validHashes(hashes: unknown): string[] {
  if (!Array.isArray(hashes)) return [];
  return hashes.filter((h): h is string => typeof h === "string" && /^[0-9a-f]{16}$/i.test(h));
}

/** Une `media_phashes` e o nome legado `media_checksums`, sem repetição. */
function perceptualHashes(record: Record<string, unknown>): string[] {
  return [...new Set([...validHashes(record["media_phashes"]), ...validHashes(record["media_checksums"])])];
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
   * - matrícula igual sem cartório verificado só chega a 1,0 com logradouro e
   *   número, ou unidade, iguais; com logradouro divergente cai a 0,70;
   * - auto_matched heurístico exige número de unidade confirmado, o que não
   *   ocorre quando só um lado informa a torre (coluna ou cláusula embutida);
   * - chaves degeneradas (sem logradouro/número/unidade) são ignoradas;
   * - o bairro é sinal fraco: uma fonte sem bairro ainda casa pela chave
   *   uf:cidade:logradouro:número;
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
    const sameLocality = !localityConflict(inc.address, cand.address);
    const addressConflict = !sameLocality || streetNumberConflict(inc.address, cand.address);
    const matricula = compareMatricula(inc.matricula, cand.matricula);

    const base = UnitMatcher.baseScore(incoming, inc, existing, cand, { matricula, sameLocality, addressConflict });
    let score = base.score;
    const reasons = [...base.reasons];

    // Evidência de unidades distintas: teto abaixo da faixa de revisão.
    const divergences: string[] = [];
    if (inc.unit !== null && cand.unit !== null && inc.unit !== cand.unit) {
      divergences.push(`unit_number diverges (${inc.unit} != ${cand.unit})`);
    }
    if (inc.tower !== null && cand.tower !== null && inc.tower !== cand.tower) {
      divergences.push(`tower diverges (${inc.tower} != ${cand.tower})`);
    }
    if (matricula === "different") divergences.push("matriculas differ");
    if (base.divergence) divergences.push(base.divergence);
    if (divergences.length > 0 && score > DIVERGENT_IDENTITY_CAP) {
      score = DIVERGENT_IDENTITY_CAP;
      reasons.push(`Distinct-unit evidence: ${divergences.join("; ")}; capped at ${DIVERGENT_IDENTITY_CAP}`);
    } else if (divergences.length > 0) {
      reasons.push(`Distinct-unit evidence: ${divergences.join("; ")}`);
    }

    // Sem confirmação da unidade, a heurística nunca chega a auto_matched.
    if (!base.unitConfirmed && score > UNCONFIRMED_UNIT_CAP) {
      score = UNCONFIRMED_UNIT_CAP;
      reasons.push(`Unit number not confirmed on both sides; capped at ${UNCONFIRMED_UNIT_CAP}`);
    }

    return { id: existing.id, score: round2(score), reasons };
  }

  private static baseScore(
    incoming: Unit,
    inc: IdentityView,
    existing: UnitMatchCandidate,
    cand: IdentityView,
    ctx: { matricula: MatriculaRelation; sameLocality: boolean; addressConflict: boolean },
  ): BaseScore {
    // 1. Matrícula idêntica (mesmo cartório, ou cartório não verificado com corroboração).
    if (ctx.matricula === "same" && ctx.sameLocality) return UnitMatcher.matriculaScore(inc, cand);

    // 2. Chave determinística idêntica e não degenerada (98%).
    if (inc.dedupeKey && cand.dedupeKey && inc.dedupeKey === cand.dedupeKey && !inc.dedupeKey.startsWith("mat:")) {
      return { score: 0.98, unitConfirmed: true, reasons: ["Exact deterministic dedupe_key match"] };
    }

    // 2b. Mesma chave sem o bairro, quando um lado o omite ou ambos concordam (R4-03).
    const incLoose = dedupeKeyWithoutNeighborhood(inc.dedupeKey);
    if (
      incLoose !== null &&
      incLoose === dedupeKeyWithoutNeighborhood(cand.dedupeKey) &&
      !neighborhoodConflict(parseUnitDedupeKey(inc.dedupeKey)?.address, parseUnitDedupeKey(cand.dedupeKey)?.address)
    ) {
      return { score: 0.98, unitConfirmed: true, reasons: ["Deterministic dedupe_key match ignoring neighborhood (omitted by one source)"] };
    }

    // 3. Heurística.
    return UnitMatcher.heuristicScore(incoming, inc, existing, cand, ctx.addressConflict);
  }

  /**
   * Matrícula igual. Com cartório verificado nos dois lados vale 1,0. Sem
   * cartório em algum lado (R4-01):
   * - logradouro/número divergentes: evidência de imóveis distintos (0,70);
   * - logradouro+número ou unidade iguais: corroborada (1,0);
   * - nenhum dado para comparar (registro só com matrícula): 1,0, por
   *   compatibilidade com o contrato legado da API de dedupe;
   * - caso contrário: teto de 0,94 (needs_review).
   */
  private static matriculaScore(inc: IdentityView, cand: IdentityView): BaseScore {
    if (inc.matricula?.registry && cand.matricula?.registry) {
      return { score: 1.0, unitConfirmed: true, reasons: ["Exact matricula match (same registry office)"] };
    }
    const note = "Exact matricula match (registry office unverified)";
    if (streetNumberConflict(inc.address, cand.address)) {
      return {
        score: DIVERGENT_IDENTITY_CAP,
        unitConfirmed: false,
        reasons: [note],
        divergence: "street/number diverge while the registry office is unverified",
      };
    }
    const sameStreet = sameStreetAndNumber(inc.address, cand.address);
    const sameUnit = inc.unit !== null && inc.unit === cand.unit;
    if (sameStreet || sameUnit) {
      const evidence = [sameStreet ? "street+number" : null, sameUnit ? "unit_number" : null].filter(Boolean).join(" and ");
      return { score: 1.0, unitConfirmed: true, reasons: [`${note}; corroborated by ${evidence}`] };
    }
    if (isBareIdentity(inc) || isBareIdentity(cand)) {
      return {
        score: 1.0,
        unitConfirmed: true,
        reasons: [`${note}; matricula-only record with no address or unit to corroborate or contradict`],
      };
    }
    return {
      score: UNVERIFIED_MATRICULA_CAP,
      unitConfirmed: true,
      reasons: [`${note}; no street+number or unit corroboration; capped at ${UNVERIFIED_MATRICULA_CAP}`],
    };
  }

  private static heuristicScore(
    incoming: Unit,
    inc: IdentityView,
    existing: UnitMatchCandidate,
    cand: IdentityView,
    addressConflict: boolean,
  ): BaseScore {
    let score = 0;
    let unitConfirmed = false;
    const reasons: string[] = [];

    // Endereço igual — só conta com logradouro e número. O bairro é sinal fraco.
    const exactAddress = inc.addressKey !== null && inc.addressKey === cand.addressKey;
    const locatorMatch = !exactAddress && inc.locator !== null && inc.locator === cand.locator;
    if (exactAddress || locatorMatch) {
      score += 0.5;
      reasons.push(exactAddress ? "Normalized address match (+0.50)" : "Address match on uf:city:street:number, neighborhood ignored (+0.50)");
      const conflictingNeighborhood = neighborhoodConflict(inc.address, cand.address);
      if (conflictingNeighborhood) reasons.push("Neighborhood differs between sources (weak signal); auto-match withheld");
      if (inc.unit && cand.unit && inc.unit === cand.unit) {
        score += 0.35;
        // Torre só de um lado (F4 N2): "Apto 71" pode ser o 71 de qualquer torre.
        const towerAsymmetric = (inc.tower === null) !== (cand.tower === null);
        unitConfirmed = !conflictingNeighborhood && !towerAsymmetric;
        reasons.push("Unit number match (+0.35)");
        if (towerAsymmetric) reasons.push("Tower informed on only one side; unit not confirmed");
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

    const visual = UnitMatcher.visualSignal(incoming, existing, addressConflict);
    score += visual.score;
    reasons.push(...visual.reasons);

    return { score, unitConfirmed, reasons };
  }

  /**
   * pHash: só hashes perceptuais válidos (16 hex) e informativos. A mesma foto
   * aparece em anúncios de imóveis diferentes (fachada, área comum), então o
   * bônus só vale quando os endereços não conflitam (R4-11).
   */
  private static visualSignal(incoming: Unit, existing: UnitMatchCandidate, addressConflict: boolean): { score: number; reasons: string[] } {
    const incomingHashes = perceptualHashes(incoming as unknown as Record<string, unknown>);
    const existingHashes = perceptualHashes(existing as unknown as Record<string, unknown>);
    if (incomingHashes.length === 0 || existingHashes.length === 0) return { score: 0, reasons: [] };
    const visualMatch = incomingHashes.some((h1) => existingHashes.some((h2) => isVisualMatch(h1, h2)));
    if (!visualMatch) return { score: 0, reasons: [] };
    if (addressConflict) return { score: 0, reasons: ["Visual media match via pHash ignored: addresses conflict"] };
    return { score: 0.1, reasons: ["Visual media match via pHash (+0.10)"] };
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
