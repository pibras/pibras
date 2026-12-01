# Matriz de implementação — High-End Brokerage Profile

## Metadados

| Campo | Valor |
|---|---|
| Tipo | Matriz informativa de cobertura |
| Status | Draft |
| Efeito normativo | Nenhum |
| Data | 2026-08-20 (atualizada em 2026-12-01) |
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
| `ExposurePolicyEvaluator` | Parcial/operacional | `src/policy/evaluator.ts`, fixtures de política | `conditions` não são executadas no runtime; não alegar CBAC completo. O avaliador decide por ação/papel, não por campo (`fields` só alimenta listas). Um `deny` de prioridade menor encerra a avaliação mesmo após `allow` de prioridade maior (`src/policy/evaluator.ts:103-131`), divergindo das regras 7-8 de `docs/exposure-policy.md`. A semântica normativa é exercida pelo runner Python sobre `tests/golden/exposure-policy.default-deny.json`. |
| `property_public` | Limite estático endurecido | `db/schema.sql` | Consulta bases, exige listing público explícito e reduz geografia; política contextual permanece no engine. |
| schema.org P4a | Candidato executável | mapping, exporter e fixtures `schema-org.*` | Gate executa round-trip e negativos; não é modelo canônico. |
| RESO P4b | Bloqueado preventivamente | `mappings/reso-to-pibras.md` | Potencial incompatibilidade de licença requer revisão jurídica; candidatos não normativos. |
| Offer FSM | Ausente; depende de RFC | `offer` básico apenas no DDL | `docs/rfcs/draft-offer-fsm.md`. |
| Split settlement | Ausente; depende de RFC | Nenhum contrato core | `docs/rfcs/draft-money-settlement.md`. |
| Presentation Context / AST | Ausente; depende de RFC | Avaliador atual sem AST | `docs/rfcs/draft-presentation-context.md`. |
| Publicação como padrão aberto | Parcial: gates `identity`, `rfc` e `legal` aprovados; release pendente | `governance/release-policy.yaml` (`phase: legal_approved`; RFC-001 em 2026-08-21; licença dual em 2026-08-23), `LICENSE`. Verificar com `uv run scripts/validate_release_policy.py governance/release-policy.yaml`. | Os três gates têm um único aprovador registrado, sem revisão independente. Não há tag/release assinado nem os estágios `rc`/`final`. |
| Empacotamento npm / Python | Preparado, não publicado | `package.json` (`exports`, `bin`, `files`, `publishConfig`), `tsconfig.build.json`. Verificar com `npx tsc -p tsconfig.build.json --noEmit` e `npm run build`. | `private: true`; nome/escopo público a decidir. `bin` aponta para `.ts` sem shebang e ainda não é executável como binário. `pyproject.toml` sem `[build-system]`; pins exatos de runtime. |
| Crosswalks de fornecedores (Kenlo, ZAP/VRSync, CSV) | Informativo, com lacunas medidas | `mappings/kenlo-to-pibras.md`, `mappings/zap-vrsync-to-pibras.md`, `examples/import-batch.sample.csv`. Reproduzir com `npm run cli -- import-kenlo\|import-xml <arquivo>`. | Lacunas K1-K9 e Z1-Z11 documentadas. O mapper CSV genérico ignora `codigo`/`tipo`/`finalidade`. `import-csv` divide por vírgula e corrompe campos entre aspas. Vista e outros fornecedores sem mapper. |

## Regra de atualização

Cada alteração deve citar o comando/teste que sustenta o novo status. Ausência de finding não deve ser convertida em cobertura não implementada pelo checker.
