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
