import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
// Importa os módulos diretamente (não o barrel src/index.ts) para não criar
// dependência circular index -> cli -> index.
import { GenericCSVMapper, type MappedEntityBundle } from "../ingestion/mappers/generic-csv-mapper.ts";
import { KenloMapper, type KenloRawPayload, type KenloMappedResult } from "../ingestion/mappers/kenlo-mapper.ts";
import { ZapXMLMapper, type ZapXMLMappedBundle } from "../ingestion/mappers/zap-xml-mapper.ts";
import { DeadLetterQueue, type DeadLetterRecord, type DLQErrorCode } from "../ingestion/dlq.ts";
import { PortalXMLGenerator, type FeedItemInput } from "../distribution/portal-xml-generator.ts";
import { sanitizeString } from "../dedupe/normalizer.ts";
import { Property as PropertySchema, Unit as UnitSchema } from "../../types/mbras.ts";
import type { SourceSystem } from "../../types/mbras.ts";

export interface CLIResult {
  command: string;
  success: boolean;
  total_processed: number;
  message: string;
  /** Registros que falharam e foram enviados à DLQ. */
  failed?: number;
  dead_letters?: DeadLetterRecord[];
  output?: unknown;
}

export interface CsvRecord {
  /** Linha física (1-based) onde o registro começa. */
  line: number;
  fields: string[];
  /** Erro estrutural do registro (ex.: aspas não fechadas), ou null. */
  error: string | null;
}

export interface ValidationIssue {
  index: number;
  entity: "property" | "unit" | "item";
  path: string;
  message: string;
}

const CSV_DELIMITERS = [",", ";", "\t"] as const;
export type CsvDelimiter = (typeof CSV_DELIMITERS)[number];

/**
 * Detecta o delimitador pelo cabeçalho, contando apenas fora de aspas.
 * Empate (ou nenhum) resolve para ",".
 */
export function detectCsvDelimiter(headerLine: string): CsvDelimiter {
  const counts: Record<CsvDelimiter, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  for (const ch of headerLine) {
    if (ch === "\"") inQuotes = !inQuotes;
    else if (!inQuotes && (ch === "," || ch === ";" || ch === "\t")) counts[ch]++;
  }
  let best: CsvDelimiter = ",";
  for (const delimiter of CSV_DELIMITERS) {
    if (counts[delimiter] > counts[best]) best = delimiter;
  }
  return best;
}

/**
 * Parser CSV RFC 4180: campos entre aspas com delimitador, quebra de linha e
 * aspas escapadas (""), CRLF/LF/CR, BOM e delimitador detectado (",", ";" ou TAB).
 * Linhas totalmente vazias são ignoradas.
 */
export function parseCsvContent(content: string, delimiter?: CsvDelimiter): CsvRecord[] {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const firstLineEnd = text.search(/\r\n|\n|\r/);
  const sep = delimiter ?? detectCsvDelimiter(firstLineEnd === -1 ? text : text.slice(0, firstLineEnd));

  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;

  const pushRecord = (error: string | null): void => {
    fields.push(field);
    const isBlank = fields.length === 1 && fields[0]?.trim() === "";
    if (!isBlank || error) records.push({ line: recordLine, fields, error });
    fields = [];
    field = "";
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          field += "\"";
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n" || (ch === "\r" && text[i + 1] !== "\n")) line++;
        field += ch;
      }
      continue;
    }
    if (ch === "\"" && field.trim() === "") {
      inQuotes = true;
      field = "";
    } else if (ch === sep) {
      fields.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      pushRecord(null);
      line++;
      recordLine = line;
    } else {
      field += ch;
    }
  }

  if (inQuotes) pushRecord(`unterminated quoted field starting on line ${recordLine}`);
  else if (field.length > 0 || fields.length > 0) pushRecord(null);
  return records;
}

/** Decodifica o arquivo como UTF-8; se inválido, cai para Windows-1252 (exportações Excel). */
function readTextFile(filePath: string): string {
  const buffer = readFileSync(filePath);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    // Bytes inválidos em UTF-8: arquivo legado em Windows-1252.
    try {
      return new TextDecoder("windows-1252").decode(buffer);
    } catch {
      return buffer.toString("latin1");
    }
  }
}

function normalizeHeader(header: string): string {
  return sanitizeString(header).replace(/\s+/g, "_");
}

function deadLetter(params: {
  source: SourceSystem;
  recordId: string;
  payload: Record<string, unknown> | string;
  code: DLQErrorCode;
  error: unknown;
}): DeadLetterRecord {
  return DeadLetterQueue.enqueue({
    source_system: params.source,
    source_record_id: params.recordId,
    raw_payload: params.payload,
    error_code: params.code,
    error: params.error instanceof Error ? params.error : String(params.error),
  });
}

function failure(command: string, message: string): CLIResult {
  return { command, success: false, total_processed: 0, message };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function batchResult<T>(command: string, results: T[], deadLetters: DeadLetterRecord[], noun: string): CLIResult {
  return {
    command,
    success: results.length > 0 || deadLetters.length === 0,
    total_processed: results.length,
    failed: deadLetters.length,
    dead_letters: deadLetters,
    message: `Mapped ${results.length} ${noun} to PIBRAS canonical entities; ${deadLetters.length} sent to the DLQ.`,
    output: results,
  };
}

function readJson(filePath: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(readTextFile(filePath)) };
  } catch (error) {
    return { ok: false, error: `Cannot read JSON from '${filePath}': ${errorMessage(error)}` };
  }
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function zodIssues(index: number, entity: ValidationIssue["entity"], issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): ValidationIssue[] {
  return issues.map((issue) => ({
    index,
    entity,
    path: issue.path.map((segment) => String(segment)).join(".") || "(root)",
    message: issue.message,
  }));
}

export class PibrasCLI {
  public static runCsvImport(filePath: string): CLIResult {
    let records: CsvRecord[];
    try {
      records = parseCsvContent(readTextFile(filePath));
    } catch (error) {
      return failure("import-csv", `Cannot read CSV '${filePath}': ${errorMessage(error)}`);
    }

    const [header, ...rows] = records;
    if (!header || rows.length === 0) {
      return failure("import-csv", "CSV file must contain a header and at least one row.");
    }
    const headers = header.fields.map(normalizeHeader);
    const results: MappedEntityBundle[] = [];
    const deadLetters: DeadLetterRecord[] = [];

    for (const record of rows) {
      const row: Record<string, unknown> = {};
      headers.forEach((name, idx) => {
        const value = record.fields[idx]?.trim();
        if (name && value) row[name] = value;
      });
      const recordId = `line-${record.line}`;
      if (record.error || record.fields.length > headers.length) {
        const reason = record.error ?? `row has ${record.fields.length} columns, header has ${headers.length}`;
        deadLetters.push(deadLetter({ source: "csv_import", recordId, payload: record.fields.join("␟"), code: "CORRUPT_PAYLOAD", error: reason }));
        continue;
      }
      if (Object.keys(row).length === 0) continue; // linha só com delimitadores
      try {
        results.push(GenericCSVMapper.mapRow(row));
      } catch (error) {
        deadLetters.push(deadLetter({ source: "csv_import", recordId, payload: row, code: "MAPPING_ERROR", error }));
      }
    }

    return batchResult("import-csv", results, deadLetters, "CSV row(s)");
  }

  public static runKenloImport(filePath: string): CLIResult {
    const parsed = readJson(filePath);
    if (!parsed.ok) return failure("import-kenlo", parsed.error);
    const items: unknown[] = Array.isArray(parsed.value) ? parsed.value : [parsed.value];

    const results: KenloMappedResult[] = [];
    const deadLetters: DeadLetterRecord[] = [];
    items.forEach((item, idx) => {
      const recordId = isPlainObject(item) && item["codigo"] != null ? String(item["codigo"]) : `item-${idx}`;
      if (!isPlainObject(item)) {
        deadLetters.push(deadLetter({ source: "kenlo", recordId, payload: String(item), code: "SCHEMA_VALIDATION_ERROR", error: "Kenlo item must be a JSON object" }));
        return;
      }
      try {
        results.push(KenloMapper.map(item as KenloRawPayload));
      } catch (error) {
        deadLetters.push(deadLetter({ source: "kenlo", recordId, payload: item, code: "MAPPING_ERROR", error }));
      }
    });

    return batchResult("import-kenlo", results, deadLetters, "Kenlo record(s)");
  }

  public static runXmlImport(filePath: string): CLIResult {
    let xmlItems: string[];
    try {
      xmlItems = ZapXMLMapper.splitXmlItems(readTextFile(filePath));
    } catch (error) {
      return failure("import-xml", `Cannot parse XML '${filePath}': ${errorMessage(error)}`);
    }

    const results: ZapXMLMappedBundle[] = [];
    const deadLetters: DeadLetterRecord[] = [];
    xmlItems.forEach((item, idx) => {
      try {
        results.push(ZapXMLMapper.mapXmlItem(item));
      } catch (error) {
        deadLetters.push(deadLetter({ source: "zap_vivareal", recordId: `item-${idx}`, payload: item, code: "MAPPING_ERROR", error }));
      }
    });

    return batchResult("import-xml", results, deadLetters, "XML item(s)");
  }

  /**
   * Valida Property (ou bundles { property, unit }) contra os schemas Zod e
   * lista cada erro com caminho e mensagem.
   */
  public static runValidate(filePath: string): CLIResult {
    const parsed = readJson(filePath);
    if (!parsed.ok) return failure("validate", parsed.error);
    const items: unknown[] = Array.isArray(parsed.value) ? parsed.value : [parsed.value];

    const issues: ValidationIssue[] = [];
    let invalid = 0;
    items.forEach((item, index) => {
      const before = issues.length;
      if (!isPlainObject(item)) {
        issues.push({ index, entity: "item", path: "(root)", message: "expected a JSON object" });
      } else if ("property" in item && !("id" in item)) {
        const property = PropertySchema.safeParse(item["property"]);
        if (!property.success) issues.push(...zodIssues(index, "property", property.error.issues));
        if (item["unit"] != null) {
          const unit = UnitSchema.safeParse(item["unit"]);
          if (!unit.success) issues.push(...zodIssues(index, "unit", unit.error.issues));
        }
      } else {
        const property = PropertySchema.safeParse(item);
        if (!property.success) issues.push(...zodIssues(index, "property", property.error.issues));
      }
      if (issues.length > before) invalid++;
    });

    return {
      command: "validate",
      success: invalid === 0 && items.length > 0,
      total_processed: items.length,
      failed: invalid,
      message: `${items.length - invalid} of ${items.length} item(s) valid against the PIBRAS Property schema.`,
      output: { valid: items.length - invalid, invalid, issues },
    };
  }

  public static runFeedGeneration(params: {
    items: Parameters<typeof PortalXMLGenerator.generateZapXml>[0];
    format?: "zap" | "pibras";
    outputPath?: string;
    /** Exige itens publicados e fora de rascunho (padrão: true no CLI). */
    require_published?: boolean;
  }): CLIResult {
    const format = params.format ?? "pibras";
    const options = { require_published: params.require_published ?? true };
    const report =
      format === "zap"
        ? PortalXMLGenerator.generateZapXmlReport(params.items, "portal", "portal_feed", options)
        : PortalXMLGenerator.generatePibrasXmlReport(params.items, "portal", "portal_feed", options);

    if (params.outputPath) {
      writeFileSync(params.outputPath, report.xml, "utf-8");
    }

    return {
      command: "generate-feed",
      success: report.emitted_count > 0,
      total_processed: report.emitted_count,
      failed: report.skipped.length,
      message: `Generated ${format.toUpperCase()} XML feed with ${report.emitted_count} of ${params.items.length} item(s); ${report.skipped.length} skipped.`,
      output: report.xml,
    };
  }

  /** Lê FeedItemInput[] (ou { items }) de um JSON e gera o feed. */
  public static runFeedGenerationFromFile(filePath: string, format: "zap" | "pibras" = "pibras", outputPath?: string): CLIResult {
    const parsed = readJson(filePath);
    if (!parsed.ok) return failure("generate-feed", parsed.error);
    const raw = isPlainObject(parsed.value) && Array.isArray(parsed.value["items"]) ? parsed.value["items"] : parsed.value;
    if (!Array.isArray(raw)) return failure("generate-feed", "Expected a JSON array of feed items or { \"items\": [...] }.");

    const items = raw.filter((item): item is FeedItemInput =>
      isPlainObject(item) && isPlainObject(item["property"]) && isPlainObject(item["policy"]));
    if (items.length !== raw.length) {
      return failure("generate-feed", `${raw.length - items.length} item(s) lack a 'property' or 'policy' object.`);
    }
    return PibrasCLI.runFeedGeneration(outputPath ? { items, format, outputPath } : { items, format });
  }
}

const USAGE = [
  "Usage:",
  "  pibras-cli import-csv <file.csv>",
  "  pibras-cli import-kenlo <file.json>",
  "  pibras-cli import-xml <file.xml>",
  "  pibras-cli validate <file.json>",
  "  pibras-cli generate-feed <items.json> [pibras|zap] [output.xml]",
].join("\n");

/** Executa o CLI e devolve o exit code. */
export function runPibrasCli(argv: string[]): number {
  const [command, targetFile, ...rest] = argv;
  if (!command || !targetFile) {
    console.error(USAGE);
    return 1;
  }

  let res: CLIResult;
  if (command === "import-csv") res = PibrasCLI.runCsvImport(targetFile);
  else if (command === "import-kenlo") res = PibrasCLI.runKenloImport(targetFile);
  else if (command === "import-xml") res = PibrasCLI.runXmlImport(targetFile);
  else if (command === "validate") res = PibrasCLI.runValidate(targetFile);
  else if (command === "generate-feed") {
    const format = rest[0] ?? "pibras";
    if (format !== "pibras" && format !== "zap") {
      console.error(`Unknown feed format '${format}'. Use 'pibras' or 'zap'.`);
      return 1;
    }
    res = PibrasCLI.runFeedGenerationFromFile(targetFile, format, rest[1]);
    if (res.success && !rest[1] && typeof res.output === "string") {
      console.log(res.output);
      console.error(res.message);
      return 0;
    }
  } else {
    console.error(`Unknown command: ${command}\n${USAGE}`);
    return 1;
  }

  console.log(JSON.stringify(res, null, 2));
  return res.success ? 0 : 1;
}

/** true quando este arquivo é o entrypoint do processo (resolve symlinks). */
function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    // Caminho inexistente/inacessível: não é execução direta deste módulo.
    return false;
  }
}

if (isDirectExecution()) {
  process.exitCode = runPibrasCli(process.argv.slice(2));
}
