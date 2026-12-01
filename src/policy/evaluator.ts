import type {
  Address,
  ChannelType,
  ExposureLevel,
  ExposurePolicy,
  ExposurePolicyRule,
  MediaAsset,
  PolicyAction,
  PolicyDecision,
  Property,
  Unit,
} from "../../types/mbras.ts";
import { createSensitiveReadAuditEvent, type SensitiveReadAuditEvent } from "../privacy/dsar-service.ts";

/* ------------------------------------------------------------------ *
 * Contrato público
 * ------------------------------------------------------------------ */

/**
 * Perfil do canal `crm`. `"governed"` trata o CRM como destino externo (o Twenty
 * é SaaS fora do hub, `docs/privacy-operations.md` §5.1): canais declarados,
 * approval gate, piso de campos, conjuntos públicos, máscara por nível e filtro
 * de mídia. Ausente = `"internal"`, por compatibilidade com leituras internas.
 */
export type CrmProfile = "internal" | "governed";

/** Exibição do Listing. `hidden` em preço é aceito e tratado como `on_request`. */
export type ListingPriceDisplay = "visible" | "on_request" | "hidden";
export type ListingAddressDisplay = "full" | "approximate" | "hidden";

/** Campos do Listing que restringem a projeção (o `property_public` do DDL usa os mesmos). */
export interface ListingDisplayInput {
  price_display?: ListingPriceDisplay | null | undefined;
  address_display?: ListingAddressDisplay | null | undefined;
  /** Só endurece: vale o mais restritivo entre o Listing e a política. */
  exposure_level?: ExposureLevel | null | undefined;
}

/** Exibição efetiva após política, Listing e piso público. */
export interface ProjectedDisplay {
  price_display: "visible" | "on_request";
  address_display: "full" | "approximate" | "hidden";
}

export interface PolicyEvaluationContext {
  action: PolicyAction;
  channel_type: ChannelType;
  caller_role: string; // e.g. "public_website", "external_portal", "internal_broker", "director"
  /**
   * Campo avaliado (ex.: `address.number`, `owner.tax_id`). Ausente = avaliação
   * da entidade inteira, usada pela projeção.
   */
  field?: string | undefined;
  /**
   * Fatos do chamador usados por `rule.conditions` (ex.: `broker_is_assigned`).
   * Uma condição só é satisfeita quando o fato existe aqui com valor primitivo
   * estritamente igual; chave ausente ou desconhecida conta como `false`.
   */
  conditions?: Readonly<Record<string, unknown>> | undefined;
  crm_profile?: CrmProfile | undefined;
  /** Ator gravado na auditoria de leitura sensível; ausente = `caller_role`. */
  actor?: string | undefined;
  /** Entidade lida (auditoria de `evaluate` por campo); ausente = `policy.resource_id`. */
  entity_id?: string | undefined;
}

export interface EvaluationResult {
  decision: PolicyDecision;
  /** Código estruturado e auditável da decisão (`docs/exposure-policy.md`, regra 12). */
  reason_code: string;
  /** Regras que determinaram a decisão; regras sem `id` recebem `rules[<índice>]`. */
  applied_rule_ids: string[];
  /** Texto livre mantido por compatibilidade; use `reason_code` para automação. */
  reasons: string[];
  masked_fields: string[];
  denied_fields: string[];
  /**
   * Campos liberados por regras `allow` com `fields`. Vazio = nenhuma allowlist
   * declarada: canais internos recebem o registro inteiro e canais externos
   * recebem apenas o conjunto público mínimo.
   */
  allowed_fields: string[];
  /**
   * Leituras autorizadas de campos sensíveis quando a política audita leituras
   * (`audit_sensitive_reads`). Ausente = nenhuma leitura sensível a registrar.
   */
  audit_events?: SensitiveReadAuditEvent[] | undefined;
}

export type PolicyEvaluationResult = EvaluationResult;

export type ProjectedMediaAsset = Omit<MediaAsset, "storage_key" | "checksum" | "provenance" | "audit"> &
  Partial<Pick<MediaAsset, "storage_key" | "checksum" | "provenance" | "audit">>;

export interface ProjectedPropertyPayload {
  property: Partial<Property>;
  unit: Partial<Unit> | null;
  media_assets: ProjectedMediaAsset[];
  evaluation: EvaluationResult;
  display?: ProjectedDisplay | undefined;
  /** Leituras sensíveis efetivamente projetadas (sem valores), quando auditadas. */
  audit_events?: SensitiveReadAuditEvent[] | undefined;
}

export interface ApprovalRecord {
  approved_by: string | null;
  approved_at: string | null;
  approval_scope: string | null;
}

/** Códigos emitidos pelo próprio avaliador; regras trazem os seus em `reason_code`. */
export const POLICY_REASON_CODES = {
  defaultDecision: "default_decision",
  channelNotAllowed: "channel_not_allowed",
  channelsUndeclared: "allowed_channels_undeclared",
  actionRequiresApproval: "action_requires_approval",
  exposureLevelMask: "exposure_level_mask",
  sensitiveFieldFloor: "sensitive_field_external_floor",
  approvalRecordMissing: "approval_record_missing",
  approvalRecordInvalid: "approval_record_invalid",
  approvalScopeMismatch: "approval_scope_mismatch",
  ruleAllow: "rule_allow",
  ruleDeny: "rule_deny",
  listingDisplayMask: "listing_display_mask",
} as const;

/**
 * Canal tratado como interno por padrão. O `crm` só é interno no perfil
 * `"internal"`; com `crm_profile: "governed"` recebe máscara, gate e piso.
 */
export const INTERNAL_CHANNELS: ReadonlySet<ChannelType> = new Set<ChannelType>(["crm"]);

export function isExternalChannel(channel: ChannelType, crmProfile?: CrmProfile): boolean {
  return !INTERNAL_CHANNELS.has(channel) || crmProfile === "governed";
}

/**
 * Piso de privacidade: estes campos nunca saem por canal externo, mesmo que uma
 * regra `allow` os liste. Cobre PII, dados comerciais internos e chaves de
 * dedupe que embutem rua e número.
 */
export const NEVER_EXTERNAL_FIELDS: ReadonlySet<string> = new Set([
  "min_accepted_price",
  "owners",
  "owner",
  "brokers",
  "primary_broker_id",
  "intelligence",
  "provenance",
  "audit",
  "matricula",
  "dedupe_key",
  "normalized_address_key",
  "area_signature",
  "duplicate_of_unit_id",
  "dedupe_confidence",
  "dedupe_review_state",
  "commission_rate",
  "internal_notes",
]);

/* ------------------------------------------------------------------ *
 * Conjuntos públicos mínimos (allowlist vazia em canal externo)
 * ------------------------------------------------------------------ */

const PUBLIC_PROPERTY_FIELDS: readonly string[] = [
  "id", "code", "transaction_type", "property_status", "availability",
  "asking_price", "rent_price", "exclusive", "headline", "summary", "published",
];

const PUBLIC_ADDRESS_FIELDS: readonly string[] = [
  "street", "number", "complement", "neighborhood_id", "neighborhood_raw", "city",
  "state", "postal_code", "country", "latitude", "longitude", "geo_precision", "formatted",
];

const PUBLIC_UNIT_FIELDS: readonly string[] = [
  "id", "property_type", "unit_number", "tower", "floor", "usable_area_m2",
  "total_area_m2", "lot_area_m2", "bedrooms", "suites", "bathrooms", "parking_spaces",
  "sun_orientation", "view_type", "ceiling_height_m", "features", "condo_fee", "iptu_annual",
  ...PUBLIC_ADDRESS_FIELDS.map((field) => `address.${field}`),
];

const INTERNAL_MEDIA_FIELDS = ["storage_key", "checksum", "provenance", "audit"] as const;

/* ------------------------------------------------------------------ *
 * Máscara por nível de exposição
 * ------------------------------------------------------------------ */

type MaskLevel = "none" | "restricted" | "confidential";

const RESTRICTED_MASK: readonly string[] = [
  "address.number", "address.complement", "address.postal_code",
  "address.latitude", "address.longitude", "address.formatted", "unit_number", "tower",
];

const MASKED_FIELDS_BY_LEVEL: Readonly<Record<MaskLevel, readonly string[]>> = {
  none: [],
  restricted: RESTRICTED_MASK,
  confidential: [...RESTRICTED_MASK, "address.street", "floor", "asking_price", "rent_price"],
};

function maskLevelFor(level: ExposureLevel, decision: PolicyDecision, external: boolean): MaskLevel {
  if (external && (level === "confidential" || level === "off_market")) return "confidential";
  if (external && level === "restricted") return "restricted";
  return decision === "mask" ? "restricted" : "none";
}

function requiresOwnerApproval(level: ExposureLevel): boolean {
  return level === "confidential" || level === "off_market";
}

/**
 * Precisão do endereço emitido, da mais à menos precisa. `coarse` só reduz as
 * coordenadas a 2 casas (piso do nível `public`, como no `property_public`).
 */
type AddressMask = "exact" | "coarse" | "approximate" | "street_hidden" | "hidden";
const ADDRESS_MASK_ORDER: readonly AddressMask[] = ["exact", "coarse", "approximate", "street_hidden", "hidden"];
const LEVEL_ADDRESS_MASK: Readonly<Record<MaskLevel, AddressMask>> = {
  none: "exact",
  restricted: "approximate",
  confidential: "street_hidden",
};
const STREET_HIDDEN_FIELDS: readonly string[] = [...RESTRICTED_MASK, "address.street", "floor"];
/** Campos reportados em `masked_fields` quando o Listing reduz o endereço. */
const ADDRESS_MASK_FIELDS: Readonly<Record<AddressMask, readonly string[]>> = {
  exact: [],
  coarse: [],
  approximate: RESTRICTED_MASK,
  street_hidden: STREET_HIDDEN_FIELDS,
  hidden: [...STREET_HIDDEN_FIELDS, "address.neighborhood_raw", "address.neighborhood_id", "address.city", "address.state"],
};
const UNIT_FIELDS_BY_ADDRESS_MASK: Readonly<Record<AddressMask, readonly string[]>> = {
  exact: [],
  coarse: [],
  approximate: ["unit_number", "tower", "building_name"],
  street_hidden: ["unit_number", "tower", "floor", "building_name"],
  hidden: ["unit_number", "tower", "floor", "building_name"],
};
const PRICE_FIELDS: readonly string[] = ["asking_price", "rent_price"];
const EXPOSURE_RANK: Readonly<Record<ExposureLevel, number>> = { public: 0, restricted: 1, confidential: 2, off_market: 3 };

function stricterMask(a: AddressMask, b: AddressMask): AddressMask {
  return ADDRESS_MASK_ORDER.indexOf(a) >= ADDRESS_MASK_ORDER.indexOf(b) ? a : b;
}

/** Valor desconhecido no Listing falha fechado (oculto). */
function listingAddressMask(listing: ListingDisplayInput | null | undefined): AddressMask {
  const display = listing?.address_display;
  if (display === undefined || display === null || display === "full") return "exact";
  return display === "approximate" ? "approximate" : "hidden";
}

function listingHidesPrice(listing: ListingDisplayInput | null | undefined): boolean {
  const display = listing?.price_display;
  return display !== undefined && display !== null && display !== "visible";
}

/** O Listing só endurece a política; nível desconhecido conta como `off_market`. */
function effectivePolicy(policy: ExposurePolicy, listing: ListingDisplayInput | null | undefined): ExposurePolicy {
  const level = listing?.exposure_level;
  if (level === undefined || level === null) return policy;
  const rank = Object.hasOwn(EXPOSURE_RANK, level) ? EXPOSURE_RANK[level] : EXPOSURE_RANK.off_market;
  const current = EXPOSURE_RANK[policy.exposure_level] ?? EXPOSURE_RANK.off_market;
  if (rank <= current) return policy;
  return { ...policy, exposure_level: Object.hasOwn(EXPOSURE_RANK, level) ? level : "off_market" };
}

function resolveAddressMask(
  level: MaskLevel,
  external: boolean,
  exposure: ExposureLevel,
  listing: ListingDisplayInput | null | undefined,
): AddressMask {
  const byLevel = LEVEL_ADDRESS_MASK[level];
  if (!external) return byLevel;
  const withListing = stricterMask(byLevel, listingAddressMask(listing));
  // Coordenada exata só sai com `address_display: "full"` explícito.
  return exposure === "public" && listing?.address_display !== "full" ? stricterMask(withListing, "coarse") : withListing;
}

/* ------------------------------------------------------------------ *
 * Resolução de regras
 * ------------------------------------------------------------------ */

const DECISION_SEVERITY: Readonly<Record<PolicyDecision, number>> = {
  allow: 0,
  mask: 1,
  needs_approval: 2,
  deny: 3,
};

interface Verdict {
  decision: PolicyDecision;
  reason_code: string;
  applied_rule_ids: string[];
  reasons: string[];
}

interface IndexedRule {
  rule: ExposurePolicyRule;
  id: string;
  priority: number;
  effect: PolicyDecision;
  fields: string[];
}

interface RuleFacts {
  action: PolicyAction;
  caller_role: string;
  conditions: Readonly<Record<string, unknown>> | undefined;
}

function isPolicyDecision(value: unknown): value is PolicyDecision {
  return typeof value === "string" && Object.hasOwn(DECISION_SEVERITY, value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrimitive(value: unknown): boolean {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

/** Regra 4: `fields` vazio cobre tudo; senão match exato ou por prefixo com ponto. */
function fieldCovers(ruleField: string, requested: string): boolean {
  return ruleField === "*" || ruleField === requested || requested.startsWith(`${ruleField}.`);
}

/**
 * Regra 6, fail-closed:
 * - Para regras permissivas (`allow` / `mask`), toda condição precisa estar
 *   presente nos fatos com valor primitivo estritamente igual.
 * - Para regras restritivas (`deny` / `needs_approval`), uma condição com
 *   chave desconhecida/ausente dos fatos ou valor não primitivo falha fechado
 *   (ativa a restrição) para que `default_decision: "allow"` nunca vaze dados
 *   por condição não suportada.
 */
function conditionsSatisfied(
  conditions: unknown,
  facts: RuleFacts["conditions"],
  effect: PolicyDecision,
): boolean {
  if (conditions === undefined || conditions === null) return true;
  const restrictive = effect === "deny" || effect === "needs_approval";
  if (!isPlainObject(conditions)) return restrictive;
  return Object.entries(conditions).every(([key, expected]) => {
    if (!isPrimitive(expected)) return restrictive;
    if (facts === undefined || !Object.hasOwn(facts, key)) return restrictive;
    return facts[key] === expected;
  });
}

function indexRules(policy: ExposurePolicy): IndexedRule[] {
  const rules: unknown[] = Array.isArray(policy.rules) ? policy.rules : [];
  return rules.filter(isPlainObject).map((raw, index) => {
    const rule = raw as ExposurePolicyRule;
    return {
      rule,
      id: typeof rule.id === "string" && rule.id !== "" ? rule.id : `rules[${index}]`,
      priority: Number.isInteger(rule.priority) ? rule.priority : 0,
      // Efeito desconhecido nunca concede acesso.
      effect: isPolicyDecision(rule.effect) ? rule.effect : "deny",
      fields: stringList(rule.fields),
    };
  });
}

function ruleApplies(entry: IndexedRule, facts: RuleFacts, field?: string): boolean {
  const actions = stringList(entry.rule.actions);
  if (!actions.includes(facts.action) && !actions.includes("*")) return false;
  const roles = stringList(entry.rule.roles);
  if (roles.length > 0 && !roles.includes(facts.caller_role) && !roles.includes("*")) return false;
  if (field !== undefined && entry.fields.length > 0 && !entry.fields.some((f) => fieldCovers(f, field))) {
    return false;
  }
  return conditionsSatisfied(entry.rule.conditions, facts.conditions, entry.effect);
}

function describeRule(entry: IndexedRule, action: PolicyAction): string {
  const verb = entry.effect === "allow" ? "ALLOWED" : entry.effect === "deny" ? "DENIED" : entry.effect.toUpperCase();
  return `Rule '${entry.id}' ${verb} action '${action}'`;
}

/** Regras 7 e 8: maior prioridade vence; no empate, a decisão mais severa. */
function resolveBand(matches: IndexedRule[], action: PolicyAction): Verdict | null {
  if (matches.length === 0) return null;
  const top = Math.max(...matches.map((entry) => entry.priority));
  const band = matches.filter((entry) => entry.priority === top);
  const effect = band.reduce<PolicyDecision>(
    (worst, entry) => (DECISION_SEVERITY[entry.effect] > DECISION_SEVERITY[worst] ? entry.effect : worst),
    "allow",
  );
  const winners = band.filter((entry) => entry.effect === effect);
  const fallback = effect === "allow" ? POLICY_REASON_CODES.ruleAllow : POLICY_REASON_CODES.ruleDeny;
  const declared = winners[0]?.rule.reason_code;
  return {
    decision: effect,
    reason_code: typeof declared === "string" && declared !== "" ? declared : fallback,
    applied_rule_ids: winners.map((entry) => entry.id),
    reasons: winners.map((entry) => describeRule(entry, action)),
  };
}

/** Regra 9: sem regra aplicável vale `default_decision` (default-deny). */
function defaultVerdict(policy: ExposurePolicy): Verdict {
  const decision = isPolicyDecision(policy.default_decision) ? policy.default_decision : "deny";
  return {
    decision,
    reason_code: POLICY_REASON_CODES.defaultDecision,
    applied_rule_ids: [],
    reasons: [`No rule matched; default_decision '${decision}' applies`],
  };
}

function strongest(verdicts: Verdict[]): Verdict {
  const [first, ...rest] = verdicts;
  if (!first) throw new Error("strongest() requires at least one verdict");
  const winner = rest.reduce(
    (best, next) => (DECISION_SEVERITY[next.decision] > DECISION_SEVERITY[best.decision] ? next : best),
    first,
  );
  return {
    ...winner,
    applied_rule_ids: [...new Set(verdicts.flatMap((v) => v.applied_rule_ids))],
    reasons: verdicts.flatMap((v) => v.reasons),
  };
}

function denyResult(reason_code: string, reasons: string[]): EvaluationResult {
  return {
    decision: "deny",
    reason_code,
    applied_rule_ids: [],
    reasons,
    masked_fields: [],
    denied_fields: ["*"],
    allowed_fields: [],
  };
}

function channelDenial(policy: ExposurePolicy, channel: ChannelType, external: boolean): EvaluationResult | null {
  const allowed = stringList(policy.allowed_channels);
  if (allowed.length > 0) {
    if (allowed.includes(channel) || allowed.includes("*")) return null;
    return denyResult(POLICY_REASON_CODES.channelNotAllowed, [
      `Channel '${channel}' is not in policy allowed_channels: [${allowed.join(", ")}]`,
    ]);
  }
  // Sem canais declarados, só a exposição explicitamente pública sai do hub.
  if (!external || policy.exposure_level === "public") return null;
  return denyResult(POLICY_REASON_CODES.channelsUndeclared, [
    `Policy declares no allowed_channels; external channel '${channel}' is denied for exposure level '${policy.exposure_level}'`,
  ]);
}

interface EntityOutcome {
  verdict: Verdict;
  allowed_fields: string[];
  denied_fields: string[];
}

/**
 * Avaliação da entidade inteira. Regras sem `fields` decidem a entidade; regras
 * com `fields` decidem campo a campo pela mesma resolução de prioridade, de modo
 * que um allow de campo com prioridade maior vence um deny genérico menor.
 */
function evaluateEntityRules(policy: ExposurePolicy, facts: RuleFacts): EntityOutcome {
  const matched = indexRules(policy).filter((entry) => ruleApplies(entry, facts));
  const scoped = matched.filter((entry) => entry.fields.length > 0);
  const resolveField = (field: string) =>
    resolveBand(matched.filter((entry) => entry.fields.length === 0 || entry.fields.some((f) => fieldCovers(f, field))), facts.action);

  const fieldVerdicts: Verdict[] = [];
  const allowed: string[] = [];
  const denied: string[] = [];
  for (const entry of scoped) {
    for (const field of entry.fields) {
      const verdict = resolveField(field);
      if (!verdict) continue;
      if (entry.effect === "allow" && verdict.decision === "allow") {
        allowed.push(field);
        fieldVerdicts.push(verdict);
      } else if (entry.effect === "deny" && verdict.decision === "deny") {
        denied.push(field);
        fieldVerdicts.push(verdict);
      }
    }
  }

  const wildcard = resolveBand(matched.filter((entry) => entry.fields.length === 0), facts.action);
  const fieldAllow = fieldVerdicts.find((v) => v.decision === "allow");
  let verdict: Verdict;
  if (wildcard && (wildcard.decision !== "deny" || !fieldAllow)) {
    verdict = wildcard;
  } else if (fieldAllow) {
    verdict = { ...fieldAllow, reasons: fieldVerdicts.flatMap((v) => v.reasons) };
  } else {
    verdict = defaultVerdict(policy);
  }
  return {
    verdict: { ...verdict, applied_rule_ids: [...new Set([...verdict.applied_rule_ids, ...fieldVerdicts.flatMap((v) => v.applied_rule_ids)])] },
    allowed_fields: [...new Set(allowed)],
    denied_fields: verdict.decision === "deny" ? ["*"] : [...new Set(denied)],
  };
}

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

function isPublishable(decision: PolicyDecision): boolean {
  return decision === "allow" || decision === "mask";
}

/* ------------------------------------------------------------------ *
 * Approval gate
 * ------------------------------------------------------------------ */

const APPROVAL_CLOCK_SKEW_MS = 5 * 60 * 1000;

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function scopeCoversChannel(scope: string, channel: ChannelType): boolean {
  const normalized = scope.trim().toLowerCase();
  return (
    normalized === "*" ||
    normalized === "all_channels" ||
    normalized === channel ||
    normalized.startsWith(`${channel}_`) ||
    normalized.startsWith(`${channel}:`)
  );
}

function approvalFailure(
  approval: ApprovalRecord | null | undefined,
  channel: ChannelType,
): { code: string; detail: string } | null {
  if (!approval || !nonEmpty(approval.approved_by) || !nonEmpty(approval.approved_at)) {
    return { code: POLICY_REASON_CODES.approvalRecordMissing, detail: "No valid approval_record provided." };
  }
  const approvedAt = Date.parse(approval.approved_at);
  if (Number.isNaN(approvedAt) || approvedAt > Date.now() + APPROVAL_CLOCK_SKEW_MS) {
    return { code: POLICY_REASON_CODES.approvalRecordInvalid, detail: "approval_record.approved_at is not a valid past timestamp." };
  }
  if (nonEmpty(approval.approval_scope) && !scopeCoversChannel(approval.approval_scope, channel)) {
    return { code: POLICY_REASON_CODES.approvalScopeMismatch, detail: `approval_scope does not cover channel '${channel}'.` };
  }
  return null;
}

function approvalGate(
  policy: ExposurePolicy,
  channel: ChannelType,
  external: boolean,
  approval: ApprovalRecord | null | undefined,
): EvaluationResult | null {
  if (!requiresOwnerApproval(policy.exposure_level) || !external) return null;
  const failure = approvalFailure(approval, channel);
  if (!failure) return null;
  return denyResult(failure.code, [
    `Ultra-luxury gate: confidential/off_market property requires explicit owner authorization for external channel '${channel}'. ${failure.detail}`,
  ]);
}

/* ------------------------------------------------------------------ *
 * Projeção
 * ------------------------------------------------------------------ */

type FieldSpec = Map<string, Set<string> | null>;

function specFromPaths(paths: Iterable<string>): FieldSpec {
  const spec: FieldSpec = new Map();
  for (const path of paths) {
    const [head, ...rest] = path.split(".");
    if (!head) continue;
    if (rest.length === 0) {
      spec.set(head, null);
      continue;
    }
    const current = spec.get(head);
    if (current === null) continue;
    spec.set(head, new Set([...(current ?? []), rest.join(".")]));
  }
  return spec;
}

/**
 * Canal externo recebe a interseção da allowlist com o conjunto público da
 * entidade (R3-09): uma regra `allow` não libera `external_ids`,
 * `exclusivity_until`, `last_price_change_at` nem o piso sensível.
 */
function projectionSpec(defaults: readonly string[], allowedFields: string[], external: boolean): FieldSpec | null {
  if (allowedFields.length === 0 && !external) return null;
  const requested = specFromPaths(allowedFields.length > 0 ? [...allowedFields, "id"] : defaults);
  if (!external) return requested;
  const publicHeads = new Set(defaults.map((path) => path.split(".")[0]));
  const spec: FieldSpec = new Map(
    [...requested].filter(([key]) => publicHeads.has(key) && !NEVER_EXTERNAL_FIELDS.has(key)),
  );
  const address = spec.get("address");
  if (address === undefined) return spec;
  const fields = address === null ? PUBLIC_ADDRESS_FIELDS : [...address];
  return new Map([...spec, ["address", new Set(fields.filter((field) => PUBLIC_ADDRESS_FIELDS.includes(field)))]]);
}

function pickFields<T extends object>(entity: T, spec: FieldSpec | null): Partial<T> {
  const source = entity as Record<string, unknown>;
  if (spec === null) return structuredClone({ ...source }) as Partial<T>;
  const out: Record<string, unknown> = {};
  for (const [key, nested] of spec) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (nested === null) {
      out[key] = value;
    } else if (isPlainObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).filter(([k]) => nested.has(k)));
    }
  }
  return structuredClone(out) as Partial<T>;
}

function omitKeys<T extends object>(entity: T, keys: readonly string[]): T {
  return Object.fromEntries(Object.entries(entity).filter(([key]) => !keys.includes(key))) as T;
}

function roundCoordinate(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

function formatMaskedAddress(address: Partial<Address>): string | null {
  const locality = [address.city, address.state].filter(nonEmpty).join(" - ");
  const parts = [address.street, address.neighborhood_raw, locality].filter(nonEmpty);
  return parts.length > 0 ? parts.join(", ") : null;
}

function coarsenCoordinates(address: Address): Address {
  if (address.latitude == null && address.longitude == null) return address;
  const latitude = roundCoordinate(address.latitude);
  const longitude = roundCoordinate(address.longitude);
  const precision = latitude !== null && longitude !== null ? { geo_precision: "approximate" as const } : {};
  return { ...address, latitude, longitude, ...precision };
}

function maskAddress(address: Address, mask: AddressMask): Address {
  if (mask === "exact") return address;
  const coarse = coarsenCoordinates(address);
  if (mask === "coarse") return coarse;
  // `building_name` pode chegar em entradas não tipadas e revela o endereço exato.
  const base = omitKeys({ ...coarse, number: null, complement: null, postal_code: null }, ["building_name"]);
  if (mask === "approximate") return { ...base, formatted: formatMaskedAddress(base) };
  const streetHidden: Address = { ...base, street: null, latitude: null, longitude: null, geo_precision: "none" };
  if (mask === "street_hidden") return { ...streetHidden, formatted: formatMaskedAddress(streetHidden) };
  // `hidden` segue o `property_public`: sem geografia alguma.
  return { ...streetHidden, neighborhood_raw: null, neighborhood_id: null, city: null, state: null, formatted: null };
}

function applyDeniedFields<T extends object>(entity: T, denied: string[]): T {
  const result = omitKeys(entity, denied.filter((path) => !path.includes(".")));
  const address = (result as Record<string, unknown>)["address"];
  const addressFields = denied.filter((path) => path.startsWith("address.")).map((path) => path.slice("address.".length));
  if (!isPlainObject(address) || addressFields.length === 0) return result;
  const cleared = Object.fromEntries(addressFields.map((field) => [field, null]));
  return { ...result, address: { ...address, ...cleared } };
}

function maskUnit(unit: Partial<Unit>, mask: AddressMask): Partial<Unit> {
  if (mask === "exact") return unit;
  const masked = omitKeys(unit, UNIT_FIELDS_BY_ADDRESS_MASK[mask]);
  return unit.address ? { ...masked, address: maskAddress(unit.address, mask) } : masked;
}

/** TLDs reservados (RFC 2606/6761): nunca resolvem para um CDN público. */
const RESERVED_MEDIA_TLDS: readonly string[] = ["invalid", "localhost", "test", "example"];

function isPublicMediaUrl(url: unknown): boolean {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    return parsed.protocol === "https:" && host !== "" &&
      !RESERVED_MEDIA_TLDS.some((tld) => host === tld || host.endsWith(`.${tld}`));
  } catch {
    return false;
  }
}

/** Com `audit` presente, só o estado `active` é distribuível (rascunho do uploader fica de fora). */
function isActiveAsset(asset: MediaAsset): boolean {
  const audit: unknown = (asset as { audit?: unknown }).audit;
  return audit === undefined || audit === null || (isPlainObject(audit) && audit["record_state"] === "active");
}

/** Canal externo só recebe mídia ativa, pública, com direito comprovado, via https e sem documentos. */
function filterMedia(media: MediaAsset[], external: boolean): ProjectedMediaAsset[] {
  const active = (Array.isArray(media) ? media : []).filter(isActiveAsset);
  if (!external) return structuredClone(active);
  return active
    .filter(
      (asset) =>
        asset.visibility === "public" &&
        (asset.media_rights === "owned" || asset.media_rights === "licensed") &&
        asset.media_type !== "document" &&
        isPublicMediaUrl(asset.url),
    )
    .map((asset) => structuredClone(omitKeys(asset, INTERNAL_MEDIA_FIELDS)) as ProjectedMediaAsset);
}

/* ------------------------------------------------------------------ *
 * Auditoria de leitura sensível (R3-05)
 * ------------------------------------------------------------------ */

const PERSONAL_LEAF_FIELDS: ReadonlySet<string> = new Set(["tax_id", "email", "phone", "whatsapp", "legal_name"]);
const READ_ACTIONS: ReadonlySet<PolicyAction> = new Set<PolicyAction>(["read", "export"]);

function isSensitiveField(path: string): boolean {
  const segments = path.split(".");
  return (
    NEVER_EXTERNAL_FIELDS.has(segments[0] ?? "") ||
    RESTRICTED_MASK.some((masked) => overlaps(masked, path)) ||
    PERSONAL_LEAF_FIELDS.has(segments.at(-1) ?? "")
  );
}

interface SensitiveRead {
  entity_type: string;
  entity_id: string;
  field: string;
}

function hasValue(value: unknown): boolean {
  return value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0);
}

/** Campos sensíveis com valor presente na entidade projetada (nunca o valor em si). */
function sensitiveReadsOf(entityType: string, entity: object | null): SensitiveRead[] {
  if (!entity) return [];
  const record = entity as Record<string, unknown>;
  const entityId = nonEmpty(record["id"]) ? record["id"] : `${entityType}:unidentified`;
  return Object.entries(record).flatMap(([key, value]) => {
    const paths = key === "address" && isPlainObject(value)
      ? Object.entries(value).filter(([, nested]) => hasValue(nested)).map(([nested]) => `address.${nested}`)
      : hasValue(value) ? [key] : [];
    return paths.filter(isSensitiveField).map((field) => ({ entity_type: entityType, entity_id: entityId, field }));
  });
}

/** Delegado a `createSensitiveReadAuditEvent`: só `audit_sensitive_reads === false` desliga (DDL `DEFAULT true`). */
function auditReads(policy: ExposurePolicy, context: PolicyEvaluationContext, reads: SensitiveRead[]): SensitiveReadAuditEvent[] {
  if (reads.length === 0) return [];
  const actor = nonEmpty(context.actor) ? context.actor : nonEmpty(context.caller_role) ? context.caller_role : "unknown_caller";
  return reads.flatMap((read) => {
    const event = createSensitiveReadAuditEvent({ policy, ...read, actor });
    return event ? [event] : [];
  });
}

function fieldReads(policy: ExposurePolicy, context: PolicyEvaluationContext, decision: PolicyDecision): SensitiveRead[] {
  const field = context.field;
  if (field === undefined || !isPublishable(decision) || !READ_ACTIONS.has(context.action) || !isSensitiveField(field)) return [];
  const entityId = nonEmpty(context.entity_id) ? context.entity_id : nonEmpty(policy.resource_id) ? policy.resource_id : `policy:${policy.id}`;
  return [{ entity_type: nonEmpty(policy.resource_type) ? policy.resource_type : "property", entity_id: entityId, field }];
}

/* ------------------------------------------------------------------ *
 * Exibição dirigida pelo Listing (R3-01)
 * ------------------------------------------------------------------ */

function withListingMasks(evaluation: EvaluationResult, masks: readonly string[]): EvaluationResult {
  const added = masks.filter((field) => !evaluation.masked_fields.includes(field));
  if (added.length === 0) return evaluation;
  const upgraded = evaluation.decision === "allow";
  return {
    ...evaluation,
    decision: upgraded ? "mask" : evaluation.decision,
    reason_code: upgraded ? POLICY_REASON_CODES.listingDisplayMask : evaluation.reason_code,
    reasons: [...evaluation.reasons, `Listing display masks: ${added.join(", ")}`],
    masked_fields: [...evaluation.masked_fields, ...added],
  };
}

function displayOf(priceHidden: boolean, mask: AddressMask): ProjectedDisplay {
  const address_display = mask === "hidden" ? "hidden" : mask === "approximate" || mask === "street_hidden" ? "approximate" : "full";
  return { price_display: priceHidden ? "on_request" : "visible", address_display };
}

/* ------------------------------------------------------------------ *
 * Avaliador
 * ------------------------------------------------------------------ */

export class ExposurePolicyEvaluator {
  /**
   * Avalia uma ExposurePolicy para ação, canal, papel e (opcionalmente) campo,
   * seguindo `docs/exposure-policy.md`: default-deny, maior prioridade vence,
   * empate resolvido por deny > needs_approval > mask > allow.
   */
  public static evaluate(policy: ExposurePolicy, context: PolicyEvaluationContext): EvaluationResult {
    const external = isExternalChannel(context.channel_type, context.crm_profile);
    const blocked = channelDenial(policy, context.channel_type, external);
    if (blocked) return blocked;

    const facts: RuleFacts = { action: context.action, caller_role: context.caller_role, conditions: context.conditions };
    const field = context.field;

    let ruleVerdict: Verdict;
    let allowedFields: string[];
    let deniedFields: string[];
    if (field !== undefined) {
      const matched = indexRules(policy).filter((entry) => ruleApplies(entry, facts, field));
      ruleVerdict = resolveBand(matched, context.action) ?? defaultVerdict(policy);
      allowedFields = [field];
      deniedFields = [field];
    } else {
      const outcome = evaluateEntityRules(policy, facts);
      ruleVerdict = outcome.verdict;
      allowedFields = outcome.allowed_fields;
      deniedFields = outcome.denied_fields;
    }

    const verdicts: Verdict[] = [ruleVerdict];
    if (field !== undefined && external && NEVER_EXTERNAL_FIELDS.has(field.split(".")[0] ?? "")) {
      verdicts.push({
        decision: "deny",
        reason_code: POLICY_REASON_CODES.sensitiveFieldFloor,
        applied_rule_ids: [],
        reasons: [`Field '${field}' never leaves the hub through external channel '${context.channel_type}'`],
      });
    }
    if (stringList(policy.requires_approval_for).includes(context.action)) {
      verdicts.push({
        decision: "needs_approval",
        reason_code: POLICY_REASON_CODES.actionRequiresApproval,
        applied_rule_ids: [],
        reasons: [`Action '${context.action}' requires explicit administrative approval`],
      });
    }

    const level = maskLevelFor(policy.exposure_level, ruleVerdict.decision, external);
    const levelMasks = MASKED_FIELDS_BY_LEVEL[level];
    const maskedFields = field === undefined ? [...levelMasks] : levelMasks.filter((m) => overlaps(m, field));
    if (maskedFields.length > 0) {
      verdicts.push({
        decision: "mask",
        reason_code: POLICY_REASON_CODES.exposureLevelMask,
        applied_rule_ids: [],
        reasons: [`Exposure level '${policy.exposure_level}' masks identifying fields on channel '${context.channel_type}'`],
      });
    }

    const final = strongest(verdicts);
    const publishable = isPublishable(final.decision);
    const auditEvents = auditReads(policy, context, fieldReads(policy, context, final.decision));
    return {
      decision: final.decision,
      reason_code: final.reason_code,
      applied_rule_ids: final.applied_rule_ids,
      reasons: final.reasons,
      masked_fields: publishable ? maskedFields : [],
      denied_fields: final.decision === "deny" ? deniedFields : field === undefined ? deniedFields : [],
      allowed_fields: publishable ? allowedFields : [],
      ...(auditEvents.length > 0 ? { audit_events: auditEvents } : {}),
    };
  }

  /**
   * Projeta Property, Unit e mídia para um canal. Canais externos recebem só a
   * interseção da allowlist com o conjunto público, nunca o piso sensível, com
   * máscara por nível de exposição, exibição do Listing (`price_display`,
   * `address_display`), coordenadas reduzidas no nível `public` e mídia ativa
   * filtrada por visibilidade/direito.
   */
  public static projectForChannel(params: {
    property: Property;
    unit?: Unit | null | undefined;
    media_assets?: MediaAsset[] | undefined;
    policy: ExposurePolicy;
    context: PolicyEvaluationContext;
    approval_record?: ApprovalRecord | null | undefined;
    listing?: ListingDisplayInput | null | undefined;
  }): ProjectedPropertyPayload | null {
    const channel = params.context.channel_type;
    const external = isExternalChannel(channel, params.context.crm_profile);
    const policy = effectivePolicy(params.policy, params.listing);
    const gate = approvalGate(policy, channel, external, params.approval_record);
    if (gate) {
      return { property: {}, unit: null, media_assets: [], evaluation: gate, display: displayOf(true, "hidden") };
    }

    const baseEvaluation = this.evaluate(policy, { ...params.context, field: undefined });
    // Somente 'allow' e 'mask' são publicáveis: emitir algo que aguarda
    // aprovação equivale a publicar sem ela.
    if (!isPublishable(baseEvaluation.decision)) return null;

    const level = maskLevelFor(policy.exposure_level, baseEvaluation.decision, external);
    const priceHidden = level === "confidential" || (external && listingHidesPrice(params.listing));
    const addressMask = resolveAddressMask(level, external, policy.exposure_level, params.listing);
    const evaluation = external
      ? withListingMasks(baseEvaluation, [
          ...(listingHidesPrice(params.listing) ? PRICE_FIELDS : []),
          ...ADDRESS_MASK_FIELDS[listingAddressMask(params.listing)],
        ])
      : baseEvaluation;
    const denied = evaluation.denied_fields.filter((path) => path !== "*");

    const pickedProperty = pickFields(params.property, projectionSpec(PUBLIC_PROPERTY_FIELDS, evaluation.allowed_fields, external));
    const property = applyDeniedFields(priceHidden ? omitKeys(pickedProperty, PRICE_FIELDS) : pickedProperty, denied);
    const unit = params.unit
      ? maskUnit(
          applyDeniedFields(pickFields(params.unit, projectionSpec(PUBLIC_UNIT_FIELDS, evaluation.allowed_fields, external)), denied),
          addressMask,
        )
      : null;

    const auditEvents = auditReads(policy, params.context, [
      ...sensitiveReadsOf("property", property),
      ...sensitiveReadsOf("unit", unit),
    ]);
    return {
      property,
      unit,
      media_assets: filterMedia(params.media_assets ?? [], external),
      evaluation,
      display: displayOf(priceHidden, addressMask),
      ...(auditEvents.length > 0 ? { audit_events: auditEvents } : {}),
    };
  }
}
