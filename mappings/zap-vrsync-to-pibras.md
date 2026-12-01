# ZAP / VivaReal (XML) -> PIBRAS

Crosswalk **informativo** (não normativo) do conector de referência
`src/ingestion/mappers/zap-xml-mapper.ts` (`ZapXMLMapper`). Ele cobre a
**ingestão** de feeds XML de portais. A geração de feed de saída
(`src/distribution/portal-xml-generator.ts`) é outro fluxo e está documentada em
[`portal-feed-notes.md`](portal-feed-notes.md).

## Escopo e fonte

| Item | Valor |
|---|---|
| Status | Informativo; sem efeito normativo |
| Dialetos aceitos | (a) carga legada `<Carga><Imoveis><Imovel>` com tags em português; (b) VRSync `<Listing>` com tags em inglês (**cobertura parcial**, ver lacunas) |
| Destino | `Unit`, `Property`, `MediaAsset[]` + recibo bruto (`RawReceiver`) |
| `source_system` | `zap_vivareal` (default), `olx` ou `xml_generic` -> `trust_tier` **5** (`xml_feed`) |
| Estado inicial | `audit.record_state = "draft"`, `version = 1`, `created_by = "zap_xml_connector"` |
| Verificado em | 2026-12-01, executando o mapper sobre o commit base `5411f62` |
| Licença deste texto | CC BY 4.0 (`licenses/APPLICABILITY.md`) |

> **Fonte dos nomes de tag.** As tags do dialeto (a) são as exercitadas pelos
> testes do repositório (`tests/types/ingestion-phase-b.test.ts`). As tags
> VRSync citadas nas lacunas (`RentalPrice`, `StreetNumber`, `State
> abbreviation`…) vêm do conhecimento público do formato e **não foram
> conferidas** contra a especificação oficial neste repositório. Confirme o
> layout do seu feed antes de depender deste mapeamento.

## Segmentação do feed

`ZapXMLMapper.splitXmlItems` extrai blocos `<Listing>`. Se não houver nenhum,
tenta `<Imovel>` e depois `<Property>`. A extração usa expressões regulares,
não um parser XML: CDATA, entidades e namespaces não são interpretados.

## Campos (primeira tag encontrada vence, na ordem listada)

| Destino PIBRAS | Tags lidas (ordem de precedência) | Transformação / observação |
|---|---|---|
| `Property.code`, `Provenance.source_record_id` | `ExternalId`, `CodigoImovel`, `ListingID`, `Code` | Texto. |
| `Property.external_ids[]` | idem | `{ namespace: <source_system>, key: "code", value }`. |
| `Unit.property_type` | `TipoImovel`, `PropertyType`, `Tipo` | Substring: `cobertura`->`penthouse`; `casa`->`house`; `terreno`->`land`; `comercial`/`sala`->`commercial_room`; demais -> `apartment`. |
| `Property.transaction_type` | `TransactionType`, `Finalidade`, `TipoNegocio` | `loca`/`aluguel` -> `rent`; demais -> `sale`. |
| `Property.headline` | `Title`, `Titulo` | Ausente -> `"Imóvel em <bairro ou cidade>"`. |
| `Property.summary` | `Description`, `Descricao` | Ausente -> `null`. |
| `Property.asking_price` | `PrecoVenda`, `ValorVenda`, `Price`, `ListPrice` | `parseBRLToCentavos` -> `Money` BRL em centavos. |
| `Property.rent_price` | `PrecoLocacao`, `ValorLocacao`, `RentPrice` | Idem. |
| `Unit.condo_fee` | `ValorCondominio`, `CondoFee`, `TaxaCondominio` | Idem. |
| `Unit.iptu_annual` | `ValorIPTU`, `IPTU`, `PropertyTax` | Idem; assume valor anual. |
| `Unit.usable_area_m2` | `AreaUtil`, `AreaPrivativa`, `LivingArea` | `parseAreaM2`. |
| `Unit.total_area_m2` | `AreaTotal`, `TotalArea` | `parseAreaM2`. |
| `Unit.bedrooms` | `QtdDormitorios`, `Bedrooms`, `Quartos` | `parseInteger`. |
| `Unit.suites` / `bathrooms` | `QtdSuites`, `Suites` / `QtdBanheiros`, `Bathrooms` | `parseInteger`. |
| `Unit.parking_spaces` | `QtdVagas`, `Garage`, `Vagas` | `parseInteger`. |
| `Address.street` | `Logradouro`, `Street`, `Endereco` | `<Endereco>` só é usado como texto se não houver `<Logradouro>`. |
| `Address.number` | `Numero`, `Number` | Número **do logradouro**; não é usado como número da unidade. |
| `Address.complement` | `Complemento`, `Complement` | Texto. |
| `Unit.unit_number` | derivado de `Complemento` | `extractUnitNumber`: `Apto 71`->`71`, `Cj 402`->`402`, `Casa 3`->`3`; sem padrão reconhecível -> `null`. |
| `Address.neighborhood_raw` | `Bairro`, `Neighborhood` | `neighborhood_id = null`. |
| `Address.city` | `Cidade`, `City` | **Ausente -> `"São Paulo"`**. |
| `Address.state` | `Estado`, `State` | `toUpperCase().slice(0, 2)`; **ausente -> `"SP"`**. |
| `Address.postal_code` | `CEP`, `PostalCode` | Somente dígitos. |
| `Address.latitude` / `longitude` | `Latitude` / `Longitude` | `Number(...)`; inválido -> `null`. |
| `Unit.features[]` | `<Item>` dentro de `Caracteristicas` ou `Features` | Texto de cada `<Item>`. |
| `MediaAsset[]` | toda URL `http(s)://` dentro de `Fotos`, senão de `Media`, senão do item inteiro | `media_type = "photo"`; 1ª URL = `cover`; `media_rights = "licensed"`; `visibility = "public"`. |

### Defaults fixos

| Campo PIBRAS | Valor atribuído |
|---|---|
| `Property.property_status` / `availability` | `"available"` / `"available"` |
| `Property.published` | `true` |
| `Property.exclusive` / `exclusivity_until` | `false` / `null` |
| `Unit.matricula`, `tower`, `floor`, `lot_area_m2`, `building_id` | `null` |
| `Property.owners`, `brokers` | `[]` |
| `Unit.dedupe_key` | Calculada com endereço normalizado + `unit_number` derivado do complemento. |

## Lacunas conhecidas (verificadas executando o mapper)

| # | Lacuna | Exemplo observado | Mitigação recomendada |
|---|---|---|---|
| Z1 | `<UF>` não é lido; o estado cai no default. | `<UF>RJ</UF>` -> `state: "SP"`. | Enviar `<Estado>`/`<State>` ou revisar UF na importação. |
| Z2 | Estado por extenso é truncado. | VRSync `<State abbreviation="SP">São Paulo</State>` -> `"SÃ"` (o atributo é ignorado). | Pré-processar o feed ou revisar. |
| Z3 | Finalidade em inglês e mista não são reconhecidas. | `For Rent` -> `sale`; não há `sale_rent` nem `season_rent`. | Normalizar a finalidade antes do mapper. |
| Z4 | Tags VRSync de preço, taxa e área não são lidas. | `RentalPrice`, `PropertyAdministrationFee`, `YearlyTax`, `LotArea` -> ausentes/`null`. | Renomear tags no pré-processamento ou estender o mapper (RFC/PR). |
| Z5 | Endereço VRSync não é lido. | `<Address>`/`<StreetNumber>` -> `street`/`number` `null`. | Idem. |
| Z6 | Características VRSync não são lidas. | `<Features><Feature>…` -> `features: []` (o mapper procura `<Item>`). | Idem. |
| Z7 | Qualquer URL vira foto. | `<Item medium="video">…mp4</Item>` -> `media_type: "photo"`. | Filtrar mídia por tipo antes da importação. |
| Z8 | Tipos limitados. | `Residential / Home` -> `apartment`; não há `house_condo`, `studio`, `farm`, etc. | Revisão de `property_type`. |
| Z9 | Status e publicação não vêm do feed. | todo item -> `available` + `published: true`. | Ajustar na revisão; `record_state` permanece `draft`. |
| Z10 | Preço pt-BR sem centavos é lido como decimal. | `"R$ 4.250.000"` -> `425` centavos. | Feeds com número puro (`4250000`) não são afetados. |
| Z11 | Extração por regex. | CDATA/entidades XML não decodificados. | Usar feed sem CDATA ou parser XML em pré-processamento. |

Os registros entram como `draft` com `trust_tier` 5. Pelo princípio de
survivorship do padrão, feed de portal não sobrescreve dado mais confiável sem
revisão, e `property_public` exige registro `active` com `Listing` público. Mesmo
assim, `published: true` e `MediaAsset.visibility = "public"` são defaults do
conector e **não** autorização: a exposição depende da revisão e da
`ExposurePolicy`.

## Como reproduzir

```bash
npm run cli -- import-xml caminho/para/feed.xml
```

O comando usa `source_system = "zap_vivareal"`. Para `olx` ou `xml_generic`,
chame `ZapXMLMapper.mapXmlItem(item, { source_system })` diretamente.
