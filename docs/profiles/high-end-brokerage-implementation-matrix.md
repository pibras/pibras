# Matriz de implementação — High-End Brokerage Profile

## Metadados

| Campo | Valor |
|---|---|
| Tipo | Matriz informativa de cobertura |
| Status | Draft |
| Efeito normativo | Nenhum |
| Data | 2026-08-20 (atualizada em 2026-12-01, linhas do avaliador, empacotamento, CLI e crosswalks conferidas contra `b253ca4`, Onda 2) |
| Base normativa | PIBRAS v0.2, aceito via [PIBRAS-RFC-001](../rfcs/accepted-001-v0.2-reconciliation.md) (2026-08-21) |
| Licença | CC BY 4.0 (texto), na licença dual `Apache-2.0 AND CC-BY-4.0` adotada em 2026-08-23 ([`licenses/APPLICABILITY.md`](../../licenses/APPLICABILITY.md)) |
| Finalidade | Rastreabilidade; não certificação |

## Como ler

- **Baseline vigente:** parte da baseline técnica atual.
- **Candidato v0.2:** implementado em alguma superfície, ainda não promovido.
- **Parcial/operacional:** cobertura incompleta ou não alinhada entre superfícies.
- **Ausente; depende de RFC:** não existe no core.
- **Bloqueado preventivamente:** trabalho retido até decisão externa.

Um gate verde prova somente as regras que ele implementa. `scripts/check_contract_parity.py` cobre seis classes de divergência (`PIBRAS-PAR-001` a `006`) e não prova paridade exaustiva de entidades, enums, tipos, nullability, defaults, FKs ou constraints.

## Matriz

| Capacidade | Estado atual | Evidência | Limites / próxima ação |
|---|---|---|---|
| `Building -> Unit -> Property -> Listing` | Baseline vigente | `types/mbras.ts`, `schema/mbras.schema.json`, `db/schema.sql` | `Unit.building_id` opcional é intencional. |
| Gates de paridade | Implementado com escopo limitado | `scripts/check_contract_parity.py` | As classes cobertas passam; não declarar “paridade completa”. |
| `Money { amount, currency }` | Parcial | DDL `BIGINT`; Zod `number().int()` | Definir limite safe integer e settlement via RFC. |
| Entity resolution | Candidato v0.2 alinhado | `docs/entity-resolution.md`, `src/dedupe/matcher.ts`, fixtures `unit.*` | Thresholds 0.95/0.75; validar desempenho com dados representativos. |
| Survivorship | Parcial/operacional | `src/survivorship/*`, `ingestion_record`, `pending_change` | Falta fluxo transacional e revisão ponta a ponta. |
| `ExposurePolicyEvaluator` | Candidato v0.2 alinhado às regras de precedência; cobertura de CBAC parcial | `src/policy/evaluator.ts`; testes `E3-03` e `E3-01`/`E3-02` em `tests/types/security-and-privacy-hardening.test.ts`; `tests/golden/exposure-policy.default-deny.json`. Reproduzir com `node --experimental-strip-types --test tests/types/security-and-privacy-hardening.test.ts` (ou `npm run test:types`). | Reproduz as 5 `expected_decisions` do golden (`E3-03: ... reproduces all 5 golden expected_decisions`). `conditions` são avaliadas em modo fail-closed: condição sem fato correspondente, ou valor não primitivo, é falsa (`E3-03: conditions fail closed ...`). Regras filtram por campo (`fields`, por prefixo com ponto) e resolvem por faixa de prioridade, com desempate `deny > needs_approval > mask > allow` e `applied_rule_ids` (`E3-03: priority 10 allow beats priority 0 deny ...`, `E3-03: tie-break ...`). Limites que permanecem: o resultado não é o tipo `PolicyDecisionResult`, que não existe no schema (padrão v0.2, §20); com `audit_sensitive_reads` ativo (só `false` desliga), o avaliador devolve `audit_events` para leituras autorizadas de campos sensíveis, mas não grava o evento em `audit_log` (o enum `AuditChangeType` ganhou `read`); os fatos de `conditions` vêm do chamador, sem derivação própria. Não use o avaliador como prova de conformidade da sua implementação: a semântica normativa é a de `docs/exposure-policy.md`, exercida pelo runner Python (`uv run scripts/validate_conformance.py`). |
| `property_public` | Limite estático endurecido | `db/schema.sql` | Consulta bases, exige listing público explícito e reduz geografia; política contextual permanece no engine. |
| schema.org P4a | Candidato executável | mapping, exporter e fixtures `schema-org.*` | Gate executa round-trip e negativos; não é modelo canônico. |
| RESO P4b | Bloqueado preventivamente | `mappings/reso-to-pibras.md` | Potencial incompatibilidade de licença requer revisão jurídica; candidatos não normativos. |
| Offer FSM | Ausente; depende de RFC | `offer` básico apenas no DDL | `docs/rfcs/draft-offer-fsm.md`. |
| Split settlement | Ausente; depende de RFC | Nenhum contrato core | `docs/rfcs/draft-money-settlement.md`. |
| Presentation Context / AST | Ausente; depende de RFC | Avaliador atual sem AST | `docs/rfcs/draft-presentation-context.md`. |
| Publicação como padrão aberto | Parcial: gates `identity`, `rfc` e `legal` aprovados; release pendente | `governance/release-policy.yaml` (`phase: legal_approved`; RFC-001 em 2026-08-21; licença dual em 2026-08-23), `LICENSE`. Verificar com `uv run scripts/validate_release_policy.py governance/release-policy.yaml`. | Os três gates têm um único aprovador registrado, sem revisão independente. Não há tag/release assinado nem os estágios `rc`/`final`. |
| Empacotamento npm / Python | Preparado, não publicado | `package.json` (`exports`, `bin`, `files`, `publishConfig`), `tsconfig.build.json`, `scripts/smoke_adoption.mjs`. Verificar com `npm run build`, `npm pack --dry-run` e `npm run smoke:adoption`. | `private: true`; nome/escopo público a decidir. `bin.pibras` aponta para `./dist/src/cli/pibras-cli.js`, gerado de `src/cli/pibras-cli.ts`, que tem shebang `#!/usr/bin/env node`; a execução direta resolve symlinks via `realpathSync`. O CI (job `contracts`) roda `npm run build`, `npm pack --dry-run --json` e `scripts/smoke_adoption.mjs`. Nada disso publica o pacote: o binário só existe depois do build. `exports` inclui `./core`. `pyproject.toml` sem `[build-system]`; pins exatos de runtime. |
| CLI `pibras` (`validate`, `import-csv`, `import-kenlo`, `import-xml`, `generate-feed`) | Parcial: funciona via `npm run cli` e pelo `bin` compilado em `dist/`; pacote não publicado | `src/cli/pibras-cli.ts`; testes `E4-23: RFC 4180 parser ...`, `E4-23: CSV import maps quoted prices and sends bad rows to the DLQ`, `E4-23: Windows-1252 CSV exports are decoded` e `E6-09: validate and generate-feed commands` em `tests/types/runtime-hardening.test.ts`. Reproduzir com `npm run cli -- import-csv examples/import-batch.sample.csv` e `npm run cli -- validate examples/property.sample.json`. | `import-csv` usa parser RFC 4180 (aspas, delimitador `,` ou `;` detectado, quebras de linha embutidas, BOM, Windows-1252) e envia linhas corrompidas para a fila de falhas. `validate` detecta `Property` (e `Unit` dentro de um envelope `{ property, unit }`) e, com `validate --entity <Schema>`, cobre **todas as entidades Zod** exportadas por `types/mbras.ts` (`Listing`, `ExposurePolicy`, `DataSubjectRequest` etc.). O mapper genérico lê `tipo` e `finalidade`, mas **não** mapeia `codigo` (`code: null`, `external_ids: []`). |
| Crosswalks de fornecedores (Kenlo, ZAP/VRSync, CSV) | Informativo, sincronizado com `b253ca4`; lacunas restantes documentadas | `mappings/kenlo-to-pibras.md`, `mappings/zap-vrsync-to-pibras.md`, `examples/import-batch.sample.csv`. Testes `E4-06`, `E4-07`, `E4-10`, `E4-21` em `tests/types/runtime-hardening.test.ts`. Reproduzir com `npm run cli -- import-kenlo\|import-xml <arquivo>`. | Corrigidas: K1, K2, K4, K5, K6, K7 e Z1-Z4, Z7, Z9-Z11. Restam K3, K8, K9 e Z5, Z6, Z8. Os exemplos numéricos dos crosswalks ainda **não** são executados por um teste automático; qualquer teste que os fixe é trabalho futuro. Vista e outros fornecedores sem mapper. |

## Regra de atualização

Cada alteração deve citar o comando/teste que sustenta o novo status. Ausência de finding não deve ser convertida em cobertura não implementada pelo checker.
