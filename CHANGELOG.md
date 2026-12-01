# Changelog

Todas as mudanças relevantes do padrão PIBRAS são registradas aqui.

O formato segue [Keep a Changelog 1.1.0](https://keepachangelog.com/pt-BR/1.1.0/).
O versionamento segue `docs/VERSIONING.md`: SemVer, e abaixo de `1.0.0` toda
mudança declara seu impacto de compatibilidade. As versões do padrão (v0.1.0,
v0.2) são independentes do campo `version` de `package.json` e `pyproject.toml`.

## [Unreleased]

### Changed

- Remediação de governança e consistência normativa pós-aceitação (rodada
  `pibras-improve-20261201-0057`, eixo E1):
  - `docs/VERSIONING.md`: `docs/PIBRAS-STANDARD-v0.2.md` passa a ser a única
    fonte normativa vigente, e `docs/PROPERTY-STANDARD-v0.1.md` passa a
    baseline histórica / compatibilidade v1.
  - `docs/PIBRAS-STANDARD-v0.2.md`:
    - cabeçalho de aceitação;
    - convenção normativa (BCP 14);
    - classificação de seções normativas e informativas;
    - tabela de status dos entregáveis do MVP;
    - registro do bloqueio jurídico do mapeamento RESO;
    - §2.5, §3.3, §16 e §20 atualizados após a aceitação.
  - `docs/migrations/v0.1.0-to-v0.2.md`: guia completo com as 5 mudanças
    breaking e as aditivas, auditoria pré-migração, SQL de migração e rollback.
  - `RFC_PROCESS.md`:
    - critérios de aceitação;
    - nomenclatura `draft-*` → `review-NNN-*` → `accepted-NNN-*`;
    - `review_reference` imutável;
    - janela pública mínima de 14 dias;
    - regra interina de mantenedor único, com transição obrigatória para dois
      ou mais mantenedores independentes antes da v1.0.0.
  - `GOVERNANCE.md`:
    - status real dos gates;
    - pré-requisitos para v1.0.0 (inclui parecer jurídico externo);
    - política de conflito de interesses;
    - transparência sobre a identidade `pibras.ibvi.ai`.
  - `LICENSE`: licenciante nomeado, forma de atribuição CC BY e nota sobre
    contribuições (DCO).
  - `licenses/APPLICABILITY.md`: regras de caminho com precedência explícita,
    sem sobreposição, e verificação de hash de `LICENSE-CODE`/`LICENSE-DOCS`.
  - `docs/REPOSITORY.md`, `docs/REVIEW-FOLLOWUP.md` e
    `docs/rfcs/accepted-001-v0.2-reconciliation.md`: estado real e notas de
    verificação.

### Added

- `MAINTAINERS.md`, `CONTRIBUTING.md` (verificação canônica e DCO 1.1),
  `SECURITY.md` e este `CHANGELOG.md`.

## [v0.2] - 2026-08-21

Aceita como padrão vigente via PIBRAS-RFC-001 (PR #9, commit `dfe3337`). Ainda
não tem tag de release pública. A tag `v0.2.0-internal.1` (commit `0c571c4`) é
interna e anterior à aceitação. O guia de migração é
`docs/migrations/v0.1.0-to-v0.2.md`.

### Breaking (writers de banco e consumidores específicos)

- `audit_log.change_type`: `TEXT` passa ao enum `audit_change_type NOT NULL`
  (`d36f7e2`).
- `audit_log.trust_tier`: `CHECK (trust_tier BETWEEN 1 AND 6)` (`d36f7e2`).
- `ownership`: XOR `num_nonnulls(unit_id, property_id) = 1` e trigger
  diferido que limita a soma da participação a 100% (`f7b9ad8`).
- `media_asset`: `scope = 'listing'` passa a exigir a nova coluna
  `listing_id` (`f7b9ad8`).
- Superfície pública:
  - `property_full` passa a ser somente interna;
  - a publicação passa pela view `property_public`, fail-closed, com
    coordenadas reduzidas e mascaramento por listing (`f7b9ad8`, `6e58cff`).
- Zod (`3d8d01a`):
  - 10 campos required perdem o `.default()` silencioso;
  - os schemas com `additionalProperties: false` passam a `.strict()`.

### Added

- Entidades de governança operacional de privacidade (LGPD) no schema, nos
  tipos e no DDL: `processing_purpose`, `legal_basis_assessment`,
  `partner_relationship`, `field_allowlist*`, `sharing_event` (append-only),
  `dsar_propagation`, `automated_decision`, `legacy_import_qualification`
  (`0071cf7`). Semântica normativa em `docs/privacy-operations.md`.
- Projeção schema.org executável a partir de `property_public`, com
  round-trip no runner e preços em decimal exato (`13bad55`, `6e58cff`).
- Registro de decisão RESO, que deixa o crosswalk bloqueado por questão
  jurídica (`13bad55`).
- OpenAPI de referência com projeção segura (`1f72781`).
- Implementação de referência em `src/` (`3483330`, `d9ef940`):
  - ingestão bruta, CSV, Kenlo e XML ZAP;
  - deduplicação e survivorship;
  - avaliador de política;
  - gerador de feed XML;
  - sincronização com CRM;
  - API HTTP e CLI.
- Gates de paridade JSON Schema ↔ Zod ↔ DDL (`PIBRAS-PAR-005`,
  `PIBRAS-PAR-006`) e de invariantes de domínio (`248cea0`, `3d8d01a`).
- CI (`ff579f5`, `0373ebd`, `5411f62`):
  - contratos e DDL aplicado em PostgreSQL 16;
  - gates de identidade e de política de release;
  - `pip-audit`, `npm audit` e `detect-secrets`;
  - job separado para o runner de conformidade.
- Perfis e visão informativos (`docs/profiles/`, `docs/vision/`) e três RFCs
  em draft sem ID (`6e58cff`).

### Changed

- `ExposureRule.field_visibility` documenta `default: {}` no JSON Schema
  (`d36f7e2`).
- Identidade neutra (`c075ae1`, `bacbcf0`, `85d2a15`):
  - repositório canônico `github.com/pibras/pibras`;
  - host `pibras.ibvi.ai`;
  - remoção da marca do patrocinador do código neutro.

### Fixed

- Corrigido um ReDoS no parser de área da ingestão (`7ea4226`).
- `property_public` passa a consultar as tabelas base, e uma revogação tem
  efeito imediato (`6e58cff`).

### Governance

- 2026-07-10: gate `identity` aprovado.
- 2026-08-21: gate `rfc` aprovado, com a PIBRAS-RFC-001 aceita (PR #9) e o
  gate de aprovação de RFC aplicado em código (PR #8, `5b82938`).
- 2026-08-23:
  - licença dual Apache-2.0 + CC BY 4.0 adotada, e gate `legal` aprovado
    pelo mantenedor (`62f0830`), sem parecer jurídico externo;
  - lock do plano re-pinado após a ratificação de duas edições (`fdf049a`).

## [v0.1.0] - 2026-07-10

Baseline técnica, marcada pela tag `pibras-baseline` (commit `5c18963`). Os
artefatos são datados de 2026-06-18. Hoje é baseline histórica /
compatibilidade v1 (`docs/VERSIONING.md`).

### Added

- Modelo canônico `Building → Unit → Property`, com `Unit` como identidade
  física e âncora de deduplicação, e `Property` ≠ `Listing`.
- `Money { amount, currency }` com `amount` em centavos.
- Proveniência (`src_*`, `trust_tier`) e auditoria em todo registro.
- JSON Schema 2020-12 (`schema/mbras.schema.json`), Zod/TypeScript
  (`types/mbras.ts`) e DDL PostgreSQL (`db/schema.sql`).
- Entidades de transição para a v0.2:
  - `Organization` e `Tenant`;
  - `Party` e `Ownership`;
  - `Geography`;
  - `ExposurePolicy`, com `priority` e default-deny;
  - `RetentionPolicy`;
  - `DataSubjectRequest`;
  - `ImportSource`, `ImportBatch` e `ImportMapping`;
  - `external_ids[]`.
- Runner de conformidade (`scripts/validate_conformance.py`) com corpus golden
  em `tests/golden/`, e OpenAPI mínimo.
- Documentos: `docs/PROPERTY-STANDARD-v0.1.md`, `docs/PIBRAS-STANDARD-v0.1.md`
  (fundador), draft da v0.2, `GOVERNANCE.md`, `RFC_PROCESS.md` e mappings.
