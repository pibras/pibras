# Versionamento do PIBRAS

## Fonte normativa vigente

**[`docs/PIBRAS-STANDARD-v0.2.md`](PIBRAS-STANDARD-v0.2.md) é a única fonte
normativa vigente**. Foi aceita via
[PIBRAS-RFC-001](rfcs/accepted-001-v0.2-reconciliation.md) em 2026-08-21.

- Os documentos normativos complementares marcados como "Normativo v0.2" no
  índice do `README.md` (`exposure-policy.md`, `lgpd.md`,
  `privacy-operations.md`, `entity-resolution.md`) detalham a v0.2 e têm a
  mesma autoridade dentro do seu escopo.
- Os contratos executáveis (`schema/mbras.schema.json`, `types/mbras.ts`,
  `db/schema.sql`, `openapi.yaml`) implementam a v0.2. Os nomes de
  `schema/mbras.schema.json` e `types/mbras.ts` são caminhos de
  compatibilidade v1, preservados até a v2.0. Eles **não** indicam versão
  v0.1.0.
- [`docs/PROPERTY-STANDARD-v0.1.md`](PROPERTY-STANDARD-v0.1.md) é **baseline
  histórica e de compatibilidade v1**. Explica a origem dos artefatos e a
  janela de compatibilidade, mas **não decide conflitos**.
- [`docs/PIBRAS-STANDARD-v0.1.md`](PIBRAS-STANDARD-v0.1.md) é o documento
  fundador, mantido apenas como histórico.

**Conflitos.** Uma divergência entre a prosa da v0.2 e um contrato executável
é defeito do padrão. Abra uma issue: a correção segue a classificação semântica
abaixo, como PATCH ou via RFC. Enquanto ela não sai, payloads são validados
pelos contratos executáveis verificados em CI.

## Estados dos documentos

| Estado | Significado | Pode orientar implementação? |
|---|---|---|
| Fundador / histórico | Registra a visão original e as decisões que explicam o projeto. | Só como contexto. Não decide conflitos técnicos. |
| Baseline histórica / compatibilidade | Versão técnica anterior, preservada para migração e leitura de dados legados. | Só para compatibilidade e migração. Não decide conflitos. |
| Draft (RFC) | Proposta em `docs/rfcs/draft-*.md`, sem efeito normativo. | Não. |
| Aceito | RFC aprovada e refletida em docs, schema, tipos, DDL, exemplos e testes. | Sim. É o padrão vigente. |
| Superseded | Substituído por versão aceita posterior. | Só para compatibilidade, dentro da janela declarada. |

## Versões

| Versão | Status | Referência |
|---|---|---|
| v0.1 | Fundador / histórico | `docs/PIBRAS-STANDARD-v0.1.md` |
| v0.1.0 | Baseline histórica / compatibilidade v1 | `docs/PROPERTY-STANDARD-v0.1.md`. Artefatos técnicos da época na tag `pibras-baseline` (commit `5c18963`, 2026-07-10) |
| **v0.2** | **Aceito: padrão vigente** | `docs/PIBRAS-STANDARD-v0.2.md` e normativos complementares; contratos `schema/mbras.schema.json`, `types/mbras.ts`, `db/schema.sql`, `openapi.yaml`; De/Para `mappings/v0.1.0-code-to-v0.2.md`; migração [`docs/migrations/v0.1.0-to-v0.2.md`](migrations/v0.1.0-to-v0.2.md). Aceito via [PIBRAS-RFC-001](rfcs/accepted-001-v0.2-reconciliation.md) em 2026-08-21 |

A v0.2 ainda não tem tag de release pública. A tag `v0.2.0-internal.1`
(commit `0c571c4`, 2026-07-14) é interna e anterior à aceitação, e não
representa a v0.2 aceita. O histórico de mudanças está em
[`CHANGELOG.md`](../CHANGELOG.md).

## Regra de promoção

Um draft só vira padrão aceito quando **todos** os itens abaixo existem. A
aceitação segue os critérios de [`RFC_PROCESS.md`](../RFC_PROCESS.md#critérios-de-aceitação).

```txt
1. RFC aprovada conforme RFC_PROCESS.md, com review_reference imutável.
2. README atualizado (índice de autoridade).
3. De/Para completo para campos e entidades afetados.
4. Guia de migração em docs/migrations/ para toda mudança breaking.
5. JSON Schema atualizado.
6. Tipos Zod/TypeScript atualizados.
7. DDL Postgres atualizado.
8. Exemplos positivos atualizados.
9. Exemplos negativos ou golden tests adicionados.
10. Comando de verificação documentado e executado (`uv run scripts/validate_conformance.py`).
11. OpenAPI validado quando a mudança afetar superfície de API.
12. CHANGELOG.md atualizado.
```

## Política de compatibilidade

Durante a v0.2 (janela v0.1.0 → v0.2):

- `property.code` continua aceito como alias de compatibilidade.
- `external_ids[]` é o alvo canônico para códigos de terceiros.
- `Owner` e `property_owners` continuam compatíveis.
- `Party` e `Ownership` são o alvo canônico.
- `Neighborhood` continua compatível.
- `Geography` é o alvo canônico mais amplo.
- `ExposureRule` continua compatível.
- `ExposurePolicy` é o alvo canônico para decisão de autorização.
- `ingestion_record` e `pending_change` continuam como trilhas operacionais.
- `ImportSource`, `ImportBatch` e `ImportMapping` entram como metadados de orquestração.
- O runner de conformidade `scripts/validate_conformance.py` é obrigatório para promover fixtures golden.
- Os caminhos `schema/mbras.schema.json` e `types/mbras.ts` não podem ser removidos antes da v2.0.

Remoções só podem acontecer em versão posterior, com migração documentada em
`docs/migrations/`.

## Versionamento semântico

```txt
MAJOR: quebra consumidores ou remove compatibilidade.
MINOR: adiciona entidades, campos opcionais, mappings ou políticas compatíveis.
PATCH: corrige documentação, exemplos, enums ou validações sem mudar contrato.
```

Enquanto o projeto estiver abaixo de `1.0.0`, toda mudança precisa declarar seu
impacto de compatibilidade. Os pré-requisitos de governança para `1.0.0` estão
em [`GOVERNANCE.md`](../GOVERNANCE.md#pré-requisitos-para-v100).
