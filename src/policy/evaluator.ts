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

/* ------------------------------------------------------------------ *
 * Contrato público
 * ------------------------------------------------------------------ */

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
}

export type PolicyEvaluationResult = EvaluationResult;

export type ProjectedMediaAsset = Omit<MediaAsset, "storage_key" | "checksum" | "provenance" | "audit"> &
  Partial<Pick<MediaAsset, "storage_key" | "checksum" | "provenance" | "audit">>;

export interface ProjectedPropertyPayload {
  property: Partial<Property>;
  unit: Partial<Unit> | null;
  media_assets: ProjectedMediaAsset[];
  evaluation: EvaluationResult;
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
} as const;

/** Único canal que não deixa o hub. Todo o resto recebe máscara, gate e piso de campos. */
export const INTERNAL_CHANNELS: ReadonlySet<ChannelType> = new Set<ChannelType>(["crm"]);

export function isExternalChannel(channel: ChannelType): boolean {
  return !INTERNAL_CHANNELS.has(channel);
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

/** Regra 6, fail-closed: condição sem fato correspondente (ou não primitiva) é falsa. */
function conditionsSatisfied(conditions: unknown, facts: RuleFacts["conditions"]): boolean {
  if (conditions === undefined || conditions === null) return true;
  if (!isPlainObject(conditions)) return false;
  return Object.entries(conditions).every(
    ([key, expected]) =>
      facts !== undefined && Object.hasOwn(facts, key) && isPrimitive(expected) && facts[key] === expected,
  );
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
  return conditionsSatisfied(entry.rule.conditions, facts.conditions);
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

function channelDenial(policy: ExposurePolicy, channel: ChannelType): EvaluationResult | null {
  const allowed = stringList(policy.allowed_channels);
  if (allowed.length > 0) {
    if (allowed.includes(channel) || allowed.includes("*")) return null;
    return denyResult(POLICY_REASON_CODES.channelNotAllowed, [
      `Channel '${channel}' is not in policy allowed_channels: [${allowed.join(", ")}]`,
    ]);
  }
  // Sem canais declarados, só a exposição explicitamente pública sai do hub.
  if (!isExternalChannel(channel) || policy.exposure_level === "public") return null;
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
  approval: ApprovalRecord | null | undefined,
): EvaluationResult | null {
  if (!requiresOwnerApproval(policy.exposure_level) || !isExternalChannel(channel)) return null;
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

function projectionSpec(defaults: readonly string[], allowedFields: string[], external: boolean): FieldSpec | null {
  if (allowedFields.length === 0 && !external) return null;
  const spec = specFromPaths(allowedFields.length > 0 ? [...allowedFields, "id"] : defaults);
  if (!external) return spec;
  for (const field of NEVER_EXTERNAL_FIELDS) spec.delete(field);
  const address = spec.get("address");
  if (address !== undefined) {
    const requested = address === null ? PUBLIC_ADDRESS_FIELDS : [...address];
    spec.set("address", new Set(requested.filter((field) => PUBLIC_ADDRESS_FIELDS.includes(field))));
  }
  return spec;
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

function maskAddress(address: Address, level: MaskLevel): Address {
  if (level === "none") return address;
  const base: Address = { ...address, number: null, complement: null, postal_code: null };
  if (level === "restricted") {
    const latitude = roundCoordinate(address.latitude);
    const longitude = roundCoordinate(address.longitude);
    const precision = latitude !== null && longitude !== null ? { geo_precision: "approximate" as const } : {};
    return { ...base, latitude, longitude, ...precision, formatted: formatMaskedAddress(base) };
  }
  const hidden: Address = { ...base, street: null, latitude: null, longitude: null, geo_precision: "none" };
  return { ...hidden, formatted: formatMaskedAddress(hidden) };
}

function applyDeniedFields<T extends object>(entity: T, denied: string[]): T {
  const result = omitKeys(entity, denied.filter((path) => !path.includes(".")));
  const address = (result as Record<string, unknown>)["address"];
  const addressFields = denied.filter((path) => path.startsWith("address.")).map((path) => path.slice("address.".length));
  if (!isPlainObject(address) || addressFields.length === 0) return result;
  const cleared = Object.fromEntries(addressFields.map((field) => [field, null]));
  return { ...result, address: { ...address, ...cleared } };
}

function maskUnit(unit: Partial<Unit>, level: MaskLevel): Partial<Unit> {
  if (level === "none") return unit;
  const omitted = level === "confidential" ? ["unit_number", "tower", "floor"] : ["unit_number", "tower"];
  const masked = omitKeys(unit, omitted);
  return unit.address ? { ...masked, address: maskAddress(unit.address, level) } : masked;
}

function isPublicMediaUrl(url: unknown): boolean {
  if (typeof url !== "string") return false;
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/** Canal externo só recebe mídia pública, com direito comprovado, via https e sem documentos. */
function filterMedia(media: MediaAsset[], external: boolean): ProjectedMediaAsset[] {
  if (!external) return structuredClone(media);
  return media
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
 * Avaliador
 * ------------------------------------------------------------------ */

export class ExposurePolicyEvaluator {
  /**
   * Avalia uma ExposurePolicy para ação, canal, papel e (opcionalmente) campo,
   * seguindo `docs/exposure-policy.md`: default-deny, maior prioridade vence,
   * empate resolvido por deny > needs_approval > mask > allow.
   */
  public static evaluate(policy: ExposurePolicy, context: PolicyEvaluationContext): EvaluationResult {
    const blocked = channelDenial(policy, context.channel_type);
    if (blocked) return blocked;

    const external = isExternalChannel(context.channel_type);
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
    return {
      decision: final.decision,
      reason_code: final.reason_code,
      applied_rule_ids: final.applied_rule_ids,
      reasons: final.reasons,
      masked_fields: publishable ? maskedFields : [],
      denied_fields: final.decision === "deny" ? deniedFields : field === undefined ? deniedFields : [],
      allowed_fields: publishable ? allowedFields : [],
    };
  }

  /**
   * Projeta Property, Unit e mídia para um canal. Canais externos recebem só a
   * allowlist (ou o conjunto público mínimo), nunca os campos do piso sensível,
   * com máscara por nível de exposição e mídia filtrada por visibilidade/direito.
   */
  public static projectForChannel(params: {
    property: Property;
    unit?: Unit | null | undefined;
    media_assets?: MediaAsset[] | undefined;
    policy: ExposurePolicy;
    context: PolicyEvaluationContext;
    approval_record?: ApprovalRecord | null | undefined;
  }): ProjectedPropertyPayload | null {
    const channel = params.context.channel_type;
    const gate = approvalGate(params.policy, channel, params.approval_record);
    if (gate) {
      return { property: {}, unit: null, media_assets: [], evaluation: gate };
    }

    const evaluation = this.evaluate(params.policy, { ...params.context, field: undefined });
    // Somente 'allow' e 'mask' são publicáveis: emitir algo que aguarda
    // aprovação equivale a publicar sem ela.
    if (!isPublishable(evaluation.decision)) return null;

    const external = isExternalChannel(channel);
    const level = maskLevelFor(params.policy.exposure_level, evaluation.decision, external);
    const denied = evaluation.denied_fields.filter((path) => path !== "*");

    const pickedProperty = pickFields(params.property, projectionSpec(PUBLIC_PROPERTY_FIELDS, evaluation.allowed_fields, external));
    const property = level === "confidential" ? omitKeys(pickedProperty, ["asking_price", "rent_price"]) : pickedProperty;

    const unit = params.unit
      ? maskUnit(
          applyDeniedFields(pickFields(params.unit, projectionSpec(PUBLIC_UNIT_FIELDS, evaluation.allowed_fields, external)), denied),
          level,
        )
      : null;

    return {
      property: applyDeniedFields(property, denied),
      unit,
      media_assets: filterMedia(params.media_assets ?? [], external),
      evaluation,
    };
  }
}
