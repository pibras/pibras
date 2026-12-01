// Barrel de compatibilidade (`pibras-standard/reference`): núcleo puro +
// integração CRM opcional + servidor HTTP + CLI. Para consumo sem servidor nem
// CLI, importe `pibras-standard/core` (src/core.ts).
export * from "./core.ts";
export * from "./distribution/twenty-crm-sync.ts";
export * from "./api/server.ts";
export * from "./cli/pibras-cli.ts";
