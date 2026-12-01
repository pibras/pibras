# PIBRAS — Portfólio Imobiliário do Brasil

Camada e padrão aberto para organizar, importar, normalizar, governar e distribuir dados imobiliários no Brasil.

**PIBRAS é o padrão; a stack é apenas uma forma de implementar.**

- **Norma vigente:** [`docs/PIBRAS-STANDARD-v0.2.md`](docs/PIBRAS-STANDARD-v0.2.md), aceita via [PIBRAS-RFC-001](docs/rfcs/accepted-001-v0.2-reconciliation.md) em 2026-08-21.
- **Contrato executável:** [`schema/mbras.schema.json`](schema/mbras.schema.json) (JSON Schema 2020-12), espelhado em [`types/mbras.ts`](types/mbras.ts) (Zod/TypeScript), [`db/schema.sql`](db/schema.sql) (PostgreSQL 16) e [`openapi.yaml`](openapi.yaml) (OpenAPI 3.1).
- **Licença:** `Apache-2.0 AND CC-BY-4.0`. Veja [Licenciamento](#licenciamento).
- **Estágio:** padrão aceito, **sem release publicado** e sem programa de certificação. Veja [Estágio atual e próximos passos](#estágio-atual-e-próximos-passos).

## Adote o PIBRAS em 15 minutos

Este roteiro leva você de um clone limpo até validar o **seu** payload e entender o que a conformidade prova.

### 1. Clone e instale (≈2 min)

O caminho de referência usa as mesmas versões do CI: Python `3.13.9` via uv `0.9.7`, e opcionalmente Node `22.22.3` com npm `10.9.8`.

```bash
git clone https://github.com/pibras/pibras.git && cd pibras
uv sync --frozen --no-default-groups   # só o necessário para validar: jsonschema + PyYAML
npm ci                                 # opcional: tipos Zod/TypeScript e implementação de referência
```

O contrato é um JSON Schema 2020-12 comum. Qualquer validador 2020-12 **com verificação de `format` ligada** (UUID, `date-time`, URI) serve; uv e Node são apenas o caminho de referência.

### 2. Valide um payload contra o schema (≈5 min)

Cada entidade canônica é um `$defs` do schema: `Property`, `Unit`, `Building`, `Listing`, `ExposurePolicy`, `Party`, `Ownership`, `MediaAsset`, `DataSubjectRequest` e outras. Troque o arquivo e a entidade pelos seus:

```bash
uv run --no-sync python - examples/property.sample.json Property <<'PY'
import json, sys
from jsonschema import Draft202012Validator

path, entity = sys.argv[1], sys.argv[2]
schema = json.load(open("schema/mbras.schema.json", encoding="utf-8"))
root = Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER)
validator = root.evolve(schema=schema["$defs"][entity])
errors = sorted(validator.iter_errors(json.load(open(path, encoding="utf-8"))), key=lambda e: e.json_path)
for error in errors:
    print(f"FAIL {path} {error.json_path}: {error.message}")
print(f"PASS {path} ({entity})" if not errors else f"{len(errors)} erro(s)")
sys.exit(1 if errors else 0)
PY
```

Saída esperada: `PASS examples/property.sample.json (Property)`. Um erro aponta o caminho exato, por exemplo `FAIL … $.asking_price.amount: 17500000.5 is not of type 'integer'`.

Em TypeScript, os mesmos contratos existem como schemas Zod:

```bash
node --experimental-strip-types --no-warnings --input-type=module -e '
import { readFileSync } from "node:fs";
import { Property } from "./types/mbras.ts";
const result = Property.safeParse(JSON.parse(readFileSync("examples/property.sample.json", "utf-8")));
console.log(result.success ? "PASS" : result.error.issues);
'
```

> **Dica:** o Zod exige UUIDs RFC 9562 reais, com bits de versão e variante válidos. O JSON Schema só verifica a forma `8-4-4-4-12`. Use UUIDs v4/v7 gerados de verdade para passar nos dois.

Convenções que mais causam erro: dinheiro é `{ "amount": <inteiro em centavos>, "currency": "BRL" }`, instantes são ISO 8601 UTC, áreas em m² e coordenadas em WGS84.

### 3. Parta dos exemplos (≈3 min)

Os exemplos descrevem **o mesmo imóvel fictício** (`EX18495`) em cada superfície do padrão e não carregam dados de nenhuma empresa real.

| Arquivo | Contrato | O que mostra | Como verificar |
|---|---|---|---|
| [`examples/property.sample.json`](examples/property.sample.json) | `$defs/Property` | Visão **interna completa**: `external_ids[]` com namespace `example`, `code` de compatibilidade, `owners`, `intelligence` e `min_accepted_price`. Contém campos sensíveis e nunca deve ser publicada. | Passo 2 com `Property` |
| [`examples/listing.masked.sample.json`](examples/listing.masked.sample.json) | `$defs/Listing` | Anúncio público com `price_display: "on_request"` e `address_display: "approximate"`. Mostra a separação entre título/descrição públicos e internos. | Passo 2 com `Listing` |
| [`examples/property.public.sample.json`](examples/property.public.sample.json) | Linha da view `property_public` (`db/schema.sql`) | Projeção pública minimizada desse anúncio. O preço vem `null` (sob consulta), as coordenadas têm duas casas decimais e não há endereço, matrícula, PII nem scores. | `uv run scripts/export_schema_org.py --input examples/property.public.sample.json --round-trip` |
| [`examples/exposure-policy.sample.json`](examples/exposure-policy.sample.json) | `$defs/ExposurePolicy` | Política default-deny com prioridade, papéis e campos sensíveis. Decisões esperadas na tabela abaixo. | Passo 2 com `ExposurePolicy` |
| [`examples/import-batch.sample.csv`](examples/import-batch.sample.csv) | Entrada de importação (`GenericCSVMapper`) | CSV brasileiro RFC 4180 (UTF-8, vírgula, aspas) com preços `"R$ 4.250.000,00"`, áreas `"182,50"` e complemento com vírgula. | `npm run cli -- import-csv examples/import-batch.sample.csv` (ver nota abaixo) |

Decisões esperadas para `exposure-policy.sample.json`, pela semântica normativa de [`docs/exposure-policy.md`](docs/exposure-policy.md) (calculadas com o avaliador do runner de conformidade):

| Papel | Ação | Campo | Decisão | `reason_code` |
|---|---|---|---|---|
| `public` | `read` | `headline` | `allow` | `public_listing_fields` |
| `public` | `read` | `address.number` | `deny` | `sensitive_field_default_deny` |
| `public` | `read` | `asking_price` | `deny` | `price_on_request` |
| `broker` (atribuído) | `read` | `address.street` | `allow` | `assigned_broker_address_access` (prioridade 10 vence deny de prioridade 0) |
| `director` | `read` | `owner.tax_id` | `allow` | `director_commercial_access` (prioridade 20) |
| `director` | `read` | `address.street` | `deny` | `sensitive_field_default_deny` |
| `public` | `read` | `audit.created_by` | `deny` | `default_decision` |

Notas de adoção:

- **Endereço aproximado omite o nome do edifício.** Em `property_public`, `address_display: "approximate"` mantém apenas bairro, cidade e UF, com coordenadas arredondadas a duas casas decimais, e **omite** `building_name`; `hidden` anula também cidade, UF, bairro e coordenadas. Isso é definido pelo DDL de `db/schema.sql` e exercitado em `tests/postgres/property_public.sql`. No exemplo, `building_name` é `null`.
- **O avaliador TypeScript de referência não é prova de conformidade.** `src/policy/evaluator.ts` aplica `conditions` em modo fail-closed, filtra regras por campo e resolve por faixa de prioridade, com desempate `deny > needs_approval > mask > allow` (testes `E3-03` em `tests/types/security-and-privacy-hardening.test.ts`). Ainda assim, a semântica normativa é a de [`docs/exposure-policy.md`](docs/exposure-policy.md), exercida pelo runner Python sobre o corpus golden. Veja a [matriz de implementação](docs/profiles/high-end-brokerage-implementation-matrix.md) para o que permanece parcial.

> **Nota: `import-csv` usa parser RFC 4180.** O CLI de referência lê aspas, delimitadores dentro de campo, quebras de linha embutidas, BOM, `;` ou `,` como delimitador e exportações Windows-1252, e envia linhas inválidas para a fila de falhas (testes `E4-23` em `tests/types/runtime-hardening.test.ts`). Com este arquivo, `"R$ 4.250.000,00"` vira `425000000` centavos. Limites que continuam valendo: o mapper genérico **não** mapeia `codigo` (`code: null`, `external_ids: []`), e `tipo` e `finalidade` são lidos (`tipo` fora do vocabulário vira `other` com o aviso `property_type_unrecognized` em `audit.data_quality.warnings`; `finalidade` fora do vocabulário cai em `sale`, **sem** aviso). Detalhes em [`mappings/`](#mapeamentos-e-crosswalks).

### 4. Rode a conformidade e interprete o resultado (≈5 min)

```bash
uv run --no-sync scripts/validate_conformance.py
```

`PASS: conformance fixtures validated` significa que o corpus golden em [`tests/golden/`](tests/golden/), indexado por `conformance-cases.json`, se comporta como declarado. O corpus cobre:

- payloads válidos e inválidos contra o schema;
- decisões de `ExposurePolicy` (prioridade, empate deny/allow, `default_decision`);
- projeção mascarada de `Listing`, sem vazamento de preço ou endereço;
- limites estruturais da view `property_public`;
- exportação schema.org com round-trip e casos negativos.

**Como interpretar o escopo:**

- O runner prova a **coerência dos artefatos de referência entre si**. Ele **não certifica** a sua implementação, e não existe selo, certificação nem programa de compatibilidade.
- Cada gate prova só as regras que implementa. Por exemplo, `scripts/check_contract_parity.py` cobre seis classes de divergência (`PIBRAS-PAR-001` a `006`) e **não** prova paridade exaustiva entre schema, tipos e DDL. Não declare "paridade completa".
- Para declarar aderência do seu sistema:
  1. valide seus payloads reais (passo 2);
  2. reproduza na sua stack os casos de `tests/golden/`, em especial as `expected_decisions` de política e as expectativas de projeção;
  3. publique uma declaração de cobertura com capacidades suportadas, experimentais e ausentes, como pede o [perfil de aplicação](docs/profiles/high-end-brokerage-ux.md#9-declaração-de-cobertura).

## Licenciamento

O PIBRAS usa licença dual, adotada em 2026-08-23 no gate `legal` de [`governance/release-policy.yaml`](governance/release-policy.yaml). Identificador SPDX: `Apache-2.0 AND CC-BY-4.0`.

| Licença | Cobre | Texto |
|---|---|---|
| Apache-2.0 | Código, schemas, tipos, DDL, scripts, validadores, testes e fixtures, `examples/`, `openapi.yaml`, `governance/*.yaml` e manifests | [`LICENSE-CODE`](LICENSE-CODE) |
| CC BY 4.0 | Documentação e texto da especificação: `docs/**`, `*.md` da raiz e `mappings/*.md` | [`LICENSE-DOCS`](LICENSE-DOCS) |

- O aviso raiz está em [`LICENSE`](LICENSE). O mapa por caminho, com os casos de fronteira resolvidos, está em [`licenses/APPLICABILITY.md`](licenses/APPLICABILITY.md). A proveniência e o SHA-256 dos textos estão em [`licenses/PROVENANCE.json`](licenses/PROVENANCE.json).
- Ao reutilizar texto da especificação (CC BY 4.0), atribua "PIBRAS", inclua o link do repositório e da licença e indique se houve alterações.

## Status dos documentos

O README é o índice de autoridade. Ele não substitui os documentos técnicos; define o papel de cada um.

**Regra de precedência:** em conflito técnico, decide [`docs/PIBRAS-STANDARD-v0.2.md`](docs/PIBRAS-STANDARD-v0.2.md) junto com os documentos marcados "Normativo v0.2". Os documentos v0.1 são histórico ou referência de compatibilidade e **não** decidem conflitos.

| Documento | Status | Papel |
|---|---|---|
| [`docs/PIBRAS-STANDARD-v0.2.md`](docs/PIBRAS-STANDARD-v0.2.md) | **Normativo v0.2 (aceito)** | **Fonte normativa vigente**, aceita via PIBRAS-RFC-001 (2026-08-21). Preserva as boas decisões da v0.1.0 técnica e corrige lacunas de governança, LGPD, autorização e conformidade. |
| [`docs/exposure-policy.md`](docs/exposure-policy.md) | Normativo v0.2 | Semântica de autorização e precedência de `ExposurePolicy`. |
| [`docs/lgpd.md`](docs/lgpd.md) | Normativo v0.2 | Requisitos mínimos de LGPD, DSAR, retenção e auditoria. |
| [`docs/privacy-operations.md`](docs/privacy-operations.md) | Normativo v0.2 | Controles operacionais: fluxo de dados, enriquecimento, Sync Service, sharing ledger e gates de produção. |
| [`docs/entity-resolution.md`](docs/entity-resolution.md) | Normativo v0.2 | Deduplicação, survivorship e revisão. |
| [`docs/PROPERTY-STANDARD-v0.1.md`](docs/PROPERTY-STANDARD-v0.1.md) | Baseline histórica v0.1.0 | Referência de compatibilidade v1 dos artefatos em `schema/`, `types/` e `db/`, cujos nomes de arquivo ficam preservados até v2.0. Não decide conflitos com a v0.2. |
| [`docs/PIBRAS-STANDARD-v0.1.md`](docs/PIBRAS-STANDARD-v0.1.md) | Fundador / histórico | Consolidação original da visão, terminologia, manifesto e roadmap. |
| [`docs/CONFORMANCE.md`](docs/CONFORMANCE.md) | Processo | Como o corpus golden e o runner de conformidade definem o que uma implementação precisa provar, e o que cada gate não prova. |
| [`docs/VERSIONING.md`](docs/VERSIONING.md) | Processo | Versões, RFCs, compatibilidade e promoção de draft. Sua tabela de versões já trata a v0.1.0 como baseline histórica / compatibilidade v1 e a v0.2 como vigente. |
| [`GOVERNANCE.md`](GOVERNANCE.md) | Governança | Papéis, autoridade de mudança e rito de publicação. |
| [`RFC_PROCESS.md`](RFC_PROCESS.md) | Processo | Como propor, revisar e aceitar mudanças normativas. |
| [`CONTRIBUTING.md`](CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), [`SECURITY.md`](SECURITY.md), [`MAINTAINERS.md`](MAINTAINERS.md), [`NOTICE`](NOTICE) | Comunidade | Como contribuir (DCO 1.1), conduta (Contributor Covenant 2.1), reporte de vulnerabilidades, quem mantém o projeto e atribuição das licenças. |
| [`docs/rfcs/`](docs/rfcs/) | RFCs | [PIBRAS-RFC-001](docs/rfcs/accepted-001-v0.2-reconciliation.md) aceita (v0.2). Os drafts de Offer FSM, Money/Settlement e Presentation Context não foram atribuídos e não têm efeito até aprovação. |
| [`docs/lgpd-mitos-e-realidade.md`](docs/lgpd-mitos-e-realidade.md) | Guia interpretativo | Mitos populares, realidade jurídica e controles operacionais da LGPD. |
| [`docs/vision/intermediacao-alto-padrao.md`](docs/vision/intermediacao-alto-padrao.md) | Informative Draft | Hipóteses sociotécnicas; não altera o core. |
| [`docs/profiles/high-end-brokerage-ux.md`](docs/profiles/high-end-brokerage-ux.md) | Application Profile Draft | Resultados de interação e privacidade; sem certificação. |
| [`docs/profiles/high-end-brokerage-implementation-matrix.md`](docs/profiles/high-end-brokerage-implementation-matrix.md) | Matriz informativa | Cobertura real e gaps; não declara paridade completa. |
| [`mappings/v0.1.0-code-to-v0.2.md`](mappings/v0.1.0-code-to-v0.2.md) | Migração | De/Para entre a baseline v0.1.0 e a v0.2. |

## Arquivos técnicos

| Arquivo | O que é | Observação |
|---|---|---|
| [`schema/mbras.schema.json`](schema/mbras.schema.json) | JSON Schema draft 2020-12 com `$defs` | Contrato formal de validação. O nome do arquivo é caminho de compatibilidade v1, preservado até v2.0. |
| [`types/mbras.ts`](types/mbras.ts) | Schemas Zod + tipos TypeScript inferidos | Espelho do JSON Schema; mesmo caminho de compatibilidade. |
| [`openapi.yaml`](openapi.yaml) | OpenAPI 3.1 mínimo | Superfície API-first de referência para Unit, Property, Listing, ExposurePolicy e conformidade. |
| [`db/schema.sql`](db/schema.sql) | DDL PostgreSQL 16 | Tabelas, histórico, governança, índices, read model e o limite público `property_public`. |
| [`examples/`](examples/) | Exemplos de adoção | Ver [passo 3](#3-parta-dos-exemplos-3-min). |
| [`tests/golden/`](tests/golden/) | Corpus de conformidade | Casos mínimos para evitar divergência entre implementações. |
| [`src/`](src/) | Implementação de referência (TypeScript) | Conectores, deduplicação, survivorship, política, distribuição, API e CLI. **Não é normativa**; maturidade por item na matriz. |

### Mapeamentos e crosswalks

| Arquivo | Direção | Status |
|---|---|---|
| [`mappings/kenlo-to-pibras.md`](mappings/kenlo-to-pibras.md) | Kenlo (JSON) -> PIBRAS | Informativo; sincronizado com `b253ca4`. K1, K2, K4, K5, K6 e K7 corrigidas; restam K3, K8 e K9 |
| [`mappings/zap-vrsync-to-pibras.md`](mappings/zap-vrsync-to-pibras.md) | ZAP/VivaReal (XML) -> PIBRAS | Informativo; sincronizado com `b253ca4`. Z1-Z4, Z7 e Z9-Z11 corrigidas; restam Z5, Z6 e Z8, e a cobertura VRSync é parcial |
| [`mappings/schema-org-to-pibras.md`](mappings/schema-org-to-pibras.md) | PIBRAS -> schema.org | Candidato executável (exportador + round-trip no runner) |
| [`mappings/portal-feed-notes.md`](mappings/portal-feed-notes.md) | PIBRAS -> feed de portal | Notas de distribuição |
| [`mappings/reso-to-pibras.md`](mappings/reso-to-pibras.md) | RESO <-> PIBRAS | Bloqueado preventivamente por revisão de licença |

## Status do empacotamento

| Superfície | Estado | Detalhe |
|---|---|---|
| npm (`package.json` 0.2.0) | **Preparado, não publicado** (`"private": true`) | `exports`: `.` e `./types` (schemas Zod), `./schema` (JSON Schema), `./openapi.yaml`, `./cli`, `./core`, `./reference` (implementação de referência). `npm run build` usa [`tsconfig.build.json`](tsconfig.build.json) e emite `.js` + `.d.ts` em `dist/`; `prepack` recompila antes de empacotar. O CI roda `npm run build`, `npm pack --dry-run` e [`scripts/smoke_adoption.mjs`](scripts/smoke_adoption.mjs). |
| Binário `pibras` | Compilado, com shebang; **não publicado** | `bin.pibras` aponta para `./dist/src/cli/pibras-cli.js`, gerado a partir de `src/cli/pibras-cli.ts`, que começa com `#!/usr/bin/env node`. A detecção de execução direta resolve symlinks (`realpathSync`). O `dist/` só existe depois de `npm run build`, e o pacote segue `private`, então o binário não é instalável a partir do npm. No checkout, use `npm run cli -- <comando> <arquivo>`, por exemplo `npm run cli -- validate examples/property.sample.json`, ou `npm run cli -- validate --entity <Schema> <arquivo>`. |
| Python (`pyproject.toml`) | Projeto virtual, não distribuível | Sem `[build-system]`. A versão do projeto fica em `0.1.0` porque `uv.lock` registra a raiz nessa versão. |
| Runtimes | Pins exatos | `engines` e `requires-python` fixam a toolchain do CI. Faixas para consumidores dependem da publicação. |

Para publicar como pacote público (o nome-alvo discutido é `@pibras/schema`), faltam: decidir nome e escopo npm, remover `private`, definir faixas de runtime para consumidores e cortar um release assinado. A versão do **padrão** é a v0.2; a versão de cada artefato acima é só a do empacotamento.

## Decisões que sustentam o modelo

1. **Property != Listing** — o ativo comercial é separado da exposição por canal.
2. **Unit != Property** — `Unit` é a identidade física durável; `Property` é o ciclo comercial.
3. **Proveniência em todo registro** — cada dado sabe origem, lote e `trust_tier`.
4. **Dados externos entram como sugestão** — fonte menos confiável não sobrescreve dado proprietário sem revisão.
5. **Autorização por política** — `ExposurePolicy` é o alvo v0.2; `ExposureRule` permanece como compatibilidade.
6. **LGPD por arquitetura** — controller/processor, finalidade, retenção e DSAR precisam existir como dados.
7. **Conformidade verificável** — fixtures golden complementam documentação e schemas; cada gate declara seu escopo e não implica paridade exaustiva.

A v0.2 preserva da baseline técnica: `Money` como `{ amount, currency }` em centavos; `Building -> Unit -> Property`, com `Unit` como âncora de deduplicação; `ingestion_record` e `pending_change` como trilha bruta e fila de revisão; e `field_visibility` como compatibilidade de leitura, migrando para `ExposurePolicy`. Ela adiciona `external_ids[]` namespaced, `Organization`/`Tenant`, `Party`/`Ownership`, `ExposurePolicy` default-deny, `DataSubjectRequest` e o corpus de conformidade.

## Convenções atuais

Nomes `snake_case` · IDs `uuid` · instantes ISO 8601 UTC · dinheiro em centavos (`{ amount, currency }`) · áreas em m² · coordenadas WGS84.

Durante a janela de compatibilidade, `property.code` ainda existe para não quebrar consumidores. O alvo v0.2 é representar códigos de empresas em `external_ids[]`.

## Verificação local (mantenedores)

O roteiro completo de contribuição e de mantenedor fica em [`CONTRIBUTING.md`](CONTRIBUTING.md), que espelha **todos** os passos de [`.github/workflows/ci.yml`](.github/workflows/ci.yml). Abaixo está só o subconjunto de verificação rápida; ele não substitui a lista completa:

```bash
uv sync --frozen && npm ci
uv lock --check
uv run scripts/validate_conformance.py      # inclui exportação/round-trip schema.org
uv run scripts/validate_openapi.py
uv run openapi-spec-validator openapi.yaml
uv run scripts/check_contract_parity.py
uv run scripts/check_identity.py
npm run typecheck
npm run test:types
```

Execute os validadores via `uv run scripts/...`, não com `python3 scripts/validate_*.py`.

## Estágio atual e próximos passos

Estado em 2026-12-01: `governance/release-policy.yaml` está em `phase: legal_approved`. Os gates `identity`, `rfc` e `legal` foram aprovados por um único mantenedor, sem revisão independente registrada. Não há tag nem release assinado, nem pacote publicado.

1. ~~Fechar o De/Para em [`mappings/v0.1.0-code-to-v0.2.md`](mappings/v0.1.0-code-to-v0.2.md).~~ Concluído.
2. ~~Promover [`docs/PIBRAS-STANDARD-v0.2.md`](docs/PIBRAS-STANDARD-v0.2.md) via RFC.~~ Concluído: aceito via [PIBRAS-RFC-001](docs/rfcs/accepted-001-v0.2-reconciliation.md) (2026-08-21).
3. ~~Adotar licença.~~ Concluído: `Apache-2.0 AND CC-BY-4.0` (2026-08-23).
4. ~~Promover o runner de conformidade para CI.~~ Concluído: job `conformance` em [`.github/workflows/ci.yml`](.github/workflows/ci.yml).
5. Completar a migração de `Owner` para `Party`/`Ownership` sem remover compatibilidade. **Aberto.**
6. Cortar um release candidate assinado e publicar os pacotes; os estágios `rc` e `final` não foram alcançados. **Aberto.**
7. Tornar a implementação de referência uma ferramenta de adoção. **Parcialmente concluído:** o comando `pibras validate` (detecta `Property` e `Unit` e, com `--entity <Schema>`, cobre todas as entidades Zod), o parser CSV RFC 4180, o `bin` compilado com shebang apontando para `dist/`, o CI de `npm run build` + `npm pack --dry-run` + `smoke_adoption.mjs` e a correção da maioria das lacunas dos crosswalks Kenlo e ZAP estão no código (ver [`CHANGELOG.md`](CHANGELOG.md)). **Aberto:** publicação do pacote e do binário (o pacote segue `private`) e as lacunas restantes K3, K8, K9, Z5, Z6 e Z8 dos crosswalks.
8. Ampliar a governança com mantenedores ou aprovadores de organizações distintas e um domínio neutro único para `$id` e API. **Aberto.**
