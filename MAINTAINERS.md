# Mantenedores do PIBRAS

As regras de decisão estão em [`GOVERNANCE.md`](GOVERNANCE.md) e
[`RFC_PROCESS.md`](RFC_PROCESS.md). Este arquivo diz quem as exerce.

## Mantenedores ativos

| Nome | Afiliação declarada | Papéis | Desde |
|---|---|---|---|
| Ronaldo | Patrocinadores iniciais: ver [conflito de interesses](GOVERNANCE.md#conflito-de-interesses) | Mantenedor; aprovador de RFC; aprovador dos gates `identity`, `rfc` e `legal`; release manager; contato de segurança | 2026-07-10 (baseline) |

**Contato.** Use issues e PRs em `https://github.com/pibras/pibras`. Para
vulnerabilidades, siga [`SECURITY.md`](SECURITY.md); nunca use issue pública. Para
relatos de conduta, siga [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

**Identificação verificável pendente.** Este arquivo ainda não registra o
handle público do mantenedor no GitHub, nem sobrenome. Enquanto isso, a
aprovação registrada em `governance/release-policy.yaml` só é verificável pela
referência do PR (`review_reference`). `.github/CODEOWNERS` usa o handle de
equipe `@pibras/maintainers`, cuja existência também não foi verificada; o
arquivo explica as limitações. Registrar o handle é uma decisão do próprio
mantenedor.

## Situação: mantenedor único

O projeto tem hoje **um** mantenedor ativo, e por isso as decisões seguem a
[regra interina de mantenedor único](RFC_PROCESS.md#regra-interina-mantenedor-único).
Isso é uma limitação conhecida, não um modelo-alvo:

- todas as aprovações registradas em `governance/release-policy.yaml` vêm
  desse mantenedor;
- a revisão é pública (PR, janela mínima de 14 dias), mas não é
  independente;
- **antes da v1.0.0**, este arquivo precisa listar pelo menos dois
  mantenedores ativos independentes
  ([transição obrigatória](RFC_PROCESS.md#transição-obrigatória-dois-ou-mais-mantenedores-independentes)).

## Como se tornar mantenedor

1. **Histórico de contribuição.** Contribuições substantivas aceitas (PRs,
   revisões de RFC, fixtures de conformidade, implementações) ao longo de pelo
   menos três meses.
2. **Indicação.** Um PR que adiciona a pessoa a este arquivo, com nome,
   afiliação, papéis propostos e declaração de conflito de interesses. A
   autoindicação é permitida.
3. **Janela pública** de 14 dias no PR de indicação.
4. **Aprovação** conforme o quórum vigente em `RFC_PROCESS.md`.

**Independência.** Para cumprir a transição antes da v1.0.0, um mantenedor
conta como independente quando não tem vínculo empregatício, societário ou de
controle com a mesma organização de outro mantenedor, nem com os
patrocinadores iniciais.

## Saída e status emérito

Um mantenedor pode se retirar por PR neste arquivo, passando a "Emérito".
Também passa a "Emérito", por decisão dos demais mantenedores registrada em PR,
quem ficar 12 meses sem atividade de revisão. Se a saída deixar o projeto com
um único mantenedor, a regra interina volta a valer e isso é registrado
neste arquivo.

## Emeritus

Nenhum.
