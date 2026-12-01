// Barrel do núcleo puro da implementação de referência PIBRAS.
//
// Não reexporta o servidor HTTP (`api/server.ts`), a CLI (`cli/pibras-cli.ts`)
// nem a integração opcional com CRM (`distribution/twenty-crm-sync.ts`).
// Consumir `pibras-standard/core` não executa efeitos colaterais nem abre
// dependência circular: nenhum módulo abaixo importa `index.ts`.
export * from "./ingestion/raw-receiver.ts";
export * from "./ingestion/dlq.ts";
export * from "./ingestion/polling-scheduler.ts";
export * from "./ingestion/cycle.ts";
export * from "./ingestion/mappers/generic-csv-mapper.ts";
export * from "./ingestion/mappers/kenlo-mapper.ts";
export * from "./ingestion/mappers/zap-xml-mapper.ts";
export * from "./dedupe/normalizer.ts";
export * from "./dedupe/matcher.ts";
export * from "./survivorship/field-authority.ts";
export * from "./survivorship/arbitrator.ts";
export * from "./media/uploader.ts";
export * from "./media/processor.ts";
export * from "./media/phash.ts";
export * from "./policy/evaluator.ts";
export * from "./privacy/dsar-service.ts";
export * from "./distribution/portal-xml-generator.ts";
export * from "./distribution/feed-dispatcher.ts";
