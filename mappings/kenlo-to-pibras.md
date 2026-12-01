# Kenlo -> PIBRAS

Crosswalk **informativo** (não normativo) do conector de referência
`src/ingestion/mappers/kenlo-mapper.ts` (`KenloMapper.map`). Ele descreve o que o
código faz hoje, incluindo lacunas, para que um adotante saiba o que esperar ao
importar dados exportados da Kenlo.

## Escopo e fonte

| Item | Valor |
|---|---|
| Status | Informativo; sem efeito normativo |
| Origem | Payload JSON no formato `KenloRawPayload` (webhook/API) |
| Destino | `Unit`, `Property`, `MediaAsset[]` + recibo bruto (`RawReceiver`) |
| `source_system` | `kenlo` -> `trust_tier` **4** (`external_primary`) |
| Estado inicial | `audit.record_state = "draft"`, `version = 1`, `created_by = "kenlo_connector"` |
| Verificado em | 2026-12-01, contra o commit `b253ca4` (Onda 2), **lendo** `kenlo-mapper.ts`, `generic-csv-mapper.ts` e os testes `E4-06`, `E4-07`, `E4-21`, `R4-04` e `R4-09` de `tests/types/runtime-hardening.test.ts`, e o diff dos mapeadores entre `5ca1228` e `b253ca4`. A versão anterior deste texto descrevia o commit `5ca1228`. Os exemplos numéricos da seção de lacunas não foram reexecutados nesta revisão |
| Licença deste texto | CC BY 4.0 (`licenses/APPLICABILITY.md`) |

> **Nomes de campo de origem.** Os nomes abaixo (`codigo`, `precoVenda`,
> `endereco.logradouro`…) são os que o mapper de referência aceita. Eles **não
> foram conferidos** contra documentação oficial da Kenlo neste repositório.
> Confirme o formato real da sua exportação antes de depender deste mapeamento.

## Identificação e proveniência

| Origem | Destino PIBRAS | Transformação / observação |
|---|---|---|
| `codigo` | `Property.code` | `String(codigo).trim()`; ausente -> `null`. |
| `codigo` | `Property.external_ids[]` | `{ namespace: "kenlo", key: "codigo", value }`; vazio se não houver código. |
| `codigo` | `Provenance.source_record_id` | Mesmo valor. |
| payload inteiro | `Provenance.raw_payload_ref` | `ingestion://<uuid>/<sha256>`; digest estável com chaves ordenadas em qualquer profundidade. |
| opção `batch_id` | `Provenance.sync_batch_id` | Repassado sem validação. |
| — | `Unit.id`, `Property.id`, `MediaAsset.id` | Por padrão, UUID gerado a cada chamada (re-importar gera novos IDs; a deduplicação ocorre pela `dedupe_key`). Com a opção `deterministic_ids: true`, os IDs e o ID de ingestão derivam de (fonte, código, digest), e um replay do mesmo payload gera os mesmos IDs (teste `R4-09`). |

## Classificação comercial

Os três vocabulários vêm de `classifyPropertyType`, `classifyTransactionType` e
`classifyPropertyStatus` (`src/ingestion/mappers/generic-csv-mapper.ts`),
compartilhados com os mappers CSV e ZAP. A comparação é feita **após
normalização** (sem acento, minúsculas), por frase inteira.

| Origem | Destino PIBRAS | Regra |
|---|---|---|
| `tipo` | `Unit.property_type` | Sinônimos por tipo, com e sem acento: `cobertura`/`penthouse`; `casa em condominio`, `casa de condominio` e variantes -> `house_condo`; `casa`/`sobrado` -> `house`; `flat`; `studio`/`kitnet` -> `studio`; `loft`; `terreno`/`lote` -> `land`; `fazenda`/`sitio`/`chacara` -> `farm`; `galpao`/`deposito` -> `warehouse`; `hotel`/`pousada` -> `hotel`; `predio comercial` -> `commercial_building`; `predio`/`edificio` -> `whole_building`; `sala`/`conjunto`/`loja`/`escritorio` -> `commercial_room`; `apartamento`/`duplex` -> `apartment`. **Ausente ou desconhecido -> `other`**, com o aviso `property_type_unrecognized`. |
| `finalidade` | `Property.transaction_type` | `temporada` -> `season_rent`; venda **e** locação -> `sale_rent`; locação/aluguel/`rent` -> `rent`; venda -> `sale`. Ausente ou desconhecido -> `sale`, **sem** aviso. |
| `status` | `Property.property_status` | `inativo`/`desativado`/`suspenso` -> `suspended`; `vendido` -> `sold`; `alugado`/`locado` -> `rented`; `reservado` -> `reserved`; `proposta`/`negociacao` -> `under_offer`; `rascunho` -> `draft`; `arquivado` -> `archived`; `ativo`/`disponivel` -> `available`. Ausente -> `available`. Presente e desconhecido -> `draft`, com o aviso `status_unrecognized`. |
| `status` | `Property.published` | `true` somente se o status foi **informado e reconhecido** como `available`. Status ausente ou desconhecido não publica. |
| — | `Property.availability` | Sempre `"available"` (lacuna K3). |
| `exclusivo` | `Property.exclusive` | `true` somente quando `exclusivo === true`; `exclusivity_until = null`. |
| `titulo` | `Property.headline` | Ausente -> `"<tipo ou Imóvel> em <bairro, cidade ou 'local não informado'>"`. |
| `descricao` | `Property.summary` | Ausente -> `null`. |

## Valores monetários (`Money`, centavos, BRL)

| Origem | Destino PIBRAS | Transformação |
|---|---|---|
| `precoVenda` | `Property.asking_price` | `parseBRLToCentavos`: número -> `round(v*100)`; texto com vírgula decimal (`"R$ 4.250.000,00"`) -> `425000000`. Valor **zero** não vira preço: o campo fica ausente com o aviso `asking_price_zero` (valor não interpretável -> `asking_price_unparseable`; teste `R4-04`). |
| `precoLocacao` | `Property.rent_price` | Idem, com os avisos `rent_price_zero` e `rent_price_unparseable`. |
| `valorCondominio` | `Unit.condo_fee` | Idem. |
| `valorIptu` | `Unit.iptu_annual` | Idem; **assume valor anual** (não há conversão de mensal). |
| — | `Property.min_accepted_price` | Não mapeado (permanece ausente). |

A moeda é sempre `BRL`.

## Unidade física e endereço

| Origem | Destino PIBRAS | Transformação / observação |
|---|---|---|
| `areaUtil` / `areaTotal` / `areaTerreno` | `Unit.usable_area_m2` / `total_area_m2` / `lot_area_m2` | `parseAreaM2`: aceita `"740 m²"`, `"1.150,00"`, número. |
| `quartos` / `suites` / `banheiros` / `vagas` | `Unit.bedrooms` / `suites` / `bathrooms` / `parking_spaces` | `parseInteger` (remove não dígitos). |
| `unidade` / `andar` / `torre` | `Unit.unit_number` / `floor` / `tower` | Texto / inteiro / texto. |
| `matricula` | `Unit.matricula` | Dado sensível: nunca entra em `property_public`. |
| `caracteristicas[]` | `Unit.features[]` | Cópia direta. |
| `endereco.logradouro` / `numero` / `complemento` | `Address.street` / `number` / `complement` | Número convertido para texto. |
| `endereco.bairro` | `Address.neighborhood_raw` | `neighborhood_id = null` (resolução geográfica fica para etapa posterior). |
| `endereco.cidade` | `Address.city` | Texto; **ausente -> `null`** (sem default). |
| `endereco.estado` / `endereco.uf` | `Address.state` | `normalizeUF`: tabela fechada de UFs, aceita a sigla ou o nome por extenso (`"Rio de Janeiro"` -> `RJ`). **Ausente -> `null`**; valor presente e não reconhecido -> `null` com o aviso `state_unrecognized`. Nunca trunca nem inventa UF. |
| `endereco.cep` | `Address.postal_code` | Somente dígitos. |
| `endereco.latitude` / `longitude` | `Address.latitude` / `longitude` | `Number(...)`; inválido ou `0` -> `null`. |
| — | `Address.country`, `Address.formatted` | `"BR"`; texto composto para exibição interna. |
| endereço + `torre`/`andar`/`unidade`/`matricula` | `Unit.dedupe_key`, `normalized_address_key`, `area_signature` | Chaves determinísticas de `src/dedupe/normalizer.ts`; `dedupe_review_state = "unreviewed"`. |
| — | `Unit.building_id`, `Property.building_id` | `null` (o conector não cria `Building`). |

## Mídia

| Origem | Destino PIBRAS | Transformação |
|---|---|---|
| `fotos[].url` | `MediaAsset.url` | Somente URLs `http(s)` válidas (`javascript:` e similares são descartadas); `media_type = "photo"`, `scope = "property"`. |
| `fotos[].principal` / posição | `media_role`, `is_cover` | **Uma única capa**: a primeira foto com `principal: true`; sem nenhuma, a primeira foto. Demais `gallery`. |
| `fotos[].ordem` / `descricao` | `order_index` / `caption` | `ordem` inteira segura; ausente -> posição no array. |
| — | `media_rights` | **Não atribuído** (indefinido): o feed não comprova a licença das imagens. |
| — | `visibility` | `"public"` (sem avaliação de política no conector). |

## Lacunas restantes

Estas são as lacunas que **continuam verdadeiras** em `b253ca4` (conferidas
lendo o código; K3 e K8 seguem como estavam, e a Onda 2 não tocou o tratamento
de campos extras de K9):

| # | Lacuna | Exemplo | Mitigação recomendada |
|---|---|---|---|
| K3 | `availability` não acompanha o status. | `status: "Vendido"` -> `property_status: "sold"`, `availability: "available"`. | Derivar `availability` na revisão. |
| K8 | `tenant_id` é aceito na opção de `KenloMapper.map`, mas nunca é lido. | — | Atribuir tenant na persistência. |
| K9 | Campos extras do payload não são mapeados. | qualquer chave fora de `KenloRawPayload` | Ficam preservados apenas no recibo bruto (`raw_payload_ref`). |

## Lacunas corrigidas (registro)

Estas lacunas constavam na versão deste texto para `5411f62` e foram
corrigidas na remediação M1-M6 (`5ca1228`). Cada correção tem teste em
`tests/types/runtime-hardening.test.ts`.

| # | Lacuna anterior | Comportamento atual | Teste |
|---|---|---|---|
| K1 | Tipos acentuados não casavam. | `Casa em Condomínio` -> `house_condo`; `Sítio`, `Chácara` -> `farm`; `Galpão` -> `warehouse`; `Prédio` -> `whole_building`. Tipo desconhecido (`Iate`) -> `other`, não `apartment`. | `E4-06` |
| K2 | Temporada só era reconhecida isolada. | `Aluguel por temporada` -> `season_rent`; `Venda/Locação` -> `sale_rent`. | `E4-06` |
| K4 | Estado por extenso era truncado (`"SÃ"`). | Tabela fechada de UFs: `São Paulo` -> `SP`, `Rio de Janeiro` -> `RJ`; `XX` -> `null` com aviso. | `E4-07` |
| K5 | Cidade e UF ausentes recebiam `"São Paulo"`/`"SP"`. | Ausentes -> `null`. | `E4-07` |
| K6 | Preço pt-BR sem centavos era lido como decimal (`425` centavos). | `parseBRLToCentavos` trata o ponto como separador de milhar: `R$ 1.500.000` -> `150000000` centavos (caso do teste). Valores ambíguos (`1500.000`), negativos ou que estouram o inteiro seguro devolvem `undefined`, nunca `NaN`. | `E4-03` |
| K7 | Duas capas possíveis. | Exatamente uma capa; `media_rights` não é mais atribuído. | `E4-21` |

Os registros entram como `draft`, com `trust_tier` 4. Pelo princípio de
survivorship do padrão, fonte menos confiável não sobrescreve dado mais
confiável sem revisão (a implementação de referência é parcial; ver a
[matriz](../docs/profiles/high-end-brokerage-implementation-matrix.md)). Como
`property_public` só expõe registros `active` com `Listing` público, as lacunas
acima afetam sobretudo a **qualidade** do dado. A exposição continua dependendo
da revisão e da `ExposurePolicy`. Note que `MediaAsset.visibility` nasce
`public` e precisa ser governada antes de qualquer publicação.

## Como reproduzir

```bash
npm run cli -- import-kenlo caminho/para/exportacao-kenlo.json
```

O comando aceita um objeto ou um array de objetos `KenloRawPayload` e imprime
o resultado mapeado em JSON.
