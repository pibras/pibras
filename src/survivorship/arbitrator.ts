import { randomUUID } from "node:crypto";
import type { SourceSystem, TrustTier, RecordState } from "../../types/mbras.ts";
import { TRUST_TIERS } from "../../types/mbras.ts";
import { resolveFieldAuthority, isAuthorized, DEFAULT_AUTHORITY_MATRIX } from "./field-authority.ts";
import type { FieldAuthorityRule } from "./field-authority.ts";

/** Ação de revisão aplicada a um campo que não pôde ser gravado diretamente. */
export type ReviewFallbackAction = "pending_change" | "manual_approval";

export interface PendingChangeItem {
  id: string;
  entity_type: string;
  entity_id: string | null;
  proposed: Record<string, unknown>;
  current_snapshot: Record<string, unknown> | null;
  source_system: SourceSystem;
  trust_tier: TrustTier;
  ingestion_record_id: string | null;
  state: RecordState;
  conflict_reason: string | null;
  /** Ação mais restritiva entre os campos propostos (manual_approval > pending_change). */
  fallback_action: ReviewFallbackAction;
  /** Ação de revisão exigida por campo proposto. */
  field_fallback_actions: Record<string, ReviewFallbackAction>;
  created_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
}

export interface ArbitrationInput {
  entity_type: "property" | "unit" | "building" | "party";
  entity_id: string | null;
  current_data: Record<string, unknown> | null;
  current_trust_tier: TrustTier | null;
  /**
   * Proveniência por campo: tier da fonte que gravou o valor atual de cada
   * campo. É a base da Regra de Ouro para fontes autorizadas.
   */
  current_field_tiers?: Record<string, TrustTier> | null | undefined;
  /**
   * Escopo da Regra de Ouro para campos sem tier próprio:
   * - "field" (padrão): sem tier por campo, vale a autoridade da matriz;
   * - "record": usa current_trust_tier como tier do campo.
   */
  golden_rule_scope?: "field" | "record" | undefined;
  incoming_data: Record<string, unknown>;
  incoming_source: SourceSystem;
  incoming_trust_tier: TrustTier;
  ingestion_record_id?: string | null | undefined;
  field_authority_matrix?: FieldAuthorityRule[];
}

export interface ArbitrationResult {
  action: "direct_apply" | "create_pending_change" | "mixed" | "noop";
  applied_data: Record<string, unknown>;
  pending_change: PendingChangeItem | null;
  /** Campos bloqueados por never_overwrite (rastro auditável). */
  blocked_fields: string[];
  /** Campos ignorados (null de fonte não autoritativa). */
  ignored_fields: string[];
  reasons: string[];
}

const MAX_COMPARE_DEPTH = 64;

/**
 * Igualdade estrutural profunda, independente da ordem das chaves.
 * null e undefined são equivalentes (ausência de valor).
 */
function structurallyEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a == null && b == null;
  if (depth > MAX_COMPARE_DEPTH) return false;
  if (typeof a !== "object" || typeof b !== "object") {
    return typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b);
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => structurallyEqual(item, b[idx], depth + 1));
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] != null);
  const keysB = Object.keys(objB).filter((k) => objB[k] != null);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => structurallyEqual(objA[key], objB[key], depth + 1));
}

interface FieldDecision {
  outcome: "direct" | "pending" | "blocked" | "ignored";
  fallback: ReviewFallbackAction;
  reason: string;
}

export class SurvivorshipArbitrator {
  /**
   * Avalia a precedência e autoridade de dados entre a fonte externa e os dados canônicos existentes.
   * Regra de Ouro: Dados de fontes com menor autoridade (maior TrustTier) NUNCA sobrescrevem
   * dados proprietários sem gerar um PendingChange para revisão humana — inclusive
   * quando a fonte consta em authority_systems, se o valor atual do campo veio de
   * um tier melhor (current_field_tiers, ou current_trust_tier com golden_rule_scope "record").
   */
  public static arbitrate(input: ArbitrationInput): ArbitrationResult {
    const now = new Date().toISOString();

    // 1. Novo registro: se não há registro atual, aceita diretamente
    if (!input.current_data || !input.entity_id) {
      return {
        action: "direct_apply",
        applied_data: input.incoming_data,
        pending_change: null,
        blocked_fields: [],
        ignored_fields: [],
        reasons: ["New entity creation: directly applying incoming payload"],
      };
    }

    const currentData = input.current_data;

    // 2. Identificar campos com divergência (diff estrutural)
    const diffs: Array<[string, unknown]> = [];
    for (const [key, val] of Object.entries(input.incoming_data ?? {})) {
      if (val !== undefined && !structurallyEqual(val, currentData[key])) diffs.push([key, val]);
    }

    if (diffs.length === 0) {
      return {
        action: "noop",
        applied_data: currentData,
        pending_change: null,
        blocked_fields: [],
        ignored_fields: [],
        reasons: ["No field differences detected"],
      };
    }

    // 3. Field Authority Matrix: evaluate per-field authority
    const directFields: Record<string, unknown> = {};
    const pendingFields: Record<string, unknown> = {};
    const fieldFallbacks: Record<string, ReviewFallbackAction> = {};
    const blockedFields: string[] = [];
    const ignoredFields: string[] = [];
    const reasons: string[] = [];

    for (const [key, val] of diffs) {
      const decision = SurvivorshipArbitrator.decideField(input, key, val);
      reasons.push(decision.reason);
      if (decision.outcome === "direct") directFields[key] = val;
      else if (decision.outcome === "pending") {
        pendingFields[key] = val;
        fieldFallbacks[key] = decision.fallback;
      } else if (decision.outcome === "blocked") blockedFields.push(key);
      else ignoredFields.push(key);
    }

    // 4. Build result based on what ended up where
    const hasDirectFields = Object.keys(directFields).length > 0;
    const hasPendingFields = Object.keys(pendingFields).length > 0;

    let pendingChange: PendingChangeItem | null = null;
    if (hasPendingFields) {
      const fallbackAction: ReviewFallbackAction = Object.values(fieldFallbacks).includes("manual_approval")
        ? "manual_approval"
        : "pending_change";
      pendingChange = {
        id: randomUUID(),
        entity_type: input.entity_type,
        entity_id: input.entity_id,
        proposed: pendingFields,
        current_snapshot: currentData,
        source_system: input.incoming_source,
        trust_tier: input.incoming_trust_tier,
        ingestion_record_id: input.ingestion_record_id ?? null,
        state: "pending_review",
        conflict_reason: `Field-level authority: ${Object.keys(pendingFields).length} field(s) require review (${fallbackAction}). Source '${input.incoming_source}' (tier ${input.incoming_trust_tier}) lacks authority or is outranked.`,
        fallback_action: fallbackAction,
        field_fallback_actions: fieldFallbacks,
        created_at: now,
        reviewed_by: null,
        reviewed_at: null,
      };
    }

    const updatedData = { ...currentData, ...directFields };
    const common = { blocked_fields: blockedFields, ignored_fields: ignoredFields, reasons };

    if (hasDirectFields && hasPendingFields) {
      return { action: "mixed", applied_data: updatedData, pending_change: pendingChange, ...common };
    }
    if (hasDirectFields) {
      return { action: "direct_apply", applied_data: updatedData, pending_change: null, ...common };
    }
    if (hasPendingFields) {
      return { action: "create_pending_change", applied_data: currentData, pending_change: pendingChange, ...common };
    }
    return { action: "noop", applied_data: currentData, pending_change: null, ...common };
  }

  private static decideField(input: ArbitrationInput, key: string, val: unknown): FieldDecision {
    const matrix = input.field_authority_matrix ?? DEFAULT_AUTHORITY_MATRIX;
    const rule = resolveFieldAuthority(matrix, input.entity_type, key);
    const source = input.incoming_source;
    const incomingTier = input.incoming_trust_tier;
    const recordTier = input.current_trust_tier ?? TRUST_TIERS.spreadsheet_import;
    const fieldTier = input.current_field_tiers?.[key];

    if (!rule) {
      // Sem regra: precedência por tier (do campo, se conhecido; senão do registro).
      const effectiveTier = fieldTier ?? recordTier;
      if (incomingTier <= effectiveTier) {
        return { outcome: "direct", fallback: "pending_change", reason: `Field '${key}': no authority rule; trust tier ${incomingTier} <= ${effectiveTier}, applying directly.` };
      }
      if (val === null) {
        return { outcome: "ignored", fallback: "pending_change", reason: `Field '${key}': null from lower-trust source (tier ${incomingTier} > ${effectiveTier}) ignored; curated value kept.` };
      }
      return { outcome: "pending", fallback: "pending_change", reason: `Field '${key}': no authority rule; trust tier ${incomingTier} > ${effectiveTier}, routing to PendingChange.` };
    }

    if (isAuthorized(rule, source)) {
      const goldenTier = fieldTier ?? (input.golden_rule_scope === "record" ? recordTier : undefined);
      if (goldenTier === undefined || incomingTier <= goldenTier) {
        return { outcome: "direct", fallback: "pending_change", reason: `Field '${key}': source '${source}' is authorized (authority_systems: [${rule.authority_systems.join(", ")}]).` };
      }
      const fallback = SurvivorshipArbitrator.reviewFallback(rule);
      if (val === null) {
        return { outcome: "ignored", fallback, reason: `Field '${key}': null from outranked source ignored (tier ${incomingTier} > ${goldenTier}).` };
      }
      if (rule.fallback_action === "never_overwrite") {
        return { outcome: "blocked", fallback, reason: `Field '${key}': BLOCKED by Golden Rule. Source '${source}' (tier ${incomingTier}) is outranked by current value (tier ${goldenTier}).` };
      }
      return { outcome: "pending", fallback, reason: `Field '${key}': Golden Rule — authorized source '${source}' (tier ${incomingTier}) is outranked by current value (tier ${goldenTier}); routed to ${fallback}.` };
    }

    // Fonte NÃO autorizada
    if (rule.fallback_action === "never_overwrite") {
      return { outcome: "blocked", fallback: "manual_approval", reason: `Field '${key}': BLOCKED. Source '${source}' cannot modify (fallback: never_overwrite).` };
    }
    if (val === null) {
      return { outcome: "ignored", fallback: rule.fallback_action, reason: `Field '${key}': null from non-authoritative source '${source}' ignored; curated value kept.` };
    }
    return { outcome: "pending", fallback: rule.fallback_action, reason: `Field '${key}': routed to ${rule.fallback_action}. Source '${source}' lacks authority (authority_systems: [${rule.authority_systems.join(", ")}]).` };
  }

  private static reviewFallback(rule: FieldAuthorityRule): ReviewFallbackAction {
    return rule.fallback_action === "pending_change" ? "pending_change" : "manual_approval";
  }
}
