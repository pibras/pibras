# Golden tests de conformidade

Estes fixtures documentam comportamentos que implementações PIBRAS devem preservar. Casos JSON com `schema_ref` são envelopes de teste: o validador deve aplicar o schema ao campo `payload`.

## Executores

O runner `scripts/validate_conformance.py` é guiado pelo índice `tests/golden/conformance-cases.json`. Todo caso indexado precisa de **pelo menos um executor ativo**; um caso sem executor reprova o índice (não existe fixture "decorativo").

| Executor | Ativado por | O que verifica |
|---|---|---|
| `schema` | `schema_ref` no fixture | `payload` contra `schema/mbras.schema.json`, com `format` (uuid, date-time) ligado. |
| `policy` | `expected_decisions` no fixture | Avalia a `ExposurePolicy`: maior `priority` vence, `deny` vence no empate; `roles`/`actions` vazios ou `"*"` são curinga (como `src/policy/evaluator.ts`). Condição desconhecida falha fechado. |
| `projection` | `projection_expectation` no fixture | Com `price_display != "visible"`, qualquer dígito ou marcador de moeda em campo de preço é vazamento (ex.: `"R$ 17.500.000,00"`). Com `address_display` `approximate`/`hidden` (ou ausente), bloqueia rua, número, complemento, CEP e `building_name` não nulo; em `hidden`, toda a geografia. |
| `schema-org` | `"validator": "schema-org"` | Exportador schema.org, round-trip e preço decimal exato. |
| `survivorship` | `"validator": "survivorship"` | §8.4: escrita de fonte de menor confiança (trust tier maior) ou de PII vira `pending_change` em `pending_review`, nunca sobrescrita direta; PII no `current_snapshot` deve estar redigida; preço proposto é `Money` em centavos; linha importada não copia chaves brutas da fonte. |
| `dedupe` | `"validator": "dedupe"` | Bandas normativas: `score >= 0.95` → `auto_matched`; `0.75 <= score < 0.95` → `needs_review`; `< 0.75` → `confirmed_unique`. Limiares do fixture não podem divergir do padrão. |
| `portal-feed` | `"validator": "portal-feed"` (obrigatório para `.xml`) | Busca `Listing` em qualquer profundidade; feed sem `Listing` reprova. Sem `PriceDisplay=visible`: `<Price>` presente reprova, qualquer elemento de preço (nome contendo `Price`, ex.: `<ListPrice>1500000</ListPrice>`) com dígito ou moeda reprova — mesma regra da projeção JSON, sem exigir `R$` — e valor monetário com moeda em qualquer outro elemento reprova. Rua, número, complemento, CEP e `BuildingName` com `AddressDisplay` `approximate`/`hidden` reprovam. |

O runner também protege o DDL de `property_public` por tokens obrigatórios, **após remover comentários SQL** (`--` e `/* */`), para que um token citado em comentário não satisfaça o check. Um dos tokens é a supressão de `building_name` em `approximate`.

`main()` imprime a contagem de casos e de execuções por executor (ex.: `conformance: 36 cases, 40 executor runs across 7 executors (...)`) e reprova se nenhum caso ou executor rodou: um corpus vazio não prova nada.

## Contrato único de `building_name`

`building_name` só aparece com `address_display = 'full'`. Com `approximate` ou `hidden` ele é `NULL`, porque o nome do edifício revela o endereço exato. A regra vale em quatro lugares, todos executáveis:

- `db/schema.sql` (view `property_public`);
- token obrigatório no check de DDL de `scripts/validate_conformance.py`;
- executores `projection` (`building_name`) e `portal-feed` (`BuildingName`);
- asserção explícita em `tests/postgres/property_public.sql`, com controle positivo em `full`.

## Casos negativos

Todo caso `expected_result: "invalid"` precisa fixar `expected_error` (no índice ou no fixture). O caso só passa se algum executor o rejeitar **e todas** as violações produzidas contiverem `expected_error`: um negativo prova um modo de falha isolado, não "qualquer erro".

Todo executor ativo no corpus (`schema`, `policy`, `projection`, `schema-org`, `survivorship`, `dedupe`, `portal-feed`) precisa de pelo menos um caso `invalid`. Um executor sem negativo reprova o índice, porque poderia estar aceitando tudo.

## Fixtures

| Arquivo | Contrato |
|---|---|
| `money.centavos.expected.json` | Dinheiro canônico usa `{ amount, currency }`, com `amount` em centavos. |
| `property.valid.json` | `Property` aceita `external_ids[]` mantendo `code` na janela de compatibilidade. |
| `property.invalid-money.json` | Negativo: campos `_brl` escalares não são o formato monetário canônico. |
| `listing.public-masked.json` | Projeção pública mascara endereço e preço conforme política. |
| `listing.leaked-masked-price.invalid.json` | Negativo: projeção com `price_display: "on_request"` vazando `"R$ 17.500.000,00"`. |
| `portal-feed.valid.xml` | Feed de portal usa valores canônicos e política de endereço. |
| `portal-feed.leaked-price.invalid.xml` | Negativo: `PriceDisplay=on_request` com `<Price>`, sob envelope aninhado. |
| `portal-feed.leaked-address.invalid.xml` | Negativo: `AddressDisplay=hidden` com rua e bairro. |
| `portal-feed.leaked-numeric-price.invalid.xml` | Negativo: `PriceDisplay=on_request` com `<ListPrice>1500000</ListPrice>`, número sem símbolo de moeda. |
| `import-row.pending-change.json` | Linha importada de fonte menos confiável gera `pending_change`. |
| `pending-change.external-overwrite.json` | Fonte menos confiável vira `pending_change`, não sobrescrita automática. |
| `pending-change.owner-pii-protected.json` | PII de proprietário nunca é sobrescrita por fonte externa sem revisão. |
| `pending-change.lower-trust-direct-apply.invalid.json` | Negativo: fonte tier 5 alegando sobrescrita direta de preço tier 2. |
| `unit.duplicate-candidate.json` | Deduplicação usa `Unit` como âncora; score `>= 0.95` → `auto_matched`. |
| `unit.dedupe-review-band.json` | Score na banda `0.75..0.95` exige revisão manual. |
| `unit.dedupe-below-auto-threshold.invalid.json` | Negativo: score `0.94` marcado como `auto_matched`. |
| `exposure-policy.default-deny.json` | Campos sensíveis negam por padrão e só liberam por regra explícita. |
| `exposure-policy.unknown-condition.invalid.json` | Negativo: regra `deny` com condição não suportada falha fechado (sem isso, `default_decision: allow` vazaria PII). |
| `data-subject-request.valid.json` | DSAR/LGPD exige tenant, tipo, status, prazo e trilha. |
| `data-subject-request.invalid-status.json` | Negativo: status fora do ciclo de vida LGPD. |
| `data-subject-request.missing-due-at.invalid.json` | Negativo: DSAR sem o prazo obrigatório `due_at`. |
| `schema-org.property-public.json` | Exportação schema.org usa somente a superfície pública e preserva os campos declarados no round-trip. |
| `schema-org.leaked-restricted-fields.invalid.json` | Exportador rejeita matrícula, coordenadas exatas e scores internos. |
| `schema-org.status-*.invalid.json` | Exportador rejeita estados que não podem ser publicados. |
| `conformance-cases.json` | Índice executável dos casos e de seus validadores especializados. |

Os demais fixtures de privacidade operacional (`processing-purpose`, `legal-basis-assessment`, `partner-relationship`, `field-allowlist`, `sharing-event`, `dsar-propagation`, `automated-decision`, `legacy-import-qualification`, `retention-policy`, `data-subject-request.deletion-fulfilled`) são casos `schema`.

## Meta-testes dos gates (`tests/contracts/test_conformance_runner.py`)

O corpus prova que os gates aceitam o que é bom e rejeitam os negativos conhecidos. Os meta-testes provam que **os próprios gates falham quando devem**. Cada teste aplica uma única mutação (cópia do DDL, cópia de fixture ou repositório Git descartável) e fixa a falha exata. Tudo roda em processo, via `pytest`:

- `validate_conformance.py`:
  - token obrigatório do DDL só em comentário `--` ou `/* */` reprova;
  - condição desconhecida em política reprova (fail-closed);
  - `<ListPrice>1500000</ListPrice>` sob `on_request` reprova;
  - `building_name` não nulo em projeção `approximate` reprova;
  - executor sem caso `invalid` reprova o índice;
  - `main()` com corpus vazio retorna 1.
- `check_identity.py`:
  - token de marca fora de `brand_exempt_paths` reprova;
  - arquivo com espaço no nome é verificado (`git ls-files -z`);
  - arquivo isento sem banner reprova;
  - a CLI independe do diretório corrente.
- `export_schema_org.py`:
  - coordenada com 4 casas decimais é rejeitada;
  - `</script>` sai escapado (`<`), sem `<` cru, e o JSON continua legível de volta.

`tests/contracts/test_release_policy.py` também prova que `format: date` com `FORMAT_CHECKER` rejeita `2026-99-99` (e outras datas inexistentes) e que o pattern sozinho a aceitaria.

## Cross-check Python ↔ TypeScript (`tests/types/golden-cross-check.test.ts`)

O teste `node:test` lê **os mesmos fixtures** de `tests/golden/` usados pelo runner Python e confere que o runtime TS chega às mesmas decisões normativas:

| Runtime TS | Fixtures | Verificação |
|---|---|---|
| `SurvivorshipArbitrator` | `pending-change.external-overwrite.json`, `pending-change.owner-pii-protected.json`, `pending-change.lower-trust-direct-apply.invalid.json` | Nenhum campo é sobrescrito diretamente quando o Python exige `pending_review`. O desfecho TS por campo fica fixado: `pending` no preço; `blocked` em `party.tax_id`, que é `never_overwrite` e portanto mais estrito que a fila. |
| `UnitMatcher` + limiares | `unit.duplicate-candidate.json`, `unit.dedupe-review-band.json` | Limiares iguais; banda do score igual à decisão; a evidência por matrícula leva a `auto_matched`; a evidência da banda de revisão nunca leva a auto-merge. |
| `ExposurePolicyEvaluator` | `exposure-policy.default-deny.json` | Todas as `expected_decisions` (decisão e `reason_code`). |
| `PortalXMLGenerator` | `portal-feed.valid.xml` | O feed gerado tem as mesmas tags, ordem e valores do golden, com preço mascarado e endereço aproximado. |
| `Money`, `parseBRLToCentavos`, `formatCentavos` | `money.centavos.expected.json` | Centavos exatos nos dois sentidos. |

Divergências já conhecidas ficam registradas como `todo`. Elas aparecem em toda execução sem reprovar o job e devem virar asserção comum quando o runtime for corrigido. Hoje resta uma:

- o heurístico TS dá 0,65 (`confirmed_unique`) para endereço + área, enquanto `unit.dedupe-review-band.json` declara 0,82 (`needs_review`).

A divergência do avaliador de política foi fechada: `ExposurePolicyEvaluator` (`src/policy/evaluator.ts`) falha fechado para regras `deny` e `needs_approval` com condição desconhecida, ausente ou não primitiva, como o runner Python, e o caso do `golden-cross-check.test.ts` passa como asserção comum, sem `todo`.

## Verificação local

```bash
uv sync --frozen
uv run --frozen python scripts/validate_conformance.py   # ambiente travado por uv.lock (igual ao CI)
uv run scripts/validate_conformance.py                    # alternativa ad hoc via metadados PEP 723
uv run --frozen pytest -q                                 # inclui os meta-testes dos gates
npm run test:types                                        # inclui golden-cross-check.test.ts
```

No CI, os dois jobs definem `UV_FROZEN=1` e chamam todo script como `uv run python scripts/<nome>.py`, usando o interpretador travado do projeto. Só `UV_FROZEN` não basta: um script PEP 723 ainda montaria ambiente efêmero a partir do cabeçalho. `uv lock --check` roda com `UV_FROZEN` desligado, porque no uv 0.9.7 a variável conflita com `--check`.

## Testes comportamentais PostgreSQL (`property_public`, `governance`)

`tests/postgres/property_public.sql` e, em seguida, `tests/postgres/governance.sql` rodam no CI (job `contracts`) logo após aplicar `db/schema.sql` ao PostgreSQL 16, com `ON_ERROR_STOP`. Tudo acontece em transação revertida. `property_public.sql` cobre:

- redução de coordenadas a duas casas, ausência de materialização (alteração na base aparece na hora);
- `on_request` sem preço, `hidden` sem geografia, exposição `NULL`/`restricted` fail-closed, revogação por `published = false`;
- `approximate` com `building_name` `NULL` mantendo cidade, UF e coordenadas reduzidas, com controle positivo `full` → nome visível;
- supressão de `property_status` `draft`/`off_market`/`archived` (com controle positivo `under_offer`);
- canal inativo e listing expirado (cada um com controle positivo);
- `display_price_amount`/`display_price_currency` sobrepondo o preço só com `price_display = 'visible'`;
- múltiplos listings: listing mais novo não público não vaza nem suprime o público mais antigo; o público mais recente prevalece; listing `archived` deixa de ser candidato;
- `information_schema.columns` da view igual à allowlist pública (`PUBLIC_SURFACE` de `scripts/export_schema_org.py`), sem `min_accepted_price`, `matricula`, `owner*`, `intelligence`, `addr_*` nem coordenadas exatas.

Para rodar localmente:

```bash
psql -h 127.0.0.1 -U postgres -d pibras -v ON_ERROR_STOP=1 -f db/schema.sql
psql -h 127.0.0.1 -U postgres -d pibras -v ON_ERROR_STOP=1 -f tests/postgres/property_public.sql
psql -h 127.0.0.1 -U postgres -d pibras -v ON_ERROR_STOP=1 -f tests/postgres/governance.sql
```

## Gates de CI relacionados

Além do runner e dos testes SQL, o job `contracts` faz o seguinte:

- roda `uv lock --check`;
- confere o SHA-256 do plano travado em `governance/plan-lock.json`;
- executa `shellcheck` em `scripts/qa/*.sh`;
- roda `scripts/qa/task-3.sh`, com cenários negativos de identidade e release policy, sem tocar arquivos rastreados nem o índice Git;
- publica o manifesto `task-3-manifest.json` como artefato (`actions/upload-artifact` fixado por SHA, retenção de 30 dias);
- prova que `check_domain_invariants.py` falha com diretório de entidades inexistente;
- verifica o empacotamento com `npm run build`, `npm pack --dry-run --json` e `node scripts/smoke_adoption.mjs`.

`validate_release_policy.py` exige gates cumulativos (`final ⊇ rc ⊇ legal ⊇ rfc ⊇ identity`) e datas de aprovação reais (`format: date` com `FORMAT_CHECKER`). A partir de `legal_approved`, confere os SHA-256 de `LICENSE-CODE`, `LICENSE-DOCS` e `licenses/*.txt` contra `licenses/PROVENANCE.json`.

`check_identity.py` lista os arquivos com `git ls-files -z`, lê `brand_exempt_paths` com `yaml.safe_load` e resolve caminhos pela raiz do repositório.
