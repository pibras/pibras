<!--
Obrigado pela contribuição. Leia CONTRIBUTING.md antes de abrir o PR.
Vulnerabilidades NUNCA vão em PR ou issue pública: use SECURITY.md.
Use apenas dados sintéticos. Nada de CPF/CNPJ, telefone, e-mail, endereço ou
matrícula reais, nem segredos.
-->

## Resumo

<!-- O que muda e por quê, em poucas linhas. Cite a issue ou a RFC, se houver. -->

## Tipo de mudança

<!-- Marque um. Ver "Tipos de contribuição" em CONTRIBUTING.md. -->

- [ ] Correção editorial, link ou exemplo, sem mudança de contrato (PATCH)
- [ ] Novo fixture de conformidade para regra já normativa
- [ ] Mudança de contrato (entidade, campo, enum, segurança, LGPD, compatibilidade, feed ou versionamento), **com RFC** (`RFC_PROCESS.md`)
- [ ] Implementação de referência, scripts ou CI, sem mudança de contrato
- [ ] Governança ou documentação comunitária

Classificação semântica (`docs/VERSIONING.md`): `MAJOR` / `MINOR` / `PATCH`

## Checklist de CONTRIBUTING.md

### Verificação (todos os passos de `.github/workflows/ci.yml`)

- [ ] Rodei a "Verificação canônica" de `CONTRIBUTING.md` e todos os passos passaram nesta revisão
- [ ] `uv run pytest`, `npm run typecheck` e `npm run test:types` passam
- [ ] `npm run build`, `npm pack --dry-run --json` e `npm run smoke:adoption` passam (superfície publicada em `dist/`)
- [ ] Em um PostgreSQL 16 limpo, `db/schema.sql`, `tests/postgres/property_public.sql` e `tests/postgres/governance.sql` aplicam sem erro (`psql -v ON_ERROR_STOP=1 -f ...`)
- [ ] `uv run scripts/check_identity.py` passa **depois** de adicionar os arquivos novos ao índice (`git add`)

### Conteúdo

- [ ] Entrada em `CHANGELOG.md`, seção `[Unreleased]`
- [ ] Mudança breaking acompanhada de guia em `docs/migrations/` (antes/depois, auditoria, rollback)
- [ ] Mudança de segurança ou exposição com caso default-deny executável
- [ ] Arquivo em caminho novo: `licenses/APPLICABILITY.md` atualizado (nenhum arquivo cai na regra 16, a catch-all)
- [ ] Não mudei o wire format (status HTTP, formato do corpo JSON, cabeçalhos, mensagens que clientes interpretam) sem coordenação e anúncio prévios
- [ ] Sem dados reais, sem segredos e sem a sigla de marca do patrocinador fundador em maiúsculas fora dos documentos históricos isentos

### RFC (quando aplicável)

- [ ] Este PR aceita uma RFC e o `review_reference` está registrado conforme `RFC_PROCESS.md`
- [ ] A janela pública mínima de 14 dias foi respeitada

## Licença e DCO

- [ ] Concordo que minha contribuição é licenciada sob a licença do caminho que ela modifica (Apache-2.0 para código e artefatos técnicos, CC BY 4.0 para documentação), conforme `licenses/APPLICABILITY.md`
- [ ] **Todos os commits têm `Signed-off-by`** ([DCO 1.1](https://developercertificate.org/); use `git commit -s`). Esta caixa é um lembrete: o CI ainda não verifica o sign-off, e o mantenedor confere manualmente

## Como testar

<!-- Comandos e resultado esperado. Para mudança de banco, informe a versão do PostgreSQL. -->

## Notas para quem revisa

<!-- Riscos, decisões em aberto, partes que merecem atenção. -->
