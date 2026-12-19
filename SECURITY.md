# Política de segurança

## Versões suportadas

| Versão | Suporte de segurança |
|---|---|
| v0.2 (vigente) | Sim |
| v0.1.0 (baseline histórica) | Não. Migre seguindo `docs/migrations/v0.1.0-to-v0.2.md` |

O projeto está abaixo da `1.0.0`, então correções podem exigir mudança de
contrato, tratada como RFC urgente (`RFC_PROCESS.md`, §Critérios de
aceitação).

## Escopo

**No escopo:**

- falhas normativas que levem à exposição indevida de dados. Exemplos:
  `property_public` ou o avaliador de `ExposurePolicy` deixando passar
  matrícula, PII, preço sob `on_request`, coordenadas exatas ou um imóvel sem
  listing público, e default-deny contornável;
- desvio entre contratos (JSON Schema, Zod, DDL, OpenAPI) que permita a um
  payload malicioso passar pela validação;
- vulnerabilidades na implementação de referência (`src/`), nos validadores
  (`scripts/`) e no pipeline de CI (`.github/`), inclusive cadeia de
  suprimentos (dependências, actions fixadas por SHA);
- segredos ou dados pessoais reais em arquivos rastreados.

**Fora do escopo:** implantações de terceiros que adotam o PIBRAS (reporte ao
operador) e produtos proprietários de patrocinadores (reporte ao fornecedor).

## Como reportar

**Não abra issue pública para vulnerabilidades.**

1. Use o reporte privado de vulnerabilidades do GitHub em
   `https://github.com/pibras/pibras/security/advisories/new`
   (aba *Security* → *Report a vulnerability*).
2. Se esse recurso estiver indisponível, abra uma issue pública **sem
   detalhes técnicos**, com o título "Pedido de canal privado de segurança". O
   mantenedor responde com um canal privado.

### Contato alternativo

O reporte privado do GitHub depende de um recurso da plataforma e de um único
mantenedor. Para que um relato não fique sem destino se o recurso estiver
desligado ou a conta do mantenedor estiver indisponível:

1. **Processo documentado.** O pedido de canal privado do item 2 é o canal
   alternativo oficial. Ele não exige que o relato técnico seja público, e a
   issue só precisa conter o título e uma forma de resposta (por exemplo, "responda
   pelo comentário da issue"). O mantenedor combina o canal privado a partir
   dela.
2. **Contato direto.** O mantenedor listado em [`MAINTAINERS.md`](MAINTAINERS.md)
   também é contato de segurança. Quando o handle público do mantenedor for
   registrado ali, ele pode ser contatado por mensagem direta na plataforma
   **apenas para pedir o canal privado**, nunca para enviar o relato técnico por
   um meio sem criptografia que o reporte não controle.
3. **Endereço de e-mail dedicado.** Ainda **não existe** um endereço de e-mail
   de segurança verificado para este projeto, e nenhum será divulgado antes de
   estar provisionado e testado. Quando existir, ele será acrescentado aqui e
   em `MAINTAINERS.md`, por PR. Não envie relatos para endereços que não
   estejam listados neste arquivo.

**Limitação conhecida.** Com um único mantenedor, não há pessoa de reserva para
receber um relato sobre o próprio mantenedor, nem para cobrir ausências longas.
Os prazos de referência abaixo valem sobre essa limitação, e a transição para
dois ou mais mantenedores independentes antes da v1.0.0 (`MAINTAINERS.md`) deve
incluir um canal de segurança com mais de uma pessoa.

Inclua no reporte:

- versão ou commit afetado;
- componente;
- passos de reprodução;
- impacto esperado;
- sugestão de correção, se houver.

**Nunca inclua dados pessoais reais.** Reproduza com dados sintéticos. Se a
vulnerabilidade envolver exposição real de dados pessoais em alguma
implantação, informe isso sem anexar os dados.

## Prazos de referência

O projeto tem hoje um único mantenedor (`MAINTAINERS.md`), então os prazos
abaixo são metas de melhor esforço, não SLA:

| Etapa | Meta |
|---|---|
| Confirmação de recebimento | 5 dias úteis |
| Triagem e classificação | 10 dias úteis |
| Divulgação coordenada | até 90 dias após o reporte, ou antes se houver correção publicada |

## Divulgação e crédito

A correção é publicada com um GitHub Security Advisory e uma entrada em
`CHANGELOG.md`. Quem reportou recebe crédito, salvo se pedir anonimato.
Correções que alteram contrato passam por RFC urgente e são ratificadas em
revisão pública em até 30 dias após a divulgação.
