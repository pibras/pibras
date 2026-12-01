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
| Verificado em | 2026-12-01, contra o commit `b253ca4` (Onda 2), **lendo** `zap-xml-mapper.ts`, `generic-csv-mapper.ts` e os testes `E4-06`, `E4-07`, `E4-10`, `R4-04` e `R4-08` de `tests/types/runtime-hardening.test.ts`, e o diff dos mapeadores entre `5ca1228` e `b253ca4`. A versão anterior deste texto descrevia o commit `5ca1228`. Os exemplos numéricos da seção de lacunas não foram reexecutados nesta revisão |
| Licença deste texto | CC BY 4.0 (`licenses/APPLICABILITY.md`) |

> **Fonte dos nomes de tag.** As tags do dialeto (a) são as exercitadas pelos
> testes do repositório (`tests/types/ingestion-phase-b.test.ts`). As tags
> VRSync (`RentalPrice`, `StreetNumber`, `State abbreviation`…) vêm do
> conhecimento público do formato e **não foram conferidas** contra a
> especificação oficial neste repositório. Confirme o layout do seu feed antes
> de depender deste mapeamento.

## Segmentação e leitura do feed

`ZapXMLMapper.splitXmlItems` extrai blocos `<Listing>`. Se não houver nenhum,
tenta `<Imovel>` e depois `<Property>`. Cada item sai com o **próprio elemento**
(`<Listing id="...">...</Listing>`), o que preserva os atributos; `id`, `codigo`,
`code` ou `externalid` do elemento servem de código quando nenhuma tag de código
existe. Prefixos de namespace são descartados (`ns:Listing` -> `listing`). A
leitura dos campos usa um **scanner XML linear próprio**, não expressões
regulares: CDATA e entidades são decodificados uma única vez, XML hostil é
analisado (ou rejeitado) em tempo linear e feeds acima do limite de tamanho são
recusados (teste `E4-10`).

Feed ou item malformado (tag sem `>`, fechamento órfão, elementos não fechados,
como num download truncado) **não é mais silencioso**: `splitXmlItemsWithDiagnostics`
devolve os diagnósticos, `mapXmlItem` acrescenta o aviso
`xml_malformed:<código>`, e `strict: true` lança `XmlInputError` (teste `R4-08`).

A busca por tag é **em profundidade**: a primeira ocorrência da tag em qualquer
nível do item vence, sem considerar o bloco que a contém, **exceto** dentro de
blocos de contato e financiamento (`ContactInfo`, `Contact`, `Contato`,
`Anunciante`, `Advertiser`, `Corretor`, `Broker`, `Imobiliaria`, `Financiamento`,
`Financing`), nos quais a busca de campos do imóvel não desce (teste `R4-08/R4-14`).
Isso continua relevante para as lacunas Z5 e Z6.

## Campos (primeira tag encontrada vence, na ordem listada)

| Destino PIBRAS | Tags lidas (ordem de precedência) | Transformação / observação |
|---|---|---|
| `Property.code`, `Provenance.source_record_id` | `ExternalId`, `CodigoImovel`, `ListingID`, `Code` | Texto. |
| `Property.external_ids[]` | idem | `{ namespace: <source_system>, key: "code", value }`. |
| `Unit.property_type` | `TipoImovel`, `PropertyType`, `Tipo` | `classifyPropertyType` (vocabulário compartilhado com o CSV e a Kenlo, sem acento, por frase). Ausente ou sem sinônimo reconhecido -> **`other`**, com o aviso `property_type_unrecognized`. Ver Z8. |
| `Property.transaction_type` | `TransactionType`, `Finalidade`, `TipoNegocio` | `classifyTransactionType`: `For Rent`/`loca`/`aluguel` -> `rent`; venda e locação juntas -> `sale_rent`; `temporada` -> `season_rent`; venda -> `sale`. Ausente ou desconhecido -> `sale`, sem aviso. |
| `Property.property_status` | `Status`, `StatusImovel`, `Situacao` | `classifyPropertyStatus`: ausente -> `available`; presente e desconhecido -> `draft`, com o aviso `status_unrecognized`. |
| `Property.headline` | `Title`, `Titulo` | Ausente -> `"Imóvel em <bairro, cidade ou 'local não informado'>"`. |
| `Property.summary` | `Description`, `Descricao` | Ausente -> `null`. |
| `Property.asking_price` | `PrecoVenda`, `ValorVenda`, `Price`, `ListPrice`, `SalePrice` | `parseBRLToCentavos` -> `Money` em centavos. O atributo `currency`/`moeda` do nó aceita `BRL`/`R$`, `USD` e `EUR`; outra moeda gera o aviso `price_currency_unsupported:<moeda>` e o preço fica ausente. Preço de venda ou locação **zero** não vira anúncio por R$ 0: o preço fica ausente com o aviso `price_zero` (condomínio e IPTU aceitam zero; teste `R4-04`). |
| `Property.rent_price` | `PrecoLocacao`, `ValorLocacao`, `RentPrice`, `RentalPrice` | Idem. |
| `Unit.condo_fee` | `ValorCondominio`, `CondoFee`, `TaxaCondominio`, `PropertyAdministrationFee` | `parseBRLToCentavos`. |
| `Unit.iptu_annual` | `ValorIPTU`, `IPTU`, `PropertyTax`, `YearlyTax` | Idem; assume valor anual. |
| `Unit.usable_area_m2` | `AreaUtil`, `AreaPrivativa`, `LivingArea` | `parseAreaM2`. |
| `Unit.total_area_m2` | `AreaTotal`, `TotalArea` | `parseAreaM2`. |
| `Unit.lot_area_m2` | `AreaTerreno`, `LotArea` | `parseAreaM2`. |
| `Unit.bedrooms` | `QtdDormitorios`, `Bedrooms`, `Quartos` | `parseNonNegativeInteger`. |
| `Unit.suites` / `bathrooms` | `QtdSuites`, `Suites` / `QtdBanheiros`, `Bathrooms` | Idem. |
| `Unit.parking_spaces` | `QtdVagas`, `Garage`, `Vagas` | Idem. |
| `Address.street` | `Logradouro`, `Street`, `Endereco`, `Address` | Só vale a tag **folha**: `<Endereco>` ou `<Address>` que contém outras tags não é usado como texto. Ver Z5. |
| `Address.number` | `Numero`, `Number`, `StreetNumber` | Número **do logradouro**; não é usado como número da unidade. |
| `Address.complement` | `Complemento`, `Complement` | Texto. |
| `Unit.unit_number` | `Unidade`, `NumeroUnidade`, `UnitNumber`; senão derivado de `Complemento` | `extractUnitNumber`: `Apto 71`->`71`, `Cj 402`->`402`, `Casa 3`->`3`; sem padrão reconhecível -> `null`. |
| `Unit.tower` / `floor` | `Torre`, `Bloco`, `Tower` / `Andar`, `Floor` | Texto / inteiro. |
| `Address.neighborhood_raw` | `Bairro`, `Neighborhood` | `neighborhood_id = null`. |
| `Address.city` | `Cidade`, `City` | Texto; **ausente -> `null`** (sem default). |
| `Address.state` | `UF`, `Estado`, `State` (atributo `abbreviation` tem precedência sobre o texto) | `normalizeUF`: tabela fechada, aceita sigla ou nome por extenso. **Ausente -> `null`**; presente e não reconhecido -> `null` com o aviso `state_unrecognized`. |
| `Address.postal_code` | `CEP`, `PostalCode` | Somente dígitos. |
| `Address.latitude` / `longitude` | `Latitude` / `Longitude` | Aceita vírgula decimal; inválido, `0` ou fora de ±90/±180 -> `null`. |
| `Unit.features[]` | folhas dentro de `Caracteristicas` ou `Features` | Texto de **cada folha** do bloco, sem repetição. Ver Z6. |
| `MediaAsset[]` | URLs `http(s)` dentro de blocos de mídia (`Fotos`, `Media`, `Midias`, `Imagens`, `Photos`, `Images`) | `media_type = "photo"`; 1ª URL = `cover`; `visibility = "public"`. Nós com `medium`/`tipo`/`type` diferente de imagem (vídeo, tour) são ignorados (Z7). `media_rights` **não** é atribuído. |

### Defaults fixos

| Campo PIBRAS | Valor atribuído |
|---|---|
| `Property.availability` | `"available"` (não acompanha o status; mesma lacuna da Kenlo, K3) |
| `Property.published` | **`false`**: item de feed nunca se auto-publica (teste `E4-10`) |
| `Property.exclusive` / `exclusivity_until` | `false` / `null` |
| `Unit.matricula`, `building_id` | `null` |
| `Property.owners`, `brokers` | `[]` |
| `Unit.dedupe_key` | Calculada com endereço normalizado + `unit_number` (tag própria ou derivado do complemento), `tower` e `floor`. |

## Lacunas restantes

Estas lacunas **continuam verdadeiras** em `b253ca4`. Z5 e Z6 foram avaliadas por
leitura do código e **não** foram reexecutadas. Z5 ficou **mais estreita** na
Onda 2: blocos de contato, corretor e financiamento deixaram de contribuir com
campos do imóvel.

| # | Lacuna | Detalhe | Mitigação recomendada |
|---|---|---|---|
| Z5 | Endereço VRSync em bloco não é interpretado como bloco. | `<Street>` e `<StreetNumber>` aninhados em `<Address>` são encontrados pela busca em profundidade, mas o bloco `<Address>` em si não é lido, e a **primeira** `<Street>` do item vence, mesmo vinda de outro bloco que não esteja na lista de contato/financiamento da seção "Segmentação e leitura do feed" (um bloco de corretor ou anunciante, por exemplo, já é ignorado). | Conferir o layout do feed ou normalizar o item antes do mapper. |
| Z6 | Características VRSync não são distinguidas por tag. | Toda folha dentro de `Features`/`Caracteristicas` vira característica, qualquer que seja a tag. Folhas que não são características (contadores, por exemplo) entram na lista. | Revisar `features` na fila `pending_change` ou filtrar o bloco antes do mapper. |
| Z8 | Tipos VRSync compostos não têm mapeamento dedicado. | Rótulos como `Residential / Home` dependem de a frase conter um sinônimo conhecido. Sem sinônimo, o tipo é `other` com o aviso `property_type_unrecognized` (antes caía em `apartment`). Tipos como `house_condo`, `studio` e `farm` só aparecem quando o rótulo traz o sinônimo em português ou inglês da lista compartilhada. | Revisão de `property_type` na importação. |

## Lacunas corrigidas (registro)

Estas lacunas constavam na versão deste texto para `5411f62` e foram
corrigidas na remediação M1-M6 (`5ca1228`). Testes em
`tests/types/runtime-hardening.test.ts`.

| # | Lacuna anterior | Comportamento atual | Teste |
|---|---|---|---|
| Z1 | `<UF>` não era lido; o estado caía no default `SP`. | `<UF>RJ</UF>` -> `state: "RJ"`. | `E4-07` |
| Z2 | Estado por extenso era truncado; o atributo `abbreviation` era ignorado. | O atributo `abbreviation` é lido; nome por extenso é resolvido pela tabela de UFs. | `E4-07` |
| Z3 | Finalidade em inglês e mista não era reconhecida. | `For Rent` -> `rent`; `Venda/Locação` -> `sale_rent`; temporada -> `season_rent`. | `E4-06` |
| Z4 | Tags VRSync de preço, taxa e área não eram lidas. | `RentalPrice`, `PropertyAdministrationFee`, `YearlyTax` e `LotArea` são lidas. | leitura de `parseItem` |
| Z7 | Qualquer URL virava foto. | Fotos só vêm de blocos de mídia, são `http(s)` e nós com `medium` diferente de imagem são ignorados. | `E4-10` |
| Z9 | Status e publicação não vinham do feed: todo item era `available` + `published: true`. | O status é lido (`Status`, `StatusImovel`, `Situacao`) e `published` é sempre `false`. `availability` continua fixo em `available`. | `E4-10` |
| Z10 | Preço pt-BR sem centavos era lido como decimal (`425` centavos). | `parseBRLToCentavos` trata o ponto como separador de milhar (`R$ 1.500.000` -> `150000000`); valores ambíguos viram `undefined`. | `E4-03` |
| Z11 | Extração por regex; CDATA e entidades não eram decodificados. | Scanner XML linear; CDATA e entidades decodificados uma vez; XML hostil analisado em tempo linear. | `E4-10` |

Os registros entram como `draft` com `trust_tier` 5. Pelo princípio de
survivorship do padrão, feed de portal não sobrescreve dado mais confiável sem
revisão, e `property_public` exige registro `active` com `Listing` público.
`published: false` e `record_state = "draft"` significam que o conector **não
autoriza** a exposição; `MediaAsset.visibility = "public"` continua sendo
default do conector e precisa ser governada pela revisão e pela
`ExposurePolicy`.

## Como reproduzir

```bash
npm run cli -- import-xml caminho/para/feed.xml
```

O comando usa `source_system = "zap_vivareal"`. Para `olx` ou `xml_generic`,
chame `ZapXMLMapper.mapXmlItem(item, { source_system })` diretamente.
