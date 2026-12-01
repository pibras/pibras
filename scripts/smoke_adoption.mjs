// Smoke de adoção PIBRAS: prova que o artefato compilado (`dist/`) é consumível
// por um terceiro em Node ESM puro. Só usa `node:*` e o próprio `dist/`.
//
// Uso: npm run build && npm run smoke:adoption
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const at = (...parts) => join(root, ...parts);

const failures = [];
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${!ok && detail ? ` -- ${detail}` : ""}`);
  if (!ok) failures.push(label);
};

function readExample(name) {
  return JSON.parse(readFileSync(at("examples", name), "utf8"));
}

function runCli(...args) {
  const stdout = execFileSync(process.execPath, [at("dist", "src", "cli", "pibras-cli.js"), ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(stdout);
}

const requiredBuild = ["dist/types/mbras.js", "dist/src/core.js", "dist/src/cli/pibras-cli.js"];
const missing = requiredBuild.filter((p) => !existsSync(at(p)));
if (missing.length > 0) {
  console.error(`dist/ incompleto (${missing.join(", ")}). Rode "npm run build" antes do smoke.`);
  process.exit(2);
}

// 1. Imports limpos em Node ESM.
let types;
try {
  types = await import(pathToFileURL(at("dist", "types", "mbras.js")).href);
  check("import dist/types/mbras.js", typeof types.Property?.safeParse === "function");
} catch (error) {
  check("import dist/types/mbras.js", false, String(error));
}
try {
  const core = await import(pathToFileURL(at("dist", "src", "core.js")).href);
  check("import dist/src/core.js", Object.keys(core).length > 0);
  check("core.js não expõe servidor nem CLI", !("PibrasCLI" in core) && !("runPibrasCli" in core));
} catch (error) {
  check("import dist/src/core.js", false, String(error));
}

// 2. Exemplos contra os schemas Zod compilados.
if (types) {
  const cases = [
    ["property.sample.json", "Property"],
    ["listing.masked.sample.json", "Listing"],
    ["exposure-policy.sample.json", "ExposurePolicy"],
  ];
  for (const [file, entity] of cases) {
    const result = types[entity].safeParse(readExample(file));
    const detail = result.success ? "" : JSON.stringify(result.error.issues.slice(0, 3));
    check(`${file} válido como ${entity}`, result.success, detail);
  }
}

// 3. CLI compilada, via processo filho.
try {
  const validated = runCli("validate", at("examples", "property.sample.json"));
  check("cli validate property.sample.json", validated.success === true && validated.failed === 0);
} catch (error) {
  check("cli validate property.sample.json", false, String(error));
}
try {
  const imported = runCli("import-csv", at("examples", "import-batch.sample.csv"));
  check(
    "cli import-csv import-batch.sample.csv (3 linhas, 0 DLQ)",
    imported.success === true && imported.total_processed === 3 && imported.failed === 0,
    `total_processed=${imported.total_processed} failed=${imported.failed}`,
  );
} catch (error) {
  check("cli import-csv import-batch.sample.csv", false, String(error));
}

if (failures.length > 0) {
  console.error(`\nSmoke de adoção falhou (${failures.length}): ${failures.join("; ")}`);
  process.exit(1);
}
console.log("\nSmoke de adoção OK.");
