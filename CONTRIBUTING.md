# Como contribuir com o PIBRAS

Obrigado pelo interesse. O PIBRAS é um padrão aberto: contribuições de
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

Este fluxo é o mesmo para contribuidores e mantenedores e **espelha todos os
passos** de `.github/workflows/ci.yml` (jobs `conformance` e `contracts`), na
mesma ordem. Um PR só pode ser mergeado com todos os passos verdes na revisão
exata do merge. Quando o `ci.yml` mudar, esta seção muda no mesmo PR; o
`ci.yml` é a fonte, e esta lista é a sua transcrição.

```bash
# 0. Instalação (job `contracts`)
uv sync --frozen
npm ci

# 1. Lockfile e plano imutável
uv lock --check
uv run --frozen python - <<'PY'
import hashlib, json, pathlib, sys
lock = json.loads(pathlib.Path("governance/plan-lock.json").read_text(encoding="utf-8"))
plan = pathlib.Path(lock["plan_path"])
actual = hashlib.sha256(plan.read_bytes()).hexdigest()
if actual != lock["sha256"]:
    sys.exit(f"plan lock mismatch: {plan} sha256 {actual} != {lock['sha256']}")
print(f"plan lock OK: {plan} sha256 {actual}")
PY

# 2. Testes (inclui tests/contracts/test_governance_docs.py)
uv run pytest
npm run typecheck
npm run test:types

# 3. Contratos canônicos
uv run --frozen python scripts/validate_conformance.py
uv run scripts/validate_openapi.py
uv run openapi-spec-validator openapi.yaml
uv run scripts/check_contract_parity.py
uv run scripts/check_domain_invariants.py --entities tests/contracts/aligned/entities

# 3a. O verificador de invariantes deve FALHAR com diretório inexistente
! uv run scripts/check_domain_invariants.py --entities /tmp/no-such-entities --format text

# 3b. Paridade profunda JSON Schema x Zod x DDL x OpenAPI
uv run scripts/check_deep_contract_parity.py

# 4. Gates de governança
uv run scripts/check_identity.py
uv run --frozen python scripts/validate_release_policy.py governance/release-policy.yaml
bash scripts/qa/task-3.sh --report "$(mktemp -d)/task-3-manifest.json"

# 4a. Superfície publicada (dist/): build, conteúdo do pacote e smoke de adoção
npm run build
npm pack --dry-run --json
npm run smoke:adoption        # o CI roda `node scripts/smoke_adoption.mjs`

# 5. Lint dos scripts de QA
uv run shellcheck scripts/qa/*.sh

# 6. Auditoria de dependências e segredos
uv run pip-audit
npm audit --audit-level=moderate
git ls-files -z | xargs -0 uv run detect-secrets-hook --baseline .secrets.baseline

# 7. DDL de referência e teste de comportamento em PostgreSQL 16 limpo
psql -h 127.0.0.1 -U postgres -d pibras -v ON_ERROR_STOP=1 -f db/schema.sql
psql -h 127.0.0.1 -U postgres -d pibras -v ON_ERROR_STOP=1 -f tests/postgres/property_public.sql
psql -h 127.0.0.1 -U postgres -d pibras -v ON_ERROR_STOP=1 -f tests/postgres/governance.sql
```

O job `conformance` do CI roda, num ambiente só com as dependências de runtime,
`uv sync --frozen --no-default-groups` e
`uv run --frozen --no-sync python scripts/validate_conformance.py`. Localmente,
o passo 3 já cobre o mesmo runner.

Os validadores rodam via `uv run scripts/...`, nunca com
`python3 scripts/...` direto. A única exceção é o runner de conformidade e o
verificador do plano, que o CI executa com `uv run --frozen python ...` para
manter o ambiente travado pelo `uv.lock`.

O passo 7 assume um PostgreSQL 16 vazio em `127.0.0.1` com o banco `pibras` e o
usuário `postgres` sem senha, como o serviço do CI. Ajuste host, usuário e
banco ao seu ambiente. `tests/postgres/governance.sql` roda como superusuário
(a seção de papéis usa `SET LOCAL ROLE`) e desfaz tudo ao final, então pode
rodar logo depois de `property_public.sql` no mesmo banco.

No CI, o manifesto do `scripts/qa/task-3.sh` é publicado com
`actions/upload-artifact` (retenção de 30 dias) logo depois do passo 4; esse
envio não tem equivalente local. O passo 4a precisa de `dist/`, que o
`npm run build` gera e o `.gitignore` exclui.

Fora da lista do CI, o DCO (item 7 do checklist abaixo) é conferido
manualmente, e o SQL de migração B1 a B5 do guia não é executado por nenhum
teste (`docs/REPOSITORY.md`, tabela de controles).

> `scripts/check_identity.py` só examina arquivos rastreados (`git ls-files`).
> Arquivos novos só entram na checagem depois do `git add`. Rode o checker
> depois de adicionar os arquivos ao índice.

### Checklist do mantenedor antes do merge

1. CI verde no SHA exato que será mergeado.
2. Classificação semântica declarada (MAJOR/MINOR/PATCH, `docs/VERSIONING.md`).
3. Mudança breaking acompanhada de guia em `docs/migrations/` (antes/depois,
   auditoria, rollback).
4. Mudança de segurança ou exposição com caso default-deny executável.
5. Entrada em `CHANGELOG.md` (seção `[Unreleased]`).
6. Licença do caminho conferida em `licenses/APPLICABILITY.md`; arquivo em
   caminho novo exige atualização do mapa.
7. Todos os commits com `Signed-off-by` (DCO).
8. Merge **somente por rebase** (histórico linear, `docs/REPOSITORY.md`).
9. Quando o PR aceita uma RFC: `review_reference` registrado conforme
   `RFC_PROCESS.md`.

## Regras de conteúdo

- **Identidade neutra.** Não use a sigla de marca do patrocinador fundador em
  maiúsculas fora dos documentos históricos isentos listados em
  `governance/release-policy.yaml` (`brand_exempt_paths`); o CI bloqueia. Use
  "PIBRAS" ou termos neutros.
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
licença do projeto, nos termos do DCO 1.1. A partir de 2026-12-01, commits
sem sign-off não são mergeados. O histórico anterior não é reescrito.

> Hoje o CI ainda não verifica o sign-off automaticamente. A checagem é feita
> manualmente pelo mantenedor (item 7 do checklist). O template de PR
> (`.github/PULL_REQUEST_TEMPLATE.md`) traz uma caixa de confirmação do
> sign-off, que é um lembrete e não uma verificação. Automatizar essa
> verificação é uma pendência registrada.

## Conduta

A participação neste projeto segue o [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)
(Contributor Covenant 2.1). As discussões em issues, PRs e RFCs são técnicas e
respeitosas. Crítica é dirigida a propostas, não a pessoas. Divergências
técnicas são resolvidas pelo processo de RFC e pelo quórum de
`RFC_PROCESS.md`.

## Revisão e responsabilidade (CODEOWNERS)

`.github/CODEOWNERS` indica quem é solicitado para revisão. Ele **não** é um
controle de aprovação enquanto a proteção de branch e a revisão obrigatória não
forem verificáveis no repositório (`docs/REPOSITORY.md`, "Protected main").
