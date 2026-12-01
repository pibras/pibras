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
- Remediação M1-M6 da implementação de referência e do CI (`5ca1228`). **As
  mudanças de comportamento que afetam consumidores estão em "Mudanças de
  comportamento" mais abaixo.**
  - Avaliador de política (`src/policy/evaluator.ts`): `conditions` avaliadas
    em modo fail-closed, regras filtradas por campo, resolução por faixa de
    prioridade com desempate `deny > needs_approval > mask > allow`, ids das
    regras aplicadas, piso de campos sensíveis em canais externos e portão de
    aprovação (testes `E3-01`, `E3-02`, `E3-03`).
  - API de referência (`src/api/server.ts`): autenticação por bytes UTF-8 sem
    lançar exceção, falha fechada sem token configurado, limite de corpo de
    1 MiB com `413`, `400` para corpo vazio ou malformado e `500` sem vazamento
    de detalhe (testes `E3-04`, `E3-10`, `E3-11`).
  - Deduplicação (`src/dedupe/`): unidades com números distintos no mesmo
    endereço nunca se fundem automaticamente, correspondência heurística sem
    confirmação de unidade para em `needs_review`, empates próximos forçam
    revisão, chaves-placeholder e hashes não informativos são recusados e a
    matrícula só casa dentro do mesmo cartório (testes `E4-01`, `E4-02`,
    `E4-04`, `E4-05`, `E4-19`).
  - Survivorship (`src/survivorship/`): edições manuais são autoritativas, nulos
    de fontes mais fracas não apagam valores, e status, moeda e valores
    inválidos de CRM são rejeitados antes da arbitragem (testes `E4-13`,
    `E4-14`, `E4-15`).
  - Ingestão: fila de falhas (DLQ) com estados terminais protegidos e
    recuperação de leases expirados, `next_poll_at` respeitado e circuit
    breaker com recuperação half-open (testes `E4-11`, `E4-12`).
  - Mídia: o uploader preserva o escopo do prédio, rejeita travessia de
    caminho e usa host neutro configurável (`https://media.pibras.invalid`); o
    processador remove EXIF em canais públicos (testes `E4-20`, `E4-21`).
  - `package.json`: `exports`, `main`/`types`, `files`, `publishConfig` com
    provenance, `build`/`prepack` e `tsconfig.build.json`. O pacote continua
    `private: true`.
  - CI (`.github/workflows/ci.yml`), no job `contracts`: `uv lock --check`,
    verificação do hash do plano contra `governance/plan-lock.json`,
    `scripts/check_deep_contract_parity.py`, `scripts/qa/task-3.sh`,
    `shellcheck scripts/qa/*.sh` e `tests/postgres/property_public.sql`
    aplicado a um PostgreSQL 16 limpo. A verificação de SHA-256 de
    `LICENSE-CODE`/`LICENSE-DOCS` roda por `validate_release_policy.py`.
  - `docs/PIBRAS-STANDARD-v0.2.md` §7.1/§14.2.1 e `docs/REVIEW-FOLLOWUP.md`: a
    contagem de `x-pii` é 14 anotações, verificável por
    `grep -c '"x-pii": true' schema/mbras.schema.json`, e as referências por
    número de linha foram trocadas por nomes (`$defs/...`).
  - `README.md`, `docs/profiles/high-end-brokerage-implementation-matrix.md`,
    `mappings/kenlo-to-pibras.md`, `mappings/zap-vrsync-to-pibras.md`,
    `mappings/portal-feed-notes.md`, `docs/REPOSITORY.md`,
    `licenses/APPLICABILITY.md` e `docs/rfcs/accepted-001-v0.2-reconciliation.md`
    sincronizados com `5ca1228`: alertas obsoletos removidos (`import-csv`,
    avaliador, `VERSIONING.md`, symlink, `validate`), crosswalks reduzidos às
    lacunas reais (K3, K8, K9, Z5, Z6, Z8), tabela de controles do CI
    reescrita, erratas N7 e N9 fechadas e registro retroativo de metadados da
    RFC-001 (N10).
  - `CONTRIBUTING.md`: a seção "Verificação canônica" espelha todos os passos
    do CI.
  - `licenses/APPLICABILITY.md`: `NOTICE` incluído na regra 3,
    `tsconfig.build.json` na regra 10 e `CODE_OF_CONDUCT.md` na regra 15.
    Registro de ratificação da revisão de 2026-12-01.
- Endurecimento profundo da Onda 2 (`b253ca4`, eixos E1-E6). As entregas estão
  em "Added"; as mudanças que apertam contrato ou comportamento são:
  - **Contrato:** `SharingEvent.payload_digest` passa a exigir o formato
    `sha256:` seguido de 4 a 64 hex minúsculos (JSON Schema, Zod e DDL). Um
    digest em outro formato, aceito antes, agora é rejeitado.
  - **Contrato:** `AuditChangeType` ganha `read` (enum do JSON Schema, Zod e
    `audit_change_type` do DDL). Consumidores que fazem `switch` exaustivo sobre
    o enum precisam tratar o novo valor.
  - **Contrato:** `MediaAsset.checksum` passa a significar hash criptográfico do
    arquivo (dedupe exato); o hash perceptual tem campo próprio
    (`MediaAsset.perceptual_hash`).
  - **DDL:** `price_history`, `status_history`, `audit_log` e `sharing_event`
    rejeitam `UPDATE`, `DELETE` e `TRUNCATE`; a FK de `price_history` e
    `status_history` para `property` é `ON DELETE RESTRICT` (imóvel com trilha
    é arquivado, não apagado).
  - **DDL:** `property_public.updated_at` passa a vir só do `Listing` público, para
    que edições internas de imóvel, unidade ou prédio não vazem pela data; a view
    ganha `security_barrier`.
  - **DDL:** novas restrições `uq_unit_matricula_survivor` (matrícula única entre
    unidades sobreviventes), `uq_property_external_id_value` (um identificador
    externo aponta para um único imóvel), `document_has_subject` (documento
    sem imóvel, unidade ou titular é rejeitado) e FK real de
    `party.retention_policy_id`. Num banco existente, dados que violem essas
    regras precisam ser corrigidos antes de aplicá-las.
  - Documentação sincronizada com `b253ca4`: `README.md`, `docs/REPOSITORY.md`,
    `CONTRIBUTING.md`, `.github/PULL_REQUEST_TEMPLATE.md`,
    `docs/profiles/high-end-brokerage-implementation-matrix.md`,
    `docs/migrations/v0.1.0-to-v0.2.md`, `docs/PIBRAS-STANDARD-v0.2.md`,
    `mappings/kenlo-to-pibras.md`, `mappings/zap-vrsync-to-pibras.md`,
    `mappings/portal-feed-notes.md` e `tests/README.md`. O `tests/README.md`
    deixa de listar o avaliador TS como divergente: ele já falha fechado desde
    a remediação M1-M6, e o cross-check dessa regra roda sem `todo`.

### Mudanças de comportamento

Estas mudanças alteram a **saída** dos mappers e do gerador de feed. Quem
consome esses resultados deve revisá-las. As desta lista não alteram o contrato
do JSON Schema, do DDL ou da OpenAPI; as mudanças de contrato da Onda 2 estão
descritas em "Changed".

- **Tipo de imóvel desconhecido** vira `other`, com o aviso
  `property_type_unrecognized` em `audit.data_quality.warnings`. Antes virava
  `apartment` em silêncio. Vale para o CSV genérico, a Kenlo e o ZAP.
- **Cidade e UF ausentes** passam a ser `null`. Antes recebiam `"São Paulo"` e
  `"SP"`. A UF vem de uma tabela fechada (`São Paulo` -> `SP`, valor
  desconhecido -> `null` com o aviso `state_unrecognized`). Antes era truncada
  (`"São Paulo"` -> `"SÃ"`).
- **ZAP:** `Property.published` é sempre `false`. Antes era `true`. O status
  passa a ser lido do feed.
- **Kenlo:** `Property.published` só é `true` quando o status é informado e
  reconhecido como disponível. Há **uma única capa** por imóvel, e
  `media_rights` deixa de ser atribuído (antes `"licensed"`).
- **Status** informado e desconhecido vira `draft`, com o aviso
  `status_unrecognized`.
- **Preço pt-BR** sem centavos (`R$ 1.500.000`) é lido como `150000000`
  centavos. Antes o ponto era tratado como decimal. Valores ambíguos, negativos
  ou fora do inteiro seguro viram `undefined`, nunca `NaN`.
- **Feed de portal:** `<Price>` preserva os centavos
  (`125050` -> `1250.50`). Antes era emitido em reais inteiros, com
  `toFixed(0)`. Um parser de feed que espere apenas inteiros precisa ser
  revisado.
- **`import-csv`:** o delimitador (`,` ou `;`) é detectado, aspas e quebras de
  linha embutidas são respeitadas, e linhas corrompidas vão para a fila de
  falhas com `CORRUPT_PAYLOAD`. Antes a linha era dividida por vírgula.

### Added

Onda 2 (`b253ca4`). `CODE_OF_CONDUCT.md`, `NOTICE`, `.github/CODEOWNERS`,
`.github/PULL_REQUEST_TEMPLATE.md` e `tests/contracts/test_governance_docs.py`,
também desta onda, estão registrados mais abaixo.

- Banco de dados:
  - `db/migrations/v0.1.0-to-v0.2/001_reconcile.sql`: SQL executável das
    mudanças breaking B1 a B5 e do endurecimento H, em uma transação e
    idempotente (cada bloco confere o catálogo antes de agir). Nenhum job do CI
    o executa; o guia `docs/migrations/v0.1.0-to-v0.2.md` foi reescrito para
    apontá-lo como fonte executável. `tests/contracts/test_deep_parity.py` falha
    se as funções e a view copiadas nele divergirem de `db/schema.sql`.
  - Endurecimento H em `db/schema.sql`: trilhas append-only (`audit_log`,
    `price_history`, `status_history`, `sharing_event`; `UPDATE`, `DELETE` e
    `TRUNCATE` rejeitados), trigger `trg_property_history` que grava histórico
    de preço e status, papel `pibras_public_reader` com `SELECT` apenas em
    `property_public`, trigger de soma de participação em `ownership` com
    `check_violation` e exclusão de vínculos encerrados.
  - `tests/postgres/governance.sql`: teste comportamental dessas regras em
    PostgreSQL 16, em uma transação revertida. Cada regra tem um controle
    positivo e casos negativos com o `SQLSTATE` exato. Roda no CI após o
    `db/schema.sql`.
- Contrato (JSON Schema, Zod, DDL e, onde aplicável, OpenAPI):
  - `AuditChangeType: read`, para leitura sensível auditada
    (`ExposurePolicy.audit_sensitive_reads`); `old_value` e `new_value` nunca
    copiam o valor lido.
  - `MediaAsset.perceptual_hash`: 64 bits em 16 hex minúsculos, com índice
    parcial no DDL, para dedupe visual (distinto de `checksum`).
  - `DataSubjectRequest.subject_ref_hash`: preserva a prova do pedido depois
    que a eliminação física anula `party_id`. `subject_ref_hash` de
    `AutomatedDecisionRecord` passa a opcional, mas obrigatório quando a
    decisão afeta materialmente o titular.
  - `Listing.price_display` e `address_display` passam a restringir a
    projeção: o `ExposurePolicyEvaluator` aceita `ListingDisplayInput`
    (`price_display`, `address_display`, `exposure_level`, este último só
    endurece) e `FeedItemInput` aceita `listing?`, de modo que um listing
    `on_request` não emite preço numérico no feed.
- Implementação de referência:
  - `syncToTwentyCRM` (`src/distribution/twenty-crm-sync.ts`): sync de saída
    governado, com allowlist versionada, máscara, portão de aprovação e
    `SharingEvent` pelo mesmo helper do `FeedDispatcher`. Negado devolve payload
    `null` e evento `blocked`.
  - `runIngestionCycle` (`src/ingestion/cycle.ts`), que liga agendador, `RawStore`,
    mapper, matcher, arbitrador e DLQ com isolamento por item; item XML
    malformado vai para a fila como `CORRUPT_PAYLOAD`. `RawStore` e
    `InMemoryRawStore` (`src/ingestion/raw-receiver.ts`) com detecção de replay,
    e a opção `deterministic_ids` nos mappers Kenlo e ZAP (IDs derivados de
    fonte, código e digest; testes `R4-09`).
  - DLQ (`src/ingestion/dlq.ts`): `redactPii` e `redactPiiText` removem dados
    pessoais do payload e da mensagem de erro sem mutar a entrada;
    `toSafeJSON` omite a pilha e transições terminais limpam o payload (testes
    `R4-12`).
  - `src/core.ts` e o subcaminho `./core` em `exports`: núcleo puro da
    implementação, sem servidor HTTP, CLI nem integração com CRM.
  - `bin.pibras` aponta para `./dist/src/cli/pibras-cli.js`, e
    `src/cli/pibras-cli.ts` começa com `#!/usr/bin/env node`. O pacote continua
    `private: true`.
  - `pibras validate --entity <Schema>` (ver a entrada da CLI abaixo).
- Conformidade e CI:
  - `docs/CONFORMANCE.md`: níveis de conformidade, independentes de linguagem, e
    como cada implementador comprova cada nível com o corpus golden.
  - `scripts/smoke_adoption.mjs` (`npm run smoke:adoption`): prova que o `dist/`
    é consumível em Node ESM puro.
  - CI, job `contracts`: `npm run build`, `npm pack --dry-run --json` e
    `node scripts/smoke_adoption.mjs`; `tests/postgres/governance.sql`; e
    `actions/upload-artifact` do manifesto de `scripts/qa/task-3.sh` (antes
    escrito em `$RUNNER_TEMP` e descartado).
  - Meta-testes dos gates: `tests/contracts/test_conformance_runner.py`
    (mutação de cópias do DDL, de fixtures e de um repositório git descartável,
    para provar que o runner falha quando deve) e
    `tests/contracts/test_deep_parity.py` (cada mutação isolada dos contratos
    exige exatamente as regras `DEEP-*` esperadas).
  - Cross-check TS contra o corpus golden (`tests/types/golden-cross-check.test.ts`)
    e duas fixtures negativas novas (`DataSubjectRequest` sem `due_at` e feed
    com preço numérico vazado).
- `MAINTAINERS.md`, `CONTRIBUTING.md` (verificação canônica e DCO 1.1),
  `SECURITY.md` e este `CHANGELOG.md`.
- `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1), `NOTICE` (atribuição
  Apache-2.0 e CC BY 4.0), `.github/CODEOWNERS` e
  `.github/PULL_REQUEST_TEMPLATE.md` (checklist de `CONTRIBUTING.md` e DCO).
  O handle de `CODEOWNERS` não está verificado (ver o comentário no arquivo).
- `tests/contracts/test_governance_docs.py`, executado por `uv run pytest`:
  rastreabilidade RFC-001 -> guia de migração, cobertura de licença de todo
  arquivo rastreado e presença dos arquivos comunitários obrigatórios.
- `SECURITY.md`: processo alternativo de contato quando o reporte privado do
  GitHub estiver indisponível.
- CLI de referência (`src/cli/pibras-cli.ts`): comando `validate` (detecta
  `Property` e `Unit`; com `--entity <Schema>`, valida contra **qualquer
  entidade Zod** exportada por `types/mbras.ts`, como `Listing`,
  `ExposurePolicy`, `DataSubjectRequest` e `Party`), comando `generate-feed`,
  parser CSV RFC 4180 com delimitador detectado, BOM e fallback Windows-1252
  (testes `E4-23`, `E6-09`).
- Serviço de privacidade (`src/privacy/dsar-service.ts`): prazo LGPD de 15 dias
  para DSAR, plano de propagação por parceiro, anonimização, cumprimento de
  exclusão com prova, avaliação de retenção com `legal_hold`, revisão de
  decisão automatizada e auditoria de leitura sensível (testes `E3-06`).
- `scripts/check_deep_contract_parity.py`: paridade estrutural JSON Schema x Zod
  x DDL x OpenAPI (`DEEP-VER`, `DEEP-ENUM`, `DEEP-MNY`, `DEEP-ENT`, `DEEP-TS`,
  `DEEP-SQL`, `DEEP-PII`).
- Exemplos neutros em `examples/` (imóvel interno, listing mascarado, projeção
  pública, política de exposição e lote CSV) e fixtures golden negativas:
  vazamento de preço mascarado, feed com endereço ou preço vazado,
  deduplicação abaixo do limiar, escrita direta de fonte menos confiável,
  condição de política desconhecida e DSAR com status inválido.
- Testes TypeScript de endurecimento (`tests/types/runtime-hardening.test.ts`,
  `security-and-privacy-hardening.test.ts`,
  `policy-and-mapper-regressions.test.ts`).
- Superfície OpenAPI ampliada (`openapi.yaml`) e validador ampliado
  (`scripts/validate_openapi.py`).

### Fixed

- Scanner XML do conector ZAP em tempo linear, com CDATA e entidades
  decodificados uma vez, em vez de expressões regulares; XML hostil não trava
  o importador (teste `E4-10`).
- Parser de área do CSV preserva dígitos que colidem com o sufixo de unidade e
  se mantém linear com espaços adversariais (testes de regressão em
  `policy-and-mapper-regressions.test.ts`).
- Fotos do ZAP só vêm de blocos de mídia, só `http(s)`, e itens de vídeo ou
  tour são ignorados. URLs `javascript:` da Kenlo são descartadas.
- Comparação do token da API por bytes UTF-8, sem exceção para tokens
  multibyte de mesmo comprimento UTF-16 (testes `E3-11`).
- Crosswalks e README que descreviam como defeitos o que o código já corrige
  (ver "Changed").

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
