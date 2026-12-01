# Portal feed notes

Feeds de portal são saída de distribuição, não modelo canônico.

## Fluxo implementado (`src/distribution/`)

```txt
FeedItemInput { property, unit?, media_assets?, policy, approval_record? }
-> ExposurePolicyEvaluator.projectForChannel   (src/policy/evaluator.ts; action = publish)
   - decisão deny ou approval gate sem approval_record => item omitido do feed
-> PortalXMLGenerator.generatePibrasXml        (src/distribution/portal-xml-generator.ts)
   | PortalXMLGenerator.generateZapXml         (formato ZAP)
-> FeedDispatcher.dispatch                     (src/distribution/feed-dispatcher.ts)
   - calcula payload_digest (SHA-256 do XML) e emite um SharingEvent
     (ledger LGPD; registra campos, record_count e digest, nunca o payload)
```

Não existem componentes `PortalFeedMapper`, `PortalFeedValidator` ou
`PublicationLog`. Os papéis equivalentes são:

| Papel | Componente real |
|---|---|
| Projeção governada | `ExposurePolicyEvaluator.projectForChannel` |
| Geração do feed | `PortalXMLGenerator` (`generatePibrasXml`, `generateZapXml`) |
| Registro do envio | `FeedDispatcher` -> `SharingEvent` (ledger append-only em `sharing_event`) |
| Validação do XML | gate de conformidade: `scripts/validate_conformance.py` (`validate_portal_feed`) sobre `tests/golden/portal-feed.valid.xml` |
| Rota HTTP | `POST /api/v1/feeds/portal` (`src/api/server.ts`; documentada em `openapi.yaml` como `operational-reference`) |

## Regras

- aplicar `ExposurePolicy` antes de exportar (feito por `projectForChannel`);
- validar o XML antes do envio (hoje só o golden é validado no CI);
- registrar o que foi enviado (`SharingEvent` via `FeedDispatcher`);
- não vazar proprietário, endereço completo, preço mínimo ou documentos;
- quando `price_display` for `on_request`, não emitir preço numérico; emitir apenas a política de exibição;
- preservar `external_ids[]` como fonte dos códigos por canal.

## Lacunas conhecidas do código atual

- `FeedItemInput` não recebe `Listing`. Por isso o gerador **deriva**
  `PriceDisplay` da presença de `asking_price` (`visible` se houver preço) e
  `AddressDisplay` de heurística sobre o endereço (`full` se houver rua e
  número, senão `approximate`), em vez de ler `Listing.price_display` e
  `Listing.address_display`. Um listing `on_request` cujo imóvel tenha
  `asking_price` ainda sairia com preço; a correção normativa é o feed
  consumir `Listing` (ou `property_public`) e respeitar os dois campos.
- `<Price>` é emitido em reais **sem perda de centavos**, por
  `formatCentavos` (`src/distribution/portal-xml-generator.ts`):
  `3500000000` -> `35000000` e `125050` -> `1250.50`. Valores que não sejam
  inteiros seguros não negativos não geram preço (`formatCentavos` devolve
  `null`). O canônico continua sendo `Money.amount` em centavos. Teste:
  `E4-17: exact centavos, rent price and escaped values` em
  `tests/types/runtime-hardening.test.ts`.
- O XML gerado não é validado em tempo de execução antes do envio.
