# Processo de RFC

Use RFC para mudanças que alterem entidades, campos, enums, política de
segurança, LGPD, compatibilidade, feeds ou versionamento. Mudanças PATCH
(`docs/VERSIONING.md`) que não alteram contrato, como correção editorial,
exemplo ou link, não exigem RFC: basta um PR revisado.

## Estados

| Estado | Efeito |
|---|---|
| Draft | Proposta sem ID atribuído e sem efeito normativo. |
| Review | ID atribuído; em revisão pública pela janela mínima. Sem efeito normativo. |
| Accepted | Aprovada conforme os [critérios de aceitação](#critérios-de-aceitação) e refletida em todos os artefatos aplicáveis. |
| Rejected | Encerrada sem alteração do padrão. |
| Superseded | Substituída por uma RFC posterior identificada. |

Criar um arquivo não equivale a submeter, aceitar ou implementar a proposta.

## Nomenclatura e IDs

| Estado | Arquivo | `RFC ID` |
|---|---|---|
| Draft | `docs/rfcs/draft-<slug>.md` | `Unassigned` |
| Review | `docs/rfcs/review-NNN-<slug>.md` | `PIBRAS-RFC-NNN` |
| Accepted | `docs/rfcs/accepted-NNN-<slug>.md` | `PIBRAS-RFC-NNN` |
| Rejected | `docs/rfcs/rejected-NNN-<slug>.md` | `PIBRAS-RFC-NNN` |
| Superseded | mantém o arquivo `accepted-NNN-<slug>.md`; `Status` passa a `Superseded by PIBRAS-RFC-MMM` | inalterado |

- `NNN` é sequencial, com três dígitos, atribuído por um mantenedor quando a
  RFC entra em Review. Um ID nunca é reutilizado, nem quando a RFC é
  rejeitada.
- A troca de estado é um `git mv` no mesmo PR que registra a decisão, para que
  o histórico do arquivo fique contínuo.
- `<slug>` fica fixo desde o draft.

## Critérios de aceitação

Uma RFC só passa a `Accepted` quando **todos** os itens abaixo estão cumpridos
e registrados:

1. **Template completo**, incluindo compatibilidade, segurança e LGPD,
   exemplos e plano de migração.
2. **Janela de revisão pública cumprida**: no mínimo **14 dias corridos** em
   `Review`, contados da abertura pública do PR da RFC. Todos os comentários
   substantivos precisam estar respondidos no PR.
3. **Caso default-deny** para toda mudança de segurança ou exposição, com um
   teste executável identificado.
4. **Guia de migração** em `docs/migrations/` para toda mudança breaking, com
   antes/depois, auditoria pré-migração e rollback.
5. **Gates executáveis verdes** em CI na revisão exata que será aceita.
6. **Aprovação registrada** conforme a regra de [quórum](#quórum) vigente, com
   [`review_reference` imutável](#review_reference-imutável).
7. **Registro atualizado**: o metadado `Status` da RFC, a
   [tabela de registro](#registro), o índice do `README.md`,
   `docs/VERSIONING.md` (quando houver promoção de versão) e `CHANGELOG.md`.
8. **Política de release**: quando a RFC aciona um gate de
   `governance/release-policy.yaml`, a aprovação é acrescentada lá com o mesmo
   `review_reference`. O schema `schema/release-policy.schema.json` e
   `scripts/validate_release_policy.py` validam esse registro.

**Correção de segurança urgente.** Pode ser aceita com janela menor que 14
dias, desde que isso fique registrado nos metadados. A RFC volta à revisão
pública depois da divulgação coordenada (`SECURITY.md`) e precisa ser
ratificada em até 30 dias.

**Vigência.** Os critérios desta seção valem para decisões tomadas a partir de
2026-12-01. A PIBRAS-RFC-001 foi aceita em 2026-08-21 sob a regra anterior:
uma aprovação de mantenedor com referência imutável, sem janela mínima. Ela
está registrada como precedente na tabela de registro e não é reaberta por
esta mudança.

## `review_reference` imutável

`review_reference` aponta para a evidência pública e imutável da revisão.
Valores aceitos:

- URL de um PR **mergeado** em `https://github.com/pibras/pibras/pull/<N>`;
- SHA completo, de 40 caracteres hexadecimais, do commit de merge;
- tag anotada e assinada.

Não são aceitos: branch, PR aberto, link de chat ou ata não versionada. Depois
de registrado, o `review_reference` não é editado. Correções entram como nota
de errata acrescentada à RFC.

## Quórum

### Regra interina: mantenedor único

Enquanto [`MAINTAINERS.md`](MAINTAINERS.md) listar um único mantenedor ativo,
uma RFC é aceita com:

1. a aprovação desse mantenedor, com `review_reference` imutável;
2. a janela pública de 14 dias cumprida e os comentários respondidos;
3. o registro explícito, no metadado `Regra de quórum` da RFC, de que a
   aceitação ocorreu sob a regra interina;
4. a declaração de conflito de interesses do autor e do aprovador, conforme
   `GOVERNANCE.md`. Quando a RFC beneficia um produto de patrocinador, a
   janela mínima passa a **30 dias**.

Essa regra existe porque exigir dois aprovadores distintos com um só
mantenedor tornaria a aceitação impossível por construção. O mecanismo
executável correspondente é `minContains: 1` em
`schema/release-policy.schema.json`, e a justificativa está em
`docs/plans/pibras-10-of-10-amendment-notes.md`, Amendment 001.

### Transição obrigatória: dois ou mais mantenedores independentes

- **Antes da tag `v1.0.0`**, `MAINTAINERS.md` precisa listar pelo menos dois
  mantenedores ativos **independentes**: sem vínculo empregatício,
  societário ou de controle com a mesma organização.
- Desde que houver dois mantenedores ativos, toda aceitação de RFC exige pelo
  menos **duas aprovações de mantenedores distintos**. Se a RFC beneficiar
  produto de patrocinador, ao menos uma das aprovações tem de vir de
  mantenedor sem vínculo com esse patrocinador.
- A transição inclui reforçar o gate executável (`minContains: 2` mais uma
  checagem de aprovadores distintos), conforme a condição de revisita do
  Amendment 001.
- **Nenhuma tag `v1.0.0` pode ser criada sob a regra interina.**

## Registro

| RFC | Arquivo | Status | Regra de quórum | Efeito atual |
|---|---|---|---|---|
| PIBRAS-RFC-001 | [`docs/rfcs/accepted-001-v0.2-reconciliation.md`](docs/rfcs/accepted-001-v0.2-reconciliation.md) | Accepted (2026-08-21) | Precedente pré-2026-12-01: um mantenedor, `review_reference` = PR #9 | v0.2 promovida a padrão vigente; ver `governance/release-policy.yaml` |
| — | [`docs/rfcs/draft-offer-fsm.md`](docs/rfcs/draft-offer-fsm.md) | Draft / Unassigned | — | Nenhum |
| — | [`docs/rfcs/draft-money-settlement.md`](docs/rfcs/draft-money-settlement.md) | Draft / Unassigned | — | Nenhum |
| — | [`docs/rfcs/draft-presentation-context.md`](docs/rfcs/draft-presentation-context.md) | Draft / Unassigned | — | Nenhum |

## Fluxo

```txt
1. Abrir o draft (docs/rfcs/draft-<slug>.md) num PR
2. Explicar o problema
3. Descrever a mudança
4. Listar o impacto em compatibilidade
5. Adicionar exemplos antes/depois
6. Atualizar o De/Para e o guia de migração quando houver migração
7. Adicionar ou atualizar golden tests
8. Revisar LGPD e segurança (caso default-deny)
9. Mantenedor atribui o ID → review-NNN-<slug>.md; começa a janela pública
10. Ao fim da janela: aprovar ou rejeitar conforme o quórum vigente
11. Registrar review_reference e renomear para accepted-/rejected-NNN-<slug>.md
12. Publicar as release notes em CHANGELOG.md
```

## Template

```md
# RFC: <titulo>

## Metadados

| Campo | Valor |
|---|---|
| RFC ID | Unassigned / PIBRAS-RFC-NNN |
| Status | Draft / Review / Accepted / Rejected / Superseded by ... |
| Versão-alvo | |
| Compatibilidade esperada | |
| Autor(es) e afiliação | |
| Conflito de interesses declarado | nenhum / descrição |
| Revisão pública | início AAAA-MM-DD · fim AAAA-MM-DD |
| Regra de quórum | interina (mantenedor único) / dois ou mais mantenedores |
| Revisores e review_reference | |

## Resumo
## Problema

## Proposta

## Entidades e campos afetados

## Compatibilidade

## Segurança e LGPD

## Exemplos

## Testes de conformidade

## Plano de migração
## Alternativas consideradas
## Questões abertas
```

## Regras

- Nenhuma mudança de schema sem exemplo.
- Nenhuma mudança de segurança sem caso default-deny.
- Nenhuma mudança de ingestão sem regra de conflito.
- Nenhuma remoção sem janela de compatibilidade documentada.
- Nenhuma mudança breaking sem guia em `docs/migrations/`.
