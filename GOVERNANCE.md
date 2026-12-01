# Governança do PIBRAS

O PIBRAS deve operar como padrão aberto, não como vocabulário fechado de uma
única empresa. Este documento define papéis, regras de decisão, conflito de
interesses e o estado atual da governança, inclusive suas limitações.

## Papéis

| Papel | Responsabilidade | Quem ocupa hoje |
|---|---|---|
| Patrocinadores iniciais | Financiam e fornecem casos reais de uso. Não têm poder de veto sobre o padrão. | Patrocinador fundador e IBVI (patrocinadora técnica) |
| Mantenedores | Revisam e aceitam RFCs, compatibilidade, schemas e releases. | [`MAINTAINERS.md`](MAINTAINERS.md) |
| Working Group | Discute mudanças de padrão, integração, LGPD e adoção. | Ainda não constituído |
| Implementadores | Validam o padrão em CRMs, portais, sites, APIs e ferramentas internas. | Abertos a qualquer interessado |

## Status atual (2026-12-01)

**Mantenedor único.** Hoje um único mantenedor ocupa todos os papéis
decisórios: mantenedor, aprovador de RFC, aprovador dos gates de release e
contato de segurança. As decisões seguem a
[regra interina de mantenedor único](RFC_PROCESS.md#regra-interina-mantenedor-único),
que tem cláusula obrigatória de transição antes da v1.0.0.

**Gates registrados** em `governance/release-policy.yaml` (fase atual
`legal_approved`):

| Gate | Data | Aprovador | Natureza da evidência |
|---|---|---|---|
| `identity` | 2026-07-10 | Mantenedor (Ronaldo) | Aprovação em sessão do mantenedor |
| `rfc` | 2026-08-21 | Mantenedor (Ronaldo) | PR #9 mergeado (`review_reference` imutável) |
| `legal` | 2026-08-23 | Mantenedor (Ronaldo) | Aprovação em sessão do mantenedor; hashes dos textos de licença em `licenses/PROVENANCE.json` |

A fase `legal_approved` registra que esses três gates foram aprovados pelo
mantenedor. Ela **não** atesta:

- **Parecer jurídico independente.** O gate `legal` foi uma decisão do
  mantenedor sobre a adoção das licenças. Nenhum parecer jurídico externo foi
  emitido nem está referenciado.
- **Revisão independente.** Autor, mantenedor e aprovador são a mesma pessoa
  em todos os gates.
- **Prontidão para v1.0.0.** Os pré-requisitos estão listados abaixo.

## Pré-requisitos para v1.0.0

Nenhuma tag `v1.0.0` pode ser criada antes de **todos** os itens abaixo:

1. **Dois ou mais mantenedores independentes** listados em `MAINTAINERS.md`,
   com o quórum de duas aprovações em vigor (ver
   [transição obrigatória](RFC_PROCESS.md#transição-obrigatória-dois-ou-mais-mantenedores-independentes)).
2. **Parecer jurídico externo e independente**, registrado com referência
   imutável em `governance/release-policy.yaml`, cobrindo:
   - a licença dual e o mapa de aplicabilidade (`licenses/APPLICABILITY.md`);
   - a política de contribuição (DCO) e a questão de patentes no texto
     normativo;
   - o bloqueio do crosswalk RESO (`mappings/reso-to-pibras.md`).
3. **Evidência de interoperabilidade externa**: pelo menos um implementador
   sem vínculo com os patrocinadores, como prevê PIBRAS-RFC-001 §Alternativas.
4. **Release assinado**, conforme a política de tags em `docs/REPOSITORY.md`.

## Regra institucional e identidade neutra

O vocabulário público vive sob identidade própria do padrão:

- organização GitHub `pibras` (`https://github.com/pibras/pibras.git`);
- host canônico `https://pibras.ibvi.ai`;
- `$id` dos schemas sob esse host.

Decisão registrada no gate `identity` de `governance/release-policy.yaml`
(2026-07-10).

**Transparência sobre a identidade.** O host canônico é um subdomínio de
`ibvi.ai`, domínio associado à IBVI, patrocinadora técnica inicial. Por isso a
neutralidade do PIBRAS hoje é **de processo** e **não de infraestrutura**. Ela
se apoia em:

- licença aberta;
- RFC público;
- organização GitHub dedicada;
- regra de conflito de interesses (abaixo).

Compromissos:

1. URIs e nomes normativos não embutem nome de produto ou de patrocinador. O
   checker `scripts/check_identity.py` bloqueia, em CI, a sigla de marca do
   patrocinador fundador fora dos documentos históricos isentos.
2. Mudar a identidade (organização, host ou `$id`) exige RFC, porque
   `schema/release-policy.schema.json` fixa esses valores.
3. Se o padrão migrar para uma entidade neutra ou domínio próprio, os `$id`
   atuais continuam resolvíveis por redirecionamento durante pelo menos uma
   versão MAJOR.

## Conflito de interesses

**Separação entre padrão aberto e produtos proprietários.** Produtos
comerciais de patrocinadores ou de terceiros ficam fora do padrão. Exemplos:
camadas de valuation e scoring como a "IBVI Intelligence" (§10.4 da v0.2),
nuvem gerenciada e conectores comerciais (§12.2). As regras são:

- conformidade com o PIBRAS **não pode** exigir nenhum produto proprietário;
- nenhum campo, enum ou regra normativa pode referenciar produto, marca ou
  valor proprietário. Extensões de fornecedor usam identificadores namespaced
  (`external_ids[]`) ou perfis de aplicação informativos;
- o padrão aberto não pode depender de produto pago para existir (§12.3 da
  v0.2).

**Declaração.** Toda RFC declara a afiliação do autor e se a mudança beneficia
produto de patrocinador (campo `Conflito de interesses declarado` do
template). Mantenedores declaram suas afiliações em `MAINTAINERS.md`.

**Efeitos da declaração:**

| Situação | Regra |
|---|---|
| Regra interina (mantenedor único) e RFC com conflito declarado | Janela pública mínima de 30 dias, com registro explícito do conflito nos metadados |
| Dois ou mais mantenedores e RFC com conflito declarado | O mantenedor conflitado não pode ser o único aprovador; é exigida a aprovação de um mantenedor sem vínculo com o patrocinador beneficiado |
| Patrocinadores | Não têm veto. Participam como implementadores e autores de RFC sob as mesmas regras |

## Critérios para aceitar mudança

Uma mudança no padrão precisa:

- declarar problema e motivação;
- listar o impacto em compatibilidade;
- atualizar docs, schemas, tipos, DDL e exemplos quando aplicável;
- incluir ou atualizar golden tests;
- informar o impacto em LGPD e segurança;
- documentar a migração (`docs/migrations/`);
- seguir [`RFC_PROCESS.md`](RFC_PROCESS.md) quando alterar contrato.

## Licenças

Adotadas em 2026-08-23 (gate `legal`):

- **Apache-2.0** para código, schemas, SDKs, validadores e demais artefatos
  técnicos (`LICENSE-CODE`);
- **CC BY 4.0** para documentação e texto da especificação (`LICENSE-DOCS`).

O aviso raiz e o licenciante estão em [`LICENSE`](LICENSE). O mapa por caminho
está em [`licenses/APPLICABILITY.md`](licenses/APPLICABILITY.md), e a
proveniência dos textos em `licenses/PROVENANCE.json`.

**Contribuições** entram sob as mesmas licenças (inbound = outbound), com
certificação de origem por DCO 1.1 (`Signed-off-by`). Ver
[`CONTRIBUTING.md`](CONTRIBUTING.md).

**Patentes.** A Apache-2.0 (§3) concede licença de patente sobre
contribuições de código. A CC BY 4.0 não concede direitos de patente. Ainda não
há política de patentes para o texto normativo, e esse é um item obrigatório
do parecer jurídico externo antes da v1.0.0.

## Documentos comunitários

| Documento | Conteúdo |
|---|---|
| [`MAINTAINERS.md`](MAINTAINERS.md) | Mantenedores, afiliações, papéis e como se tornar mantenedor |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Fluxo de contribuição, verificação canônica e DCO |
| [`SECURITY.md`](SECURITY.md) | Política de reporte de vulnerabilidades |
| [`CHANGELOG.md`](CHANGELOG.md) | Histórico de versões e release notes |
| [`RFC_PROCESS.md`](RFC_PROCESS.md) | Processo de RFC, quórum e critérios de aceitação |
