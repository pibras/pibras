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
| Verificado em | 2026-12-01, executando o mapper sobre o commit base `5411f62` |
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
| — | `Unit.id`, `Property.id`, `MediaAsset.id` | UUID gerado a cada chamada (re-importar gera novos IDs; a deduplicação ocorre pela `dedupe_key`). |

## Classificação comercial

| Origem | Destino PIBRAS | Regra (substring, minúsculas) |
|---|---|---|
| `tipo` | `Unit.property_type` | `cobertura`->`penthouse`; `casa em condominio`/`casa de condominio`->`house_condo`; `casa`->`house`; `studio`; `loft`; `flat`; `terreno`/`lote`->`land`; `fazenda`/`sitio`/`chacara`->`farm`; `sala`/`conjunto`->`commercial_room`; `predio`/`edificio`->`whole_building`; `galpao`/`deposito`->`warehouse`; demais/ausente -> `apartment`. |
| `finalidade` | `Property.transaction_type` | `loca`+`venda`->`sale_rent`; `loca` ou `aluguel`->`rent`; `temporada`->`season_rent`; demais/ausente -> `sale`. |
| `status` | `Property.property_status` | `inativo`/`desativado`->`suspended`; `vendido`->`sold`; `alugado`/`locado`->`rented`; `reservado`->`reserved`; `proposta`->`under_offer`; `rascunho`->`draft`; demais/ausente -> `available`. |
| `status` | `Property.published` | `true` somente se o status mapeado for `available`. |
| — | `Property.availability` | Sempre `"available"`. |
| `exclusivo` | `Property.exclusive` | `Boolean(exclusivo)`; `exclusivity_until = null`. |
| `titulo` | `Property.headline` | Ausente -> `"<tipo ou Imóvel> em <bairro ou cidade>"`. |
| `descricao` | `Property.summary` | Ausente -> `null`. |

## Valores monetários (`Money`, centavos, BRL)

| Origem | Destino PIBRAS | Transformação |
|---|---|---|
| `precoVenda` | `Property.asking_price` | `parseBRLToCentavos`: número -> `round(v*100)`; texto com vírgula decimal (`"R$ 4.250.000,00"`) -> `425000000`. |
| `precoLocacao` | `Property.rent_price` | Idem. |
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
| `endereco.cidade` | `Address.city` | **Ausente -> `"São Paulo"`**. |
| `endereco.estado` | `Address.state` | `toUpperCase().slice(0, 2)`; **ausente -> `"SP"`**. |
| `endereco.cep` | `Address.postal_code` | Somente dígitos. |
| `endereco.latitude` / `longitude` | `Address.latitude` / `longitude` | `Number(...)`; inválido ou `0` -> `null`. |
| — | `Address.country`, `Address.formatted` | `"BR"`; texto composto para exibição interna. |
| endereço + `torre`/`andar`/`unidade`/`matricula` | `Unit.dedupe_key`, `normalized_address_key`, `area_signature` | Chaves determinísticas de `src/dedupe/normalizer.ts`; `dedupe_review_state = "unreviewed"`. |
| — | `Unit.building_id`, `Property.building_id` | `null` (o conector não cria `Building`). |

## Mídia

| Origem | Destino PIBRAS | Transformação |
|---|---|---|
| `fotos[].url` | `MediaAsset.url` | Somente URLs iniciadas por `http`; `media_type = "photo"`, `scope = "property"`. |
| `fotos[].principal` / posição | `media_role`, `is_cover` | `cover` se `principal` **ou** se for o primeiro item; demais `gallery`. |
| `fotos[].ordem` / `descricao` | `order_index` / `caption` | `ordem` ausente -> posição no array. |
| — | `media_rights`, `visibility` | `"licensed"`, `"public"` (sem avaliação de política no conector). |

## Lacunas conhecidas (verificadas executando o mapper)

| # | Lacuna | Exemplo observado | Mitigação recomendada |
|---|---|---|---|
| K1 | Tipos acentuados não casam (sem normalização Unicode). | `Casa em Condomínio`->`house`; `Sítio`, `Chácara`, `Galpão`, `Prédio`->`apartment`. | Normalizar acentos antes do mapper ou revisar `property_type` na fila `pending_change`. |
| K2 | Temporada só é reconhecida isolada. | `Locação por temporada`->`rent`; `Temporada`->`season_rent`. | Revisão manual de anúncios de temporada. |
| K3 | `availability` não acompanha o status. | `status: "Vendido"` -> `property_status: "sold"`, `availability: "available"`. | Derivar `availability` na revisão. |
| K4 | Estado por extenso é truncado. | `estado: "São Paulo"` -> `"SÃ"`. | Enviar UF com duas letras. |
| K5 | Cidade/UF ausentes recebem default silencioso. | sem `cidade`/`estado` -> `"São Paulo"`/`"SP"`. | Rejeitar ou revisar registros sem cidade/UF. |
| K6 | Preço pt-BR sem centavos é lido como decimal. | `"R$ 4.250.000"` -> `425` centavos (R$ 4,25). | Enviar número puro (`4250000`) ou com centavos (`"4.250.000,00"`). |
| K7 | Duas capas possíveis. | 1ª foto sem `principal` + outra com `principal: true` -> ambas `is_cover: true`. | Marcar `principal` sempre na primeira foto ou corrigir na revisão. |
| K8 | `tenant_id` aceito na opção, mas ignorado. | — | Atribuir tenant na persistência. |
| K9 | Campos extras do payload não são mapeados. | qualquer chave fora de `KenloRawPayload` | Ficam preservados apenas no recibo bruto (`raw_payload_ref`). |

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
