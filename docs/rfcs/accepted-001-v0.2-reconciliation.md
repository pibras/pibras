# RFC-001: reconciliação e aceitação do padrão v0.2

## Metadados

| Campo | Valor |
|---|---|
| RFC ID | PIBRAS-RFC-001 |
| Status | Accepted |
| Versão-alvo | v0.2 |
| Implementação | Concluída em `main`; aceita por decisão registrada |
| Compatibilidade esperada | Incompatível para writers de DDL; compatível para leitores |
| Data | 2026-08-21 |
| Revisores | Ronaldo (mantenedor), 2026-08-21, referência: PR de aceitação (URL registrada no merge) |

> Aceita conforme `RFC_PROCESS.md`: aprovação registrada de mantenedor
> nomeado com referência imutável de revisão, e `governance/release-policy.yaml`
> avançado para `phase: rfc_accepted` neste mesmo registro.

## Resumo

Propõe aceitar como padrão v0.2 o conjunto de contratos já reconciliado em
`main`: JSON Schema, Zod/TypeScript, DDL PostgreSQL, OpenAPI, fixtures golden
e documentos normativos, todos verificados por gates automatizados.

A implementação está pronta e verificável; o que falta é o rito de governança.
Esta RFC existe para que a v0.2 seja aceita por decisão registrada de
mantenedores, e não por acúmulo de commits.

## Problema

A v0.2 vem sendo descrita como *draft* desde a sua concepção
(`docs/PIBRAS-STANDARD-v0.2-draft.md`), enquanto os artefatos técnicos já
convergiram para ela. Isso cria três problemas concretos:

1. **Nenhum implementador sabe a que se conformar.** O README aponta a v0.2
   como "próximo padrão proposto", mas `schema/`, `types/` e `db/` já
   implementam a v0.2 reconciliada. Prosa e código discordam.
2. **O processo de governança nunca foi exercido.** `RFC_PROCESS.md` descreve
   estados e fluxo; nenhuma RFC chegou a `Accepted`. Para um padrão que se
   apresenta como governado, isso é um problema de credibilidade, não apenas
   de burocracia.
3. **A cadeia de release está travada.** `governance/release-policy.yaml`
   permanece em `phase: identity`. Sem RFC aceita não há `rfc_accepted`, sem
   `rfc_accepted` não há `legal_approved`, e portanto não há v1.0.0.

## Proposta

Aceitar a v0.2 como padrão vigente, com o escopo exato já implementado e
verificado. Nenhuma mudança de contrato adicional é proposta aqui: esta RFC
ratifica o que existe, e não introduz superfície nova.

Ao ser aceita:

1. `docs/PIBRAS-STANDARD-v0.2-draft.md` passa a `docs/PIBRAS-STANDARD-v0.2.md`
   com `Status: normativo` — **executado neste registro**;
2. `README.md` passa a apontar a v0.2 como fonte de verdade, movendo a v0.1.0
   para histórico;
3. `governance/release-policy.yaml` avança para `phase: rfc_accepted`,
   registrando os mantenedores aprovadores e as referências imutáveis de
   revisão;
4. `docs/VERSIONING.md` registra a promoção conforme a sua própria regra.

## Entidades e campos afetados

Todas as mudanças já estão em `main`. Detalhe completo com antes/depois em
[`docs/migrations/v0.1.0-to-v0.2.md`](../migrations/v0.1.0-to-v0.2.md).

### Breaking (writers de banco)

| Mudança | Superfície |
|---|---|
| `audit_log.change_type`: `TEXT` → enum `audit_change_type NOT NULL` | DDL |
| `trust_tier`: adicionado `CHECK (trust_tier BETWEEN 1 AND 6)` | DDL |
| `ownership`: `OR` inclusivo → `num_nonnulls(unit_id, property_id) = 1` | DDL |
| `ownership`: participação agregada limitada a 100% por trigger | DDL |
| `media_asset`: `scope='listing'` passa a exigir `listing_id` | DDL |

Leitores não são afetados: nenhum campo foi removido nem renomeado.

### Aditivas e de conformidade

| Mudança | Superfície |
|---|---|
| `ExposureRule.field_visibility`: `default: {}` explícito | JSON Schema |
| `z.record(z.unknown())` → `z.record(z.string(), z.unknown())` | Zod v4 |
| 10 campos required deixam de ter `.default()` silencioso em Zod | Zod |
| 34 objetos passam a `.strict()`, espelhando `additionalProperties: false` | Zod |
| `property_public`: projeção pública governada, fail-closed | DDL |
| Projeção schema.org executável a partir de `property_public` | mappings |

## Compatibilidade

**Janela.** A v0.1.0 permanece legível durante toda a v0.2. Os aliases
`schema/mbras.schema.json` e `types/mbras.ts` são caminhos de compatibilidade
declarados e **não podem** ser removidos antes da v2.0.

**Para leitores.** Compatível. Nenhuma remoção ou renomeação de campo.

**Para writers de banco.** Incompatível nos cinco pontos acima. Um writer que
gravava `change_type` livre, `trust_tier` fora de 1–6, titularidade em dois
eixos simultâneos, participação somando mais de 100% ou mídia de listing sem
`listing_id` passa a ser rejeitado pelo banco. Em todos os casos o dado
anterior era ambíguo ou inválido segundo o próprio padrão; a mudança torna a
regra executável em vez de documental.

**Migração.** Ver §Plano de migração.

## Segurança e LGPD

Esta RFC não afeta bases legais, DSAR, retenção ou compartilhamento. Ela
ratifica controles que endurecem a exposição:

- **`property_public` é fail-closed.** Cinco condições independentes precisam
  ser verdadeiras para um imóvel aparecer: listing `exposure_level` público,
  publicado, ativo, não expirado e em canal ativo. Qualquer revogação retira a
  linha imediatamente, porque a view consulta as tabelas base.
- **Coordenadas públicas nunca excedem duas casas decimais** (~1 km),
  independentemente da configuração do listing.
- **`address_display = 'hidden'`** anula cidade, estado, bairro, coordenadas e
  nome do edifício.
- **Matrícula, PII, documentos e scores internos** não são selecionáveis na
  superfície pública — a impossibilidade é estrutural, não procedural.
- **Caso default-deny exigido pelo processo:** um imóvel sem listing
  qualificado não aparece em `property_public`. Verificado em
  `tests/postgres/property_public.sql`.

## Exemplos

Antes (v0.1.0), DDL aceitava qualquer texto e titularidade ambígua:

```sql
change_type   TEXT,                      -- insert | update | delete
CHECK (unit_id IS NOT NULL OR property_id IS NOT NULL)
```

Depois (v0.2), a regra é executável:

```sql
change_type   audit_change_type NOT NULL,
CHECK (num_nonnulls(unit_id, property_id) = 1)
```

Antes, o SDK TypeScript aceitava um payload que o schema canônico rejeitava:

```ts
ExposurePolicy.parse({ id, resource_type, exposure_level, created_at, updated_at })
// aceito: default_decision recebia "deny" silenciosamente
```

Depois, ambos exigem decisão explícita:

```ts
ExposurePolicy.parse({ ... })  // lança: default_decision é obrigatório
```

## Testes de conformidade

Toda mudança tem gate executável; nenhuma depende de revisão manual.

| Gate | Comando | Cobre |
|---|---|---|
| Paridade de contratos | `uv run scripts/check_contract_parity.py` | JSON Schema ↔ Zod ↔ DDL, incluindo `PIBRAS-PAR-005` (defaults em campos required) e `PIBRAS-PAR-006` (strictness) |
| Invariantes de domínio | `uv run scripts/check_domain_invariants.py` | coerência Building/Unit/Property |
| Conformidade | `uv run scripts/validate_conformance.py` | fixtures golden positivas e negativas |
| OpenAPI | `uv run scripts/validate_openapi.py` | superfície de referência e segurança |
| Tipos | `npm run typecheck && npm run test:types` | 63 testes |
| Banco real | `psql -f db/schema.sql` + `tests/postgres/property_public.sql` | DDL em PostgreSQL 16 e comportamento fail-closed |

Todos rodam em CI a cada PR, aplicando o DDL a um PostgreSQL 16 limpo.

## Plano de migração

Para operadores com dados v0.1.0 em produção:

1. **Auditar antes de migrar.** Identificar linhas que violarão as novas
   restrições:

   ```sql
   SELECT id FROM audit_log WHERE change_type NOT IN ('insert','update','delete');
   SELECT id FROM ownership WHERE num_nonnulls(unit_id, property_id) <> 1;
   SELECT unit_id, SUM(ownership_pct) FROM ownership
     WHERE record_state='active' AND owner_role='owner'
     GROUP BY unit_id HAVING SUM(ownership_pct) > 100;
   SELECT id FROM media_asset WHERE scope='listing' AND listing_id IS NULL;
   ```

2. **Corrigir os dados**, não relaxar as restrições. Cada violação indica
   ambiguidade real: titularidade em dois eixos, participação impossível ou
   mídia de anúncio sem anúncio.

3. **Aplicar o DDL** em transação, com rollback disponível.

4. **Rodar os gates** contra o banco migrado antes de expor qualquer canal.

**Rollback.** As restrições podem ser removidas com `ALTER TABLE ... DROP
CONSTRAINT`; o enum `audit_change_type` exige converter a coluna de volta para
`TEXT`. Nenhum dado é destruído pela migração.

**Exclusões.** Entidades comerciais e de inteligência experimentais
(`property_intelligence`, `lead_interest`, `visit`, `offer`) permanecem fora da
conformidade v1 e não são objeto desta RFC.

## Alternativas consideradas

**Manter a v0.2 como draft indefinidamente.** Rejeitada: prosa e código já
discordam, e nenhum implementador externo consegue determinar o alvo.

**Aceitar apenas as mudanças aditivas, adiando as breaking.** Rejeitada: as
cinco mudanças breaking são precisamente as que tornam executáveis regras que
o padrão já declarava. Adiá-las preservaria a divergência entre documento e
enforcement.

**Publicar como v1.0.0 diretamente.** Rejeitada: a v1.0.0 exige licença
aprovada, identidade neutra confirmada, release assinado e — criticamente —
evidência de interoperabilidade externa. Nada disso depende desta RFC, e
antecipar o número da versão não anteciparia a maturidade.

## Questões abertas

1. **Quem é o mantenedor aprovador?** Resolvido: Ronaldo, 2026-08-21,
   aprovando o PR de aceitação desta RFC.
2. **A promoção do arquivo draft deve ocorrer nesta RFC ou em commit
   separado?** Recomenda-se separado, para que a aceitação seja um commit de
   governança auditável e a renomeação não se misture ao registro da decisão.
3. **Licenciamento permanece bloqueante para publicação**, ainda que não para
   a aceitação da RFC. `LICENSE` continua com "License decision pending".
4. **RESO permanece fora de escopo** por questão jurídica registrada em
   `mappings/reso-to-pibras.md`, não por limitação técnica.

## Notas de verificação pós-aceitação (errata, 2026-12-01)

> As notas abaixo foram **acrescentadas** depois da aceitação, conforme a regra
> de errata de `RFC_PROCESS.md` (§`review_reference` imutável). O texto
> aceito acima, a decisão e o `review_reference` não foram alterados. As notas
> corrigem afirmações factuais que não se sustentavam no repositório na data
> da aceitação ou que foram superadas depois. Verificação feita contra a
> revisão `5411f62`.

| # | Trecho da RFC | Verificação | Situação |
|---|---|---|---|
| N1 | Metadados, "Revisores": "PR de aceitação (URL registrada no merge)" | O `review_reference` registrado é `https://github.com/pibras/pibras/pull/9` (`governance/release-policy.yaml`, gate `rfc`), e o commit de aceitação é `dfe3337` | Esclarecido |
| N2 | Nota de aceitação: "Aceita conforme `RFC_PROCESS.md`: aprovação registrada de mantenedor nomeado com referência imutável" | Na data da aceitação, essa regra **não** estava escrita em `RFC_PROCESS.md`. Ela vivia em `schema/release-policy.schema.json` (`minContains: 1`), em `scripts/validate_release_policy.py` e em `docs/plans/pibras-10-of-10-amendment-notes.md` (Amendment 001). A regra foi formalizada em `RFC_PROCESS.md` em 2026-12-01 (§Critérios de aceitação, §Quórum), e esta RFC aparece lá como precedente pré-2026-12-01 | Corrigido no processo |
| N3 | §Entidades e campos afetados: "Detalhe completo com antes/depois em `docs/migrations/v0.1.0-to-v0.2.md`" | Na aceitação, o guia só cobria 2 das 5 mudanças breaking (`change_type`, `trust_tier`), além de citar caminhos inexistentes (`PIBRAS-STANDARD-v0.2-draft.md`, `samples/`). O guia foi completado em 2026-12-01 com as 5 breaking, as aditivas, auditoria, SQL e rollback, e traz uma tabela de rastreabilidade com cada linha desta RFC (§0 do guia) | Corrigido no guia |
| N4 | Tabela aditiva: "34 objetos passam a `.strict()`" | Medido: `3d8d01a` acrescentou **35** ocorrências de `.strict()` em `types/mbras.ts` (a mensagem do commit cita 34 schemas). Com as 8 que já existiam, há **43** ocorrências em `5411f62`. O gate `PIBRAS-PAR-006` cobre todas | Contagem corrigida |
| N5 | Classificação de `property_public` e das mudanças Zod como "aditivas" | Correta para o contrato JSON Schema canônico. Para quem publicava a partir de `property_full`, que a v0.1.0 descrevia como "view de leitura (site / portais / CRM)", e para quem dependia da tolerância do SDK Zod, o efeito é incompatível. O guia de migração trata esses itens como B5, com o rigor das breaking | Esclarecido |
| N6 | §Plano de migração, consulta de soma de `ownership` | A consulta sugerida só cobre o eixo `unit_id`. O guia (B3) cobre `unit_id` e `property_id` e explica que o trigger diferido não revalida linhas preexistentes | Corrigido no guia |
| N7 | §Testes de conformidade: "Todos rodam em CI a cada PR", incluindo `tests/postgres/property_public.sql` | Na aceitação e em `5411f62`, o CI aplicava `db/schema.sql`, mas **não** executava `tests/postgres/property_public.sql`. O caso default-deny exigido por `RFC_PROCESS.md` só era verificado localmente. A integração ao job `contracts` cabe à frente M5 da rodada de remediação `pibras-improve-20261201-0057`; confira `.github/workflows/ci.yml` na revisão em uso | Resolvido em `5ca1228` (ver "Fechamento das erratas N7 e N9") |
| N8 | Questão aberta 3: "`LICENSE` continua com 'License decision pending'" | Superado: licença dual Apache-2.0 + CC BY 4.0 adotada em 2026-08-23 (gate `legal`, `phase: legal_approved`), e licenciante nomeado em `LICENSE` em 2026-12-01. A adoção foi uma aprovação do mantenedor, sem parecer jurídico externo (`GOVERNANCE.md`) | Superado |
| N9 | Proposta, item 2: "`README.md` passa a apontar a v0.2 como fonte de verdade, movendo a v0.1.0 para histórico" | `docs/VERSIONING.md` e `docs/PIBRAS-STANDARD-v0.2.md` declaram desde 2026-12-01 a v0.2 como única fonte normativa e a v0.1.0 como baseline histórica / compatibilidade v1. Em `5411f62`, o índice do `README.md` ainda chamava `PROPERTY-STANDARD-v0.1.md` de "fonte de verdade" (linha 14). Corrigir isso cabe à frente M6 | Resolvido em `5ca1228` (ver "Fechamento das erratas N7 e N9") |
| N10 | Metadados da RFC: a tabela "Metadados" não segue o template de `RFC_PROCESS.md` (§Template) | O template exige `Autor(es) e afiliação`, `Conflito de interesses declarado`, `Revisão pública` e `Regra de quórum`. Esta RFC não os traz, porque foi aceita antes de o template existir. Preenchimento retroativo na seção "Metadados retroativos (precedente)" abaixo | Esclarecido (precedente) |

### Fechamento das erratas N7 e N9

Verificação feita em 2026-12-01 contra a revisão `5ca1228`. As linhas N7 e N9
foram fechadas por **nota de errata**: o texto aceito desta RFC, a decisão e o
`review_reference` não foram alterados.

- **N7, resolvido em `5ca1228`.** O job `contracts` de
  `.github/workflows/ci.yml` aplica `db/schema.sql` a um PostgreSQL 16 limpo e,
  em seguida, executa `tests/postgres/property_public.sql` com
  `-v ON_ERROR_STOP=1` (passo "Run property_public behavioral test on
  PostgreSQL 16"). O caso default-deny exigido por `RFC_PROCESS.md` deixou de
  ser verificado só localmente. A afirmação "Todos rodam em CI a cada PR" passa
  a ser verdadeira também para o gate de banco real. O CI continua **sem**
  executar o SQL de migração B1 a B5 do guia (`docs/REPOSITORY.md`, tabela de
  controles).
- **N9, resolvido em `5ca1228`.** `README.md` aponta
  `docs/PIBRAS-STANDARD-v0.2.md` como norma vigente (linha de abertura e
  "Regra de precedência" do índice de autoridade) e classifica
  `docs/PROPERTY-STANDARD-v0.1.md` como baseline histórica. A frase de
  `5411f62` que o chamava de "fonte de verdade" foi removida.

### Metadados retroativos (precedente)

Registro **acrescentado** em 2026-12-01, conforme a regra de errata de
`RFC_PROCESS.md`. Os campos abaixo não existiam no template quando a RFC foi
aceita. Eles não alteram a decisão nem o `review_reference`, e não foram
declarados à época: o precedente vale como exceção única, anterior a
2026-12-01.

| Campo do template | Valor retroativo |
|---|---|
| Autor(es) e afiliação | Não declarado à época (precedente). O único aprovador registrado é Ronaldo, mantenedor (`MAINTAINERS.md`) |
| Conflito de interesses declarado | Não declarado à época (precedente). A RFC beneficia a implementação de referência mantida pelos patrocinadores iniciais; a política vigente está em `GOVERNANCE.md` (§Conflito de interesses) |
| Revisão pública | Pull request #9 (`review_reference` em `governance/release-policy.yaml`, gate `rfc`). A janela mínima de 14 dias não era exigida na data |
| Regra de quórum | Regra de mantenedor único, aprovação registrada com referência imutável. A formalização veio depois, em `RFC_PROCESS.md` |

Toda RFC `accepted-*` posterior a 2026-12-01 deve trazer esses campos no
cabeçalho. Um lint automático desse requisito ainda não existe.
