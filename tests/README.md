# Golden tests de conformidade

Estes fixtures documentam comportamentos que implementações PIBRAS devem preservar. Casos JSON com `schema_ref` são envelopes de teste: o validador deve aplicar o schema ao campo `payload`.

## Executores

O runner `scripts/validate_conformance.py` é guiado pelo índice `tests/golden/conformance-cases.json`. Todo caso indexado precisa de **pelo menos um executor ativo**; um caso sem executor reprova o índice (não existe fixture "decorativo").

| Executor | Ativado por | O que verifica |
|---|---|---|
| `schema` | `schema_ref` no fixture | `payload` contra `schema/mbras.schema.json`, com `format` (uuid, date-time) ligado. |
| `policy` | `expected_decisions` no fixture | Avalia a `ExposurePolicy`: maior `priority` vence, `deny` vence no empate; `roles`/`actions` vazios ou `"*"` são curinga (como `src/policy/evaluator.ts`). Condição desconhecida falha fechado. |
| `projection` | `projection_expectation` no fixture | Com `price_display != "visible"`, qualquer dígito ou marcador de moeda em campo de preço é vazamento (ex.: `"R$ 17.500.000,00"`). Com `address_display` `approximate`/`hidden` (ou ausente), bloqueia rua, número, complemento, CEP e, em `hidden`, toda a geografia. |
| `schema-org` | `"validator": "schema-org"` | Exportador schema.org, round-trip e preço decimal exato. |
| `survivorship` | `"validator": "survivorship"` | §8.4: escrita de fonte de menor confiança (trust tier maior) ou de PII vira `pending_change` em `pending_review`, nunca sobrescrita direta; PII no `current_snapshot` deve estar redigida; preço proposto é `Money` em centavos; linha importada não copia chaves brutas da fonte. |
| `dedupe` | `"validator": "dedupe"` | Bandas normativas: `score >= 0.95` → `auto_matched`; `0.75 <= score < 0.95` → `needs_review`; `< 0.75` → `confirmed_unique`. Limiares do fixture não podem divergir do padrão. |
| `portal-feed` | `"validator": "portal-feed"` (obrigatório para `.xml`) | Busca `Listing` em qualquer profundidade; feed sem `Listing` reprova; `Price` ou valor monetário sem `PriceDisplay=visible` reprova; campos de endereço com `AddressDisplay` `approximate`/`hidden` reprovam. |

O runner também protege o DDL de `property_public` por tokens obrigatórios, **após remover comentários SQL** (`--` e `/* */`), para que um token citado em comentário não satisfaça o check.

## Casos negativos

Todo caso `expected_result: "invalid"` precisa fixar `expected_error` (no índice ou no fixture). O caso só passa se algum executor o rejeitar **e todas** as violações produzidas contiverem `expected_error`: um negativo prova um modo de falha isolado, não "qualquer erro".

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
| `schema-org.property-public.json` | Exportação schema.org usa somente a superfície pública e preserva os campos declarados no round-trip. |
| `schema-org.leaked-restricted-fields.invalid.json` | Exportador rejeita matrícula, coordenadas exatas e scores internos. |
| `schema-org.status-*.invalid.json` | Exportador rejeita estados que não podem ser publicados. |
| `conformance-cases.json` | Índice executável dos casos e de seus validadores especializados. |

Os demais fixtures de privacidade operacional (`processing-purpose`, `legal-basis-assessment`, `partner-relationship`, `field-allowlist`, `sharing-event`, `dsar-propagation`, `automated-decision`, `legacy-import-qualification`, `retention-policy`, `data-subject-request.deletion-fulfilled`) são casos `schema`.

## Verificação local

```bash
uv sync --frozen
uv run --frozen python scripts/validate_conformance.py   # ambiente travado por uv.lock (igual ao CI)
uv run scripts/validate_conformance.py                    # alternativa ad hoc via metadados PEP 723
```

## Teste comportamental PostgreSQL (`property_public`)

`tests/postgres/property_public.sql` roda no CI (job `contracts`) logo após aplicar `db/schema.sql` ao PostgreSQL 16, com `ON_ERROR_STOP`. Tudo acontece numa transação revertida. Cobre:

- redução de coordenadas a duas casas, ausência de materialização (alteração na base aparece na hora);
- `on_request` sem preço, `hidden` sem geografia, exposição `NULL`/`restricted` fail-closed, revogação por `published = false`;
- supressão de `property_status` `draft`/`off_market`/`archived` (com controle positivo `under_offer`);
- canal inativo e listing expirado (cada um com controle positivo);
- `display_price_amount`/`display_price_currency` sobrepondo o preço só com `price_display = 'visible'`;
- múltiplos listings: listing mais novo não público não vaza nem suprime o público mais antigo; o público mais recente prevalece; listing `archived` deixa de ser candidato;
- `information_schema.columns` da view igual à allowlist pública (`PUBLIC_SURFACE` de `scripts/export_schema_org.py`), sem `min_accepted_price`, `matricula`, `owner*`, `intelligence`, `addr_*` nem coordenadas exatas.

O teste não afirma nada sobre `building_name` com `address_display = 'approximate'`, que pode ser mascarado. Para rodar localmente:

```bash
psql -h 127.0.0.1 -U postgres -d pibras -v ON_ERROR_STOP=1 -f db/schema.sql
psql -h 127.0.0.1 -U postgres -d pibras -v ON_ERROR_STOP=1 -f tests/postgres/property_public.sql
```

## Gates de CI relacionados

Além do runner e do teste SQL, o job `contracts` roda `uv lock --check`, confere o SHA-256 do plano travado em `governance/plan-lock.json`, executa `shellcheck` em `scripts/qa/*.sh`, roda `scripts/qa/task-3.sh` (cenários negativos de identidade e release policy, sem tocar arquivos rastreados nem o índice Git) e prova que `check_domain_invariants.py` falha com diretório de entidades inexistente. `validate_release_policy.py` exige gates cumulativos (`final ⊇ rc ⊇ legal ⊇ rfc ⊇ identity`) e, a partir de `legal_approved`, confere os SHA-256 de `LICENSE-CODE`, `LICENSE-DOCS` e `licenses/*.txt` contra `licenses/PROVENANCE.json`.
