# Como contribuir para o PIBRAS

Obrigado pelo interesse em contribuir. O PIBRAS é um padrão aberto: contribuições de
implementadores, fornecedores, especialistas em LGPD e desenvolvedores
independentes são bem-vindas, sob as mesmas regras para todos, inclusive os
patrocinadores.

## Tipos de contribuição

| Tipo | Caminho | Exige RFC? |
|---|---|---|
| Correção editorial, link, exemplo, documentação sem mudança de contrato (PATCH) | PR direto | Não |
| Novo fixture de conformidade para regra já normativa | PR direto | Não |
| Mudança em entidade, campo, enum, segurança, LGPD, compatibilidade, feed ou versionamento | [`RFC_PROCESS.md`](RFC_PROCESS.md) | Sim |
| Vulnerabilidade | [`SECURITY.md`](SECURITY.md), **nunca** em issue pública | — |

Na dúvida, abra uma issue antes do PR.

## Ambiente

As versões canônicas são Python `3.13.9`, uv `0.9.7`, Node `22.22.3` e npm
`10.9.8`. O estado é travado por `uv.lock` e `package-lock.json`.

```bash
uv sync --frozen
npm ci
```

## Verificação canônica

Este fluxo é o mesmo para contribuidores e mantenedores e **espelha os checks**
de `.github/workflows/ci.yml` e [`README.md`](README.md#verificação-local). Um
PR só deve ser mergeado com todos os gates verdes na revisão exata do merge.

### Gates integrados (mesmos comandos da CI)

```bash
bash scripts/qa/verify.sh conformance
bash scripts/qa/verify.sh contracts
```

O segundo comando cobre contratos, testes comportamentais em PostgreSQL 16
descartável, paridade e auditorias. Com PostgreSQL 16 instalado localmente,
defina `PG_BINDIR` com o diretório dos binários; o modo padrão usa Docker.

### Checks rápidos individuais

```bash
uv lock --check
uv run scripts/validate_conformance.py
uv run scripts/validate_openapi.py
uv run openapi-spec-validator openapi.yaml
uv run scripts/check_identity.py
uv run scripts/validate_release_policy.py governance/release-policy.yaml
npm run typecheck
npm run test:types
```

Os validadores rodam via `uv run scripts/...`, nunca com `python3 scripts/...`
direto.

> `scripts/check_identity.py` só examina arquivos rastreados (`git ls-files`).
> Arquivos novos só entram na checagem depois do `git add`. Rode o checker
> depois de adicionar os arquivos ao índice.

### Checklist do mantenedor antes do merge

1. CI verde no SHA exato que será mergeado.
2. Classificação semântica declarada (MAJOR/MINOR/PATCH, `docs/VERSIONING.md`).
3. Mudança breaking acompanhada de guia em `docs/migrations/` (antes/depois,
   auditoria, rollback).
4. Mudança de segurança ou exposição com caso default-deny executável.
5. Entrada em `CHANGELOG.md`.
6. Licença do caminho conferida em `licenses/APPLICABILITY.md`; arquivo em
   caminho novo exige atualização do mapa.
7. Todos os commits com `Signed-off-by` (DCO).
8. Quando o PR aceita uma RFC: `review_reference` registrado conforme
   `RFC_PROCESS.md`.

## Regras de conteúdo

- **Identidade neutra.** Não use a sigla de marca do patrocinador fundador fora
  dos documentos históricos isentos listados em `governance/release-policy.yaml`
  (`brand_exempt_paths`); o CI bloqueia. Use "PIBRAS" ou termos neutros.
- **Sem dados reais.** Fixtures, exemplos e testes usam apenas dados
  sintéticos: nada de CPF/CNPJ, telefone, e-mail, endereço ou matrícula reais,
  nem segredos. O `detect-secrets` roda em CI, mas não detecta dados pessoais.
- **Commits** no formato Conventional Commits, `tipo(escopo): descrição` no
  imperativo, com até 72 caracteres na primeira linha.

## Licenciamento das contribuições (inbound = outbound)

Toda contribuição é licenciada sob a mesma licença do caminho em que entra,
conforme [`licenses/APPLICABILITY.md`](licenses/APPLICABILITY.md):

- Apache-2.0 para código, schemas, DDL, testes e demais artefatos técnicos
  (Apache-2.0 §5);
- CC BY 4.0 para documentação e texto da especificação.

Não há CLA. O contribuidor mantém o copyright da própria contribuição e a
licencia nesses termos.

## Developer Certificate of Origin (DCO)

Todo commit precisa do sign-off do
[Developer Certificate of Origin 1.1](https://developercertificate.org/):

```bash
git commit -s -m "fix(schema): corrige formato de external_ids"
# adiciona: Signed-off-by: Seu Nome <seu-email>
```

O sign-off declara que você tem o direito de submeter a contribuição sob a
licença do projeto, nos termos do DCO 1.1. O histórico anterior não é reescrito.

> Hoje o CI ainda não verifica o sign-off automaticamente. A checagem é feita
> manualmente pelo mantenedor (item 7 do checklist). O template de PR
> (`.github/PULL_REQUEST_TEMPLATE.md`) traz uma caixa de confirmação do
> sign-off, que é um lembrete e não uma verificação.

## Conduta

A participação neste projeto segue o [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)
(Contributor Covenant 2.1). As discussões em issues, PRs e RFCs são técnicas e
respeitosas. Crítica é dirigida a propostas, não a pessoas. Divergências
técnicas são resolvidas pelo processo de RFC e pelo quórum de
`RFC_PROCESS.md`.

## Revisão e responsabilidade (CODEOWNERS)

`.github/CODEOWNERS` indica quem é solicitado para revisão. Ele **não** é um
controle de aprovação enquanto a proteção de branch e a revisão obrigatória não
forem verificáveis no repositório.
