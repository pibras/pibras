import type { Address } from "../../types/mbras.ts";

const STREET_TYPE_MAP: Record<string, string> = {
  r: "rua",
  rua: "rua",
  av: "avenida",
  ave: "avenida",
  avenida: "avenida",
  al: "alameda",
  alameda: "alameda",
  pca: "praca",
  pça: "praca",
  praca: "praca",
  praça: "praca",
  tr: "travessa",
  travessa: "travessa",
  rod: "rodovia",
  rodovia: "rodovia",
  est: "estrada",
  estrada: "estrada",
  lgo: "largo",
  largo: "largo",
};

/**
 * Títulos abreviados que costumam abrir o nome do logradouro
 * ("R. Dr. Arnaldo", "Av. Pres. Juscelino Kubitschek"). Só são expandidos na
 * sequência inicial, logo após o tipo do logradouro, para não reescrever
 * palavras no meio do nome.
 */
const STREET_TITLE_MAP: Record<string, string> = {
  dr: "doutor",
  dra: "doutora",
  pres: "presidente",
  eng: "engenheiro",
  prof: "professor",
  profa: "professora",
  cel: "coronel",
  gen: "general",
  mal: "marechal",
  ver: "vereador",
  dep: "deputado",
  sen: "senador",
  brig: "brigadeiro",
  alm: "almirante",
  cap: "capitao",
  ten: "tenente",
  gov: "governador",
  sto: "santo",
  sta: "santa",
};

const NEIGHBORHOOD_ALIASES: Record<string, string> = {
  "jd europa": "jardim europa",
  "jd. europa": "jardim europa",
  "jardim europa": "jardim europa",
  "jd paulista": "jardim paulista",
  "jd. paulista": "jardim paulista",
  "jardim paulista": "jardim paulista",
  "jd paulistano": "jardim paulistano",
  "jd. paulistano": "jardim paulistano",
  "jardim paulistano": "jardim paulistano",
  "v nova conceicao": "vila nova conceicao",
  "v. nova conceicao": "vila nova conceicao",
  "vl nova conceicao": "vila nova conceicao",
  "vl. nova conceicao": "vila nova conceicao",
  "vila nova conceicao": "vila nova conceicao",
  "itaim": "itaim bibi",
  "itaim bibi": "itaim bibi",
  "higienopolis": "higienopolis",
  "moema passaros": "moema",
  "moema indios": "moema",
  "morumbi": "morumbi",
  "cidade jardim": "cidade jardim",
  "pinheiros": "pinheiros",
  "alto de pinheiros": "alto de pinheiros",
};

/** As 27 unidades federativas brasileiras (tabela fechada). */
export const BRAZILIAN_UFS: readonly string[] = [
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA",
  "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO",
];

const UF_SET: ReadonlySet<string> = new Set(BRAZILIAN_UFS);

/** Nome do estado (sem acento, minúsculo) -> UF. */
const UF_BY_STATE_NAME: Record<string, string> = {
  "acre": "AC",
  "alagoas": "AL",
  "amapa": "AP",
  "amazonas": "AM",
  "bahia": "BA",
  "ceara": "CE",
  "distrito federal": "DF",
  "espirito santo": "ES",
  "goias": "GO",
  "maranhao": "MA",
  "mato grosso": "MT",
  "mato grosso do sul": "MS",
  "minas gerais": "MG",
  "para": "PA",
  "paraiba": "PB",
  "parana": "PR",
  "pernambuco": "PE",
  "piaui": "PI",
  "rio de janeiro": "RJ",
  "rio grande do norte": "RN",
  "rio grande do sul": "RS",
  "rondonia": "RO",
  "roraima": "RR",
  "santa catarina": "SC",
  "sao paulo": "SP",
  "sergipe": "SE",
  "tocantins": "TO",
};

/** Prefixos que antecedem o identificador da unidade ("Apto 71", "Cj 402"). */
const UNIT_PREFIX_TOKENS: ReadonlySet<string> = new Set([
  "apto", "apt", "ap", "apartamento", "unidade", "unid", "un", "sala", "sl",
  "conj", "conjunto", "cj", "torre", "bloco", "bl", "casa", "lote",
  "n", "no", "nr", "num", "numero",
]);

/** Marcadores explícitos de unidade: o identificador vem logo depois deles. */
const UNIT_MARKER_TOKENS: ReadonlySet<string> = new Set([
  "apto", "apt", "ap", "apartamento", "unidade", "unid", "un", "sala", "sl",
  "conj", "conjunto", "cj", "casa", "lote",
]);

/** Prefixos de número aceitos entre o marcador e o identificador ("Apto nº 71"). */
const NUMBER_PREFIX_TOKENS: ReadonlySet<string> = new Set(["n", "no", "nr", "num", "numero"]);

/** Prefixos que antecedem o identificador da torre/bloco. */
const TOWER_PREFIX_TOKENS: ReadonlySet<string> = new Set([
  "torre", "bloco", "bl", "edificio", "ed", "predio", "tower", "block",
]);

/** Marcadores explícitos de "valor desconhecido" que não podem virar token. */
const UNKNOWN_MARKERS: ReadonlySet<string> = new Set([
  "na", "n a", "nd", "n d", "null", "none", "nao informado", "sem unidade", "unknown",
]);

const MAX_DEDUPE_KEY_LENGTH = 512;
const MAX_URL_LENGTH = 2048;

/**
 * Converte um valor arbitrário (célula de planilha, campo JSON) em texto sem
 * lançar exceção. Só strings, números finitos e bigints viram texto; objetos,
 * booleanos e não finitos viram "" para não injetar "[object Object]"/"NaN".
 */
export function toText(val: unknown): string {
  if (typeof val === "string") return val;
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "";
  if (typeof val === "bigint") return String(val);
  return "";
}

/** Texto aparado, ou null quando vazio/não textual. */
export function toOptionalText(val: unknown): string | null {
  const text = toText(val).trim();
  return text.length > 0 ? text : null;
}

/**
 * Remove acentos e normaliza para minúsculas e espaços únicos.
 * Aceita qualquer valor: células numéricas são convertidas em texto.
 */
export function sanitizeString(val?: unknown): string {
  const text = toText(val);
  if (!text) return "";
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\w\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Consulta só chaves próprias do dicionário. `MAP["constructor"]` devolveria
 * a função herdada de Object.prototype e a injetaria na chave normalizada.
 */
function ownLookup(map: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/**
 * Normaliza o tipo do logradouro (Rua, Av, etc.) e expande os títulos
 * abreviados que abrem o nome ("R. Dr. Arnaldo" -> "rua doutor arnaldo").
 */
export function normalizeStreetName(street?: unknown): string {
  const clean = sanitizeString(street);
  if (!clean) return "";

  const parts = clean.split(" ");
  const head: string[] = [];
  let index = 0;
  const streetType = ownLookup(STREET_TYPE_MAP, parts[0] ?? "");
  if (streetType !== undefined) {
    head.push(streetType);
    index = 1;
  }
  for (; index < parts.length - 1; index++) {
    const title = ownLookup(STREET_TITLE_MAP, parts[index] ?? "");
    if (title === undefined) break;
    head.push(title);
  }
  return [...head, ...parts.slice(index)].join(" ");
}

/**
 * Normaliza nome de bairro usando dicionário de sinônimos/apelidos.
 */
export function normalizeNeighborhood(neighborhood?: unknown): string {
  const clean = sanitizeString(neighborhood);
  if (!clean) return "";
  return ownLookup(NEIGHBORHOOD_ALIASES, clean) ?? clean;
}

/**
 * Normaliza CEP para formato canônico de 8 dígitos numéricos.
 */
export function normalizePostalCode(cep?: unknown): string {
  const digits = toText(cep).replace(/\D/g, "");
  return digits.length === 8 ? digits : "";
}

/**
 * Resolve a UF brasileira a partir de sigla ou nome do estado, usando a tabela
 * fechada das 27 UFs. Devolve null para qualquer valor não reconhecido — nunca
 * trunca ("São Paulo" -> "SP", jamais "SÃ").
 */
export function normalizeUF(val: unknown): string | null {
  const clean = sanitizeString(val);
  if (!clean) return null;
  const compact = clean.replace(/\s+/g, "").toUpperCase();
  if (compact.length === 2 && UF_SET.has(compact)) return compact;
  const withoutPrefix = clean.replace(/^estado (?:de |do |da )?/, "");
  return ownLookup(UF_BY_STATE_NAME, withoutPrefix) ?? null;
}

/**
 * Normaliza o número do logradouro:
 * - "s/n", "S/N", "sem número" -> "sn" (sem número explícito)
 * - "1.200" -> "1200" (separador de milhar)
 * - "1200-A" -> "1200a"
 * Valor ausente devolve "" (ausência não é o mesmo que "sem número").
 */
export function normalizeStreetNumber(val: unknown): string {
  const raw = toText(val).trim();
  if (!raw) return "";
  const folded = raw.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  // Espaços são removidos antes do teste para manter a regex linear.
  const compact = folded.replace(/\s+/g, "");
  if (/^(?:s[/.\-]?n[o.º°]?\.?|semn(?:umero|o|º)?\.?)$/.test(compact)) return "sn";
  const withoutThousands = folded.replace(/(\d)\.(?=\d{3}(?:\D|$))/g, "$1");
  return sanitizeString(withoutThousands).replace(/\s+/g, "").replace(/^0+(?=\d)/, "");
}

function stripLeadingPrefixes(tokens: string[], prefixes: ReadonlySet<string>): string[] {
  let index = 0;
  while (index < tokens.length && prefixes.has(tokens[index] ?? "")) index++;
  return tokens.slice(index);
}

function canonicalToken(token: string): string | null {
  const canonical = token.replace(/^0+(?=\d)/, "");
  return canonical.length > 0 ? canonical : null;
}

/** Token na posição `index`, com a letra isolada seguinte anexada ("71 a" -> "71a"). */
function tokenWithLetterSuffix(tokens: readonly string[], index: number): string {
  const token = tokens[index] ?? "";
  const next = tokens[index + 1];
  return /\d/.test(token) && next && /^[a-z]$/.test(next) ? token + next : token;
}

/**
 * Remove cláusulas de torre/bloco ("torre 2", "bl b") e devolve o restante,
 * mais os identificadores de torre removidos.
 */
function removeTowerClauses(tokens: readonly string[]): { rest: string[]; towers: string[] } {
  const rest: string[] = [];
  const towers: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? "";
    const next = tokens[index + 1];
    if (TOWER_PREFIX_TOKENS.has(token) && next !== undefined) {
      towers.push(next);
      index++;
      continue;
    }
    rest.push(token);
  }
  return { rest, towers };
}

/** Identificador logo após o primeiro marcador explícito ("apto 71" -> "71"). */
function identifierAfterMarker(tokens: readonly string[]): string | null | undefined {
  for (let index = 0; index < tokens.length; index++) {
    if (!UNIT_MARKER_TOKENS.has(tokens[index] ?? "")) continue;
    if (UNKNOWN_MARKERS.has(tokens.slice(index + 1).join(" "))) return null;
    let cursor = index + 1;
    while (cursor < tokens.length - 1 && NUMBER_PREFIX_TOKENS.has(tokens[cursor] ?? "")) cursor++;
    const candidate = tokens[cursor];
    if (candidate && !UNIT_MARKER_TOKENS.has(candidate) && !NUMBER_PREFIX_TOKENS.has(candidate)) {
      return tokenWithLetterSuffix(tokens, cursor);
    }
  }
  return undefined;
}

/**
 * Extrai o token canônico da unidade ("Apto 71" -> "71", "71-A" -> "71a",
 * "Cj. 402" -> "402"). Devolve null quando não há identificador reconhecível.
 * O mesmo token é produzido para qualquer fonte, o que estabiliza a chave de
 * deduplicação entre Kenlo, ZAP e CSV.
 *
 * Ordem de extração (R4-02):
 * 1. cláusulas de torre/bloco ("Torre 2", "Bl. B") são removidas primeiro, para
 *    que o número da torre nunca vire o número da unidade;
 * 2. um marcador explícito (apto, ap, unidade, cj, sala, casa, lote...) vence;
 * 3. sem marcador, um único token numérico é aceito; vários tokens numéricos
 *    são ambíguos e devolvem null (a chave determinística não é gerada);
 * 4. valor que é só uma cláusula de torre ("Bloco B") devolve o identificador
 *    dela, como antes, porque o campo de origem é o da unidade.
 */
export function normalizeUnitToken(val: unknown): string | null {
  const clean = sanitizeString(val);
  if (!clean || UNKNOWN_MARKERS.has(clean)) return null;
  const { rest: remaining, towers } = removeTowerClauses(clean.split(" ").filter(Boolean));

  const explicit = identifierAfterMarker(remaining);
  if (explicit !== undefined) return explicit === null ? null : canonicalToken(explicit);

  const rest = stripLeadingPrefixes(remaining, UNIT_PREFIX_TOKENS);
  if (rest.length === 0) {
    const onlyTower = remaining.length === 0 && towers.length === 1 ? towers[0] : undefined;
    return onlyTower ? canonicalToken(onlyTower) : null;
  }

  const digitIndexes = rest.flatMap((token, index) => (/\d/.test(token) ? [index] : []));
  if (digitIndexes.length > 1) return null;
  const [digitIndex] = digitIndexes;
  return canonicalToken(digitIndex !== undefined ? tokenWithLetterSuffix(rest, digitIndex) : rest.join(""));
}

/**
 * Token de torre/bloco embutido no campo da unidade ("Torre 1 Apto 71" -> "1",
 * "Bloco B Apt 71" -> "b"). Só existe quando, além da cláusula de torre, sobra
 * um identificador de unidade: um valor que é apenas "Bloco B" continua sendo o
 * próprio identificador da unidade (ver `normalizeUnitToken`) e devolve null.
 * Várias cláusulas ("Torre A Bloco 2 Apto 71") são concatenadas em ordem.
 */
export function extractEmbeddedTowerToken(val: unknown): string | null {
  const clean = sanitizeString(val);
  if (!clean || UNKNOWN_MARKERS.has(clean)) return null;
  const { rest, towers } = removeTowerClauses(clean.split(" ").filter(Boolean));
  if (towers.length === 0 || rest.length === 0 || normalizeUnitToken(val) === null) return null;
  const tokens = towers
    .filter((tower) => !UNKNOWN_MARKERS.has(tower))
    .map(canonicalToken)
    .filter((token): token is string => token !== null);
  return tokens.length > 0 ? tokens.join("") : null;
}

/**
 * Torre efetiva de um registro: a coluna `tower` vence; sem ela, vale a
 * cláusula de torre embutida em `unit_number` (F4 N1). Assim "Torre 1 Apto 71"
 * e "Torre 2 Apto 71" sem coluna de torre nunca colidem em `t:na:u:71`.
 */
export function resolveTowerToken(tower: unknown, unitNumber: unknown): string | null {
  return normalizeTowerToken(tower) ?? extractEmbeddedTowerToken(unitNumber);
}

/** Extrai o token canônico de torre/bloco ("Torre A" -> "a", "Bl. 2" -> "2"). */
export function normalizeTowerToken(val: unknown): string | null {
  const clean = sanitizeString(val);
  if (!clean || UNKNOWN_MARKERS.has(clean)) return null;
  const rest = stripLeadingPrefixes(clean.split(" ").filter(Boolean), TOWER_PREFIX_TOKENS);
  const canonical = rest.join("").replace(/^0+(?=\d)/, "");
  return canonical.length > 0 ? canonical : null;
}

export interface ParsedMatricula {
  /** Número da matrícula, somente dígitos, sem zeros à esquerda. */
  number: string;
  /** Cartório de Registro de Imóveis canônico ("4ri", "cns123456") ou null. */
  registry: string | null;
}

/** Ordinal seguido de designação de cartório: "4º RI", "4 oficio", "4o cartorio". */
const REGISTRY_ORDINAL_FIRST =
  /\b(\d{1,2})(?:o|a)? (?:o )?(?:ri|cri|ori|rgi|oficio|cartorio|registro|serventia)\b/;
/** Designação seguida do ordinal: "RI 4", "oficio 4". */
const REGISTRY_ORDINAL_LAST = /\b(?:ri|cri|ori|rgi|oficio) (\d{1,2})\b/;
const REGISTRY_CNS = /\bcns (\d{6})\b/;

function prepareRegistryText(val: unknown): string {
  // Retira separadores de milhar antes de sanitizar para não partir números.
  return sanitizeString(toText(val).replace(/(\d)[.,](?=\d)/g, "$1"));
}

/**
 * Canonicaliza a identificação do Cartório de Registro de Imóveis.
 * "4º RI" -> "4ri"; "4" -> "4ri"; "CNS 123456" -> "cns123456".
 */
export function normalizeRegistryOffice(val: unknown): string | null {
  const clean = prepareRegistryText(val);
  if (!clean) return null;
  if (/^\d{1,2}$/.test(clean)) return `${Number(clean)}ri`;
  const cns = REGISTRY_CNS.exec(clean) ?? /^(\d{6})$/.exec(clean);
  if (cns?.[1]) return `cns${cns[1]}`;
  const ordinal = REGISTRY_ORDINAL_FIRST.exec(clean) ?? REGISTRY_ORDINAL_LAST.exec(clean);
  if (ordinal?.[1]) return `${Number(ordinal[1])}ri`;
  const slug = clean.replace(/\s+/g, "").slice(0, 40);
  return slug.length > 0 ? slug : null;
}

/**
 * Separa número da matrícula e cartório. O cartório citado no próprio texto
 * ("12.345 - 4º RI") é extraído e removido antes de ler os dígitos, para que o
 * ordinal do cartório nunca seja absorvido como parte da matrícula.
 */
export function parseMatricula(matricula: unknown, registryOffice?: unknown): ParsedMatricula | null {
  const clean = prepareRegistryText(matricula);
  if (!clean) return null;

  let remaining = clean;
  let embeddedRegistry: string | null = null;
  const cns = REGISTRY_CNS.exec(remaining);
  if (cns?.[1]) {
    embeddedRegistry = `cns${cns[1]}`;
    remaining = remaining.slice(0, cns.index) + remaining.slice(cns.index + cns[0].length);
  } else {
    const ordinal = REGISTRY_ORDINAL_FIRST.exec(remaining) ?? REGISTRY_ORDINAL_LAST.exec(remaining);
    if (ordinal?.[1]) {
      embeddedRegistry = `${Number(ordinal[1])}ri`;
      // Tudo a partir da cláusula do cartório ("4 ri de sao paulo") é descartado.
      remaining = remaining.slice(0, ordinal.index);
    }
  }

  const digits = /\d+/.exec(remaining)?.[0]?.replace(/^0+(?=\d)/, "");
  if (!digits) return null;
  const registry = normalizeRegistryOffice(registryOffice) ?? embeddedRegistry;
  return { number: digits, registry };
}

/** Chave determinística de matrícula ("mat:4ri:12345" ou "mat:12345"). */
export function buildMatriculaKey(parsed: ParsedMatricula): string {
  return parsed.registry ? `mat:${parsed.registry}:${parsed.number}` : `mat:${parsed.number}`;
}

function addressStateSegment(state: unknown): string {
  const uf = normalizeUF(state);
  if (uf) return uf.toLowerCase();
  return sanitizeString(state).replace(/\s+/g, "_");
}

/**
 * Gera a chave normalizada de endereço:
 * ex: "br:sp:sao_paulo:itaim_bibi:rua_leopoldo_couto_magalhaes_junior:1200"
 *
 * Campos ausentes geram segmentos vazios — não há mais preenchimento com
 * "SP"/"sao_paulo"/"sn" fabricados, que colapsavam endereços distintos.
 */
export function buildNormalizedAddressKey(addr?: Address | null | undefined): string {
  if (!addr) return "";
  const country = sanitizeString(addr.country || "BR");
  const state = addressStateSegment(addr.state);
  const city = sanitizeString(addr.city).replace(/\s+/g, "_");
  const neighborhood = normalizeNeighborhood(addr.neighborhood_raw).replace(/\s+/g, "_");
  const street = normalizeStreetName(addr.street).replace(/\s+/g, "_");
  const num = normalizeStreetNumber(addr.number);

  return `${country}:${state}:${city}:${neighborhood}:${street}:${num}`;
}

export interface AddressKeyParts {
  country: string;
  state: string;
  city: string;
  neighborhood: string;
  street: string;
  number: string;
}

/** Decompõe uma chave de endereço normalizada; null se o formato for inválido. */
export function parseNormalizedAddressKey(key: unknown): AddressKeyParts | null {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_DEDUPE_KEY_LENGTH) return null;
  const parts = key.split(":");
  if (parts.length !== 6) return null;
  const [country = "", state = "", city = "", neighborhood = "", street = "", number = ""] = parts;
  return { country, state, city, neighborhood, street, number };
}

/**
 * Uma chave de endereço só serve como evidência de identidade se tiver
 * logradouro e número (ou "sn" explícito). Chaves sem logradouro casariam
 * todos os imóveis sem endereço entre si.
 */
export function isSpecificAddressKey(key: unknown): boolean {
  const parts = parseNormalizedAddressKey(key);
  return parts !== null && parts.street.length > 0 && parts.number.length > 0;
}

/**
 * Chave de localização sem bairro ("uf:cidade:logradouro:numero") derivada de
 * uma chave normalizada de endereço. O bairro é sinal fraco: o ZAP costuma
 * omiti-lo e as fontes divergem na grafia (R4-03). Devolve null quando faltam
 * logradouro ou número.
 */
export function addressLocatorFromKey(key: unknown): string | null {
  const parts = parseNormalizedAddressKey(key);
  if (!parts || !parts.street || !parts.number) return null;
  return `${parts.state}:${parts.city}:${parts.street}:${parts.number}`;
}

/** Chave de localização sem bairro para um endereço; null sem logradouro/número. */
export function buildAddressLocatorKey(addr?: Address | null | undefined): string | null {
  return addressLocatorFromKey(buildNormalizedAddressKey(addr));
}

export interface UnitDedupeKeyParts {
  address: AddressKeyParts;
  tower: string;
  unit: string;
}

/** Decompõe uma dedupe_key "unit:<endereço>:t:<torre>:u:<unidade>"; null para outros formatos. */
export function parseUnitDedupeKey(key: unknown): UnitDedupeKeyParts | null {
  if (!isMatchableDedupeKey(key) || !key.startsWith("unit:")) return null;
  const trimmed = key.trim();
  const towerMarker = trimmed.lastIndexOf(":t:");
  const unitMarker = trimmed.lastIndexOf(":u:");
  const address = parseNormalizedAddressKey(trimmed.slice("unit:".length, towerMarker));
  if (!address) return null;
  return { address, tower: trimmed.slice(towerMarker + 3, unitMarker), unit: trimmed.slice(unitMarker + 3) };
}

/**
 * Forma da dedupe_key sem o segmento de bairro, para casar a mesma unidade
 * quando uma fonte omite o bairro. Devolve null para chaves de matrícula ou
 * não casáveis.
 */
export function dedupeKeyWithoutNeighborhood(key: unknown): string | null {
  const parts = parseUnitDedupeKey(key);
  if (!parts) return null;
  const { country, state, city, street, number } = parts.address;
  return `unit:${country}:${state}:${city}:${street}:${number}:t:${parts.tower}:u:${parts.unit}`;
}

/**
 * Gera a chave canônica determinística de deduplicação física para Unit:
 * - Com matrícula: "mat:<cartorio>:<matricula>" (ou "mat:<matricula>" sem cartório)
 * - Senão: "unit:<addr_key>:t:<torre>:u:<unidade>"
 *
 * A torre vem da coluna `tower` ou, na falta dela, da cláusula embutida em
 * `unit_number` ("Torre 1 Apto 71" -> "...:t:1:u:71").
 *
 * Devolve null (chave não casável) quando não há matrícula e faltam logradouro,
 * número real (não "s/n") ou a unidade. Uma chave construída sobre
 * placeholders tem entropia zero e provocava auto-merge em massa.
 *
 * O andar (`floor`) é aceito por compatibilidade, mas não entra na chave: nem
 * toda fonte o informa (o ZAP nunca traz), e o número da unidade já o embute.
 */
export function buildUnitDedupeKey(params: {
  matricula?: unknown;
  registry_office?: unknown;
  address?: Address | null | undefined;
  tower?: unknown;
  floor?: number | null | undefined;
  unit_number?: unknown;
}): string | null {
  const matricula = parseMatricula(params.matricula, params.registry_office);
  if (matricula) return buildMatriculaKey(matricula);

  const address = params.address;
  if (!address) return null;
  const street = normalizeStreetName(address.street);
  const number = normalizeStreetNumber(address.number);
  if (!street || !number || number === "sn") return null;

  const unit = normalizeUnitToken(params.unit_number);
  if (!unit) return null;
  const tower = resolveTowerToken(params.tower, params.unit_number) ?? "na";

  return `unit:${buildNormalizedAddressKey(address)}:t:${tower}:u:${unit}`;
}

/**
 * Indica se uma dedupe_key pode ser usada para casamento determinístico.
 * Rejeita chaves vazias, longas demais, com unidade "na", sem logradouro ou
 * sem número real — inclusive chaves no formato legado ("...:f:na:u:na").
 */
export function isMatchableDedupeKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > MAX_DEDUPE_KEY_LENGTH) return false;

  if (trimmed.startsWith("mat:")) {
    const number = trimmed.slice(trimmed.lastIndexOf(":") + 1);
    return /^\d+$/.test(number);
  }
  if (!trimmed.startsWith("unit:")) return false;

  const unitMarker = trimmed.lastIndexOf(":u:");
  const towerMarker = trimmed.lastIndexOf(":t:");
  if (unitMarker < 0 || towerMarker < 0 || towerMarker > unitMarker) return false;
  const unit = trimmed.slice(unitMarker + 3);
  if (!unit || unit === "na" || unit.includes(":")) return false;

  const address = parseNormalizedAddressKey(trimmed.slice("unit:".length, towerMarker));
  return address !== null && address.street.length > 0 && address.number.length > 0 && address.number !== "sn";
}

/**
 * Gera uma assinatura de área e características físicas para busca de similaridade (Fuzzy Match).
 */
export function buildAreaSignature(params: {
  usable_area_m2?: number | null | undefined;
  bedrooms?: number | null | undefined;
  suites?: number | null | undefined;
  parking_spaces?: number | null | undefined;
}): string {
  const area = params.usable_area_m2 ? Math.round(params.usable_area_m2) : 0;
  const beds = params.bedrooms ?? 0;
  const suites = params.suites ?? 0;
  const parking = params.parking_spaces ?? 0;
  return `a:${area}_b:${beds}_s:${suites}_p:${parking}`;
}

/**
 * Monta a linha de endereço legível sem fabricar valores ausentes.
 * Ex.: "Rua X, 100 - Jardins, São Paulo/SP".
 */
export function formatAddressLine(parts: {
  street?: string | null | undefined;
  number?: string | null | undefined;
  neighborhood?: string | null | undefined;
  city?: string | null | undefined;
  state?: string | null | undefined;
}): string {
  const streetPart = parts.street ? `${parts.street}, ${parts.number || "s/n"}` : "";
  const cityState =
    parts.city && parts.state ? `${parts.city}/${parts.state}` : (parts.city || parts.state || "");
  const locality = [parts.neighborhood, cityState].filter((p) => Boolean(p)).join(", ");
  return [streetPart, locality].filter((p) => p.length > 0).join(" - ");
}

/**
 * Valida uma URL de mídia: apenas http(s), sem espaços nem caracteres de
 * controle e com host. Devolve a URL aparada, ou null se inválida.
 */
export function toHttpUrl(val: unknown): string | null {
  const text = toText(val).trim();
  if (!text || text.length > MAX_URL_LENGTH || /[\s\u0000-\u001f\u007f]/.test(text)) return null;
  try {
    const url = new URL(text);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
    return text;
  } catch {
    // URL malformada: o chamador recebe null e descarta a mídia.
    return null;
  }
}
