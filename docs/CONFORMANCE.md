# Conformidade PIBRAS v0.2

Este documento define **o que significa estar em conformidade** com o padrão PIBRAS v0.2 e **como qualquer implementador, em qualquer linguagem**, comprova isso. Ele é independente de linguagem: o corpus é JSON/XML e o critério é o resultado esperado de cada caso, não o runner que o executa.

Fontes de autoridade, em ordem de precedência: `docs/PIBRAS-STANDARD-v0.2.md` (norma) → `schema/mbras.schema.json` (contrato de dados) → `tests/golden/` (corpus) → este documento (guia de execução). Em conflito, vale a ordem acima; relate o conflito como defeito.

As palavras **DEVE**, **NÃO DEVE** e **PODE** têm o sentido de RFC 2119.

## 1. Níveis de conformidade

Os níveis são cumulativos: o Nível 2 exige o Nível 1, e o Nível 3 exige o Nível 2. Uma implementação declara o maior nível em que passa **todos** os casos aplicáveis.

| Nível | Nome | Escopo | Casos do corpus (`applies_to`) |
|---|---|---|---|
| 1 | Contrato de dados | Aceitar e rejeitar documentos conforme o JSON Schema | `schema`, `types`, `docs` |
| 2 | Privacidade e projeção pública | `ExposurePolicy`, default-deny, projeção pública, feeds e exportações sem vazamento | `policy`, `listing`, `portal-feed`, `mappings`, `lgpd`, `privacy-operations` |
| 3 | Dedupe, survivorship e distribuição | Resolução de entidades, arbitragem de campos em conflito e trilha de compartilhamento | `dedupe`, `ingestion`, `import`, `db` |

### Nível 1 — Contrato de dados (JSON Schema)

- DEVE validar cada documento contra a definição indicada em `schema_ref` dentro de `schema/mbras.schema.json` (por exemplo `#/$defs/Property`).
- DEVE rejeitar propriedades desconhecidas onde o schema fecha o objeto (`additionalProperties: false`). Exemplo no corpus: `asking_price_brl` em `Property` é inválido.
- DEVE respeitar `format` (UUID, data-hora) e os intervalos numéricos do schema.
- NÃO DEVE aceitar documentos que o schema recusa, nem recusar documentos que o schema aceita.

### Nível 2 — Privacidade, `ExposurePolicy` e projeção pública

- DEVE avaliar `ExposurePolicy` com **default-deny** (seção 4.4).
- Entre os casos do nível, o corpus cobre a validade de `ExposurePolicy`, `Listing`, feeds e exportações; a avaliação de decisão em si é especificada na seção 4.4.
- DEVE produzir projeções públicas (`Listing`, feed de portal, exportação schema.org) que respeitem `price_display` e `address_display` (seções 4.2 e 4.3).
- DEVE rejeitar projeções que vazem preço, endereço ou campos restritos, ainda que o documento seja válido no Nível 1. O caso `listing-projection-leaks-masked-price` existe para isso: o schema aceita o `Listing`, mas a projeção com valor formatado é inválida.
- DEVE tratar condição desconhecida em uma regra como **falha fechada** (nega), nunca como "ignorar a condição".

### Nível 3 — Dedupe, survivorship e distribuição

- **Dedupe.** DEVE classificar o score de similaridade nas faixas normativas: `>= 0.95` → `auto_matched`; `>= 0.75` e `< 0.95` → `needs_review`; `< 0.75` → `confirmed_unique`. Um caso cuja `decision` contradiz a faixa do `score` é inválido.
- **Survivorship.** Uma fonte de confiança menor NÃO DEVE sobrescrever diretamente um campo de fonte mais confiável: a mudança vira `pending_review` com o motivo `lower_trust_source_requires_review`. Dados pessoais de proprietário NÃO DEVEM ser sobrescritos por fonte externa.
- **Distribuição.** Toda entrega a terceiro DEVE gerar um `SharingEvent` (seção 4.5).

## 2. Executar o corpus sem o runner Python

O runner de referência (`scripts/validate_conformance.py`) é **uma** implementação do protocolo abaixo, não parte do padrão. Qualquer linguagem com um validador de JSON Schema Draft 2020-12 e um parser de JSON/XML consegue executar o corpus.

### 2.1 Índice

`tests/golden/conformance-cases.json` é um array de casos. Campos de cada caso:

| Campo | Significado |
|---|---|
| `id` | Identificador estável do caso |
| `title` | Descrição legível |
| `version` | Versão do padrão a que o caso se refere |
| `fixture_path` | Caminho do arquivo do caso, relativo à raiz do repositório |
| `expected_result` | `"valid"` ou `"invalid"` |
| `expected_error` | Opcional. Trecho de mensagem esperado em casos inválidos; use-o como dica, não como igualdade exata |
| `applies_to` | Áreas cobertas; determina o nível (tabela da seção 1) |
| `validator` | Opcional. Presente quando o caso exige uma regra além do schema: `schema-org`, `survivorship`, `dedupe` ou `portal-feed` |

### 2.2 Algoritmo

Para cada caso do índice:

1. Leia o arquivo em `fixture_path` (JSON, ou XML quando `validator` é `portal-feed`).
2. **Sem `validator`**: o arquivo tem `schema_ref` e `payload`. Resolva `schema_ref` em `schema/mbras.schema.json` e valide `payload` contra essa definição. Ao compilar a sub-definição, mantenha o documento raiz como contexto de resolução, para que referências internas como `#/$defs/Money` continuem resolvendo.
3. **Com `validator`**: aplique a regra correspondente (seção 2.3) ao conteúdo do arquivo.
4. O resultado do caso é `valid` se não houver violação e `invalid` caso contrário.
5. O caso **passa** se o resultado coincide com `expected_result`. Um caso `invalid` que o implementador aceita é falha, tanto quanto um caso `valid` que ele rejeita.

A implementação é conforme ao nível N quando todos os casos aplicáveis ao nível N e aos anteriores passam. Não há aprovação parcial dentro de um nível.

### 2.3 Regras dos validadores

| `validator` | Entrada | Regra mínima |
|---|---|---|
| `dedupe` | JSON com `score`, `decision`, `thresholds` | `thresholds` DEVE ser `{auto_matched: 0.95, manual_review_min: 0.75}`; `decision` DEVE coincidir com a faixa do `score` |
| `survivorship` | JSON com `current_snapshot`, `proposed`, `trust_tier`, `expected_state` | Fonte de menor confiança não aplica direto; o estado esperado é `pending_review` com o motivo registrado |
| `portal-feed` | XML de feed | `Price` só pode aparecer com `PriceDisplay=visible`; com `AddressDisplay=hidden` nenhum elemento de endereço pode aparecer |
| `schema-org` | JSON com o registro e a projeção | A projeção só pode conter campos públicos; registros em `draft`, `off_market` ou `archived` NÃO DEVEM ser exportados |

Os detalhes completos (nomes exatos de campos e mensagens) estão em `docs/PIBRAS-STANDARD-v0.2.md` e nos arquivos de `tests/golden/`. Quando a regra aqui resumida e o arquivo do caso divergirem, o arquivo do caso e a norma prevalecem.

### 2.4 Esqueleto em pseudocódigo

```text
cases = json_load("tests/golden/conformance-cases.json")
schema = json_load("schema/mbras.schema.json")
failures = []
for case in cases:
    fixture = load(case.fixture_path)
    if case.validator is null:
        violations = validate(schema, ref = fixture.schema_ref, instance = fixture.payload)
    else:
        violations = run_validator(case.validator, fixture)
    actual = "valid" if violations is empty else "invalid"
    if actual != case.expected_result:
        failures.append(case.id)
exit(1 if failures else 0)
```

Esse esqueleto é implementável em Go, Java, Rust, Python, TypeScript ou C# com um validador de JSON Schema Draft 2020-12 e um parser de JSON e de XML. Nenhuma dependência do repositório é necessária além dos arquivos acima. Para filtrar por nível, selecione os casos por `applies_to` conforme a tabela da seção 1.

## 3. Execução com as ferramentas do repositório

Estes comandos são opcionais; servem de referência cruzada para quem usa o runner Python ou o pacote TypeScript.

```bash
uv run scripts/validate_conformance.py     # runner de referência (Python)
npm run test:types                         # testes do pacote TypeScript
npm run build && npm run smoke:adoption    # artefato compilado consumível em Node ESM
```

## 4. Regras normativas resumidas

### 4.1 `Money`

- Valor monetário é `{ "amount": <inteiro>, "currency": "<ISO 4217>" }`.
- `amount` é **inteiro em unidades menores (centavos)**: R$ 17.500.000,00 é `1750000000`. Nunca ponto flutuante, nunca string.
- `amount` DEVE ser `>= 0` e `<= 9007199254740991` (2^53 − 1), para não perder precisão em consumidores JSON/JavaScript.
- Campos escalares de preço com moeda embutida no nome (por exemplo `asking_price_brl`) NÃO existem no contrato e DEVEM ser rejeitados.

### 4.2 Hierarquia `Unit -> Property -> Listing`

- `Unit` é a âncora durável de identidade física (matrícula, endereço físico, edifício, andar, área, coordenadas). É nela que se faz a deduplicação.
- `Property` é o engajamento ou inventário comercial associado à unidade. Muda com o ciclo comercial.
- `Listing` é a vitrine por canal (`channel_id`, `locale`). Muda por canal e carrega `price_display` e `address_display`.
- Um `Listing` referencia sua `Property` por `property_id`. Nenhum dado do `Listing` altera a identidade física da `Unit`.

### 4.3 `address_display` e `price_display`

`price_display` ∈ {`visible`, `on_request`}:

| Valor | Efeito na projeção pública |
|---|---|
| `visible` | O preço (`Money`) PODE aparecer |
| `on_request` | Nenhum valor, formatado ou não, pode aparecer; qualquer dígito ou marca de moeda no campo de preço é vazamento |

`address_display` ∈ {`full`, `approximate`, `hidden`}:

| Valor | Efeito na projeção pública |
|---|---|
| `full` | Endereço completo e `building_name` PODEM aparecer |
| `approximate` | Apenas localização aproximada: bairro, cidade e UF, com coordenadas de no máximo 2 casas decimais. **`building_name` é omitido** (nulo). Rua e número NÃO aparecem |
| `hidden` | Nenhum dado geográfico aparece (nem endereço, nem coordenadas) |

Na projeção `property_public`, o preço é nulo quando `price_display != visible`, a geografia é nula quando `address_display = hidden` e `building_name` é nulo quando `address_display != full`.

### 4.4 Default-deny em `ExposurePolicy`

- Sem regra aplicável, vale `default_decision` da política; quando ausente ou inválida, a decisão é **negar**.
- Entre as regras aplicáveis, vence a de **maior `priority`**. Em empate de prioridade, a ordem de severidade é `deny` > `needs_approval` > `mask` > `allow`.
- Efeito inválido em uma regra é tratado como `deny`. Condição desconhecida resulta em negação (falha fechada).
- A decisão DEVE ser auditável: informe o efeito e o `reason_code` da regra aplicada.
- Em `confidential`, campos sensíveis como `owner.tax_id` e `address.number` não são liberados para leitura nem exportação sem regra explícita (veja `tests/golden/exposure-policy.default-deny.json`).

### 4.5 `SharingEvent`

- Toda entrega de dados a um destinatário externo registra um `SharingEvent`. Campos obrigatórios: `partner_relationship_id` (destinatário), `processing_purpose_id` (finalidade), `legal_basis_assessment_id` (base legal), `field_allowlist_id` e `field_allowlist_version`, `shared_fields` (não vazio), `record_count`, `payload_digest`, `status`, `correlation_id` e `occurred_at`.
- `status` ∈ {`authorized`, `delivered`, `failed`, `blocked`}. `failed` exige `failure_code`.
- `shared_fields` DEVE ser subconjunto da allowlist ativa e vigente referenciada; o par (`tenant_id`, `correlation_id`) é único.
- O registro permite responder, para um titular, a quais destinatários seus dados foram enviados (propagação de pedidos do titular, `DSARPropagation`).

## 5. Como declarar conformidade

Uma declaração de conformidade DEVE informar: versão do padrão (`0.2`), nível alcançado (1, 2 ou 3), commit ou tag do corpus usado, e a lista de casos não aplicáveis, se houver, com justificativa. Não declare nível sem executar o corpus completo daquele nível.
