import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  API_VERSION,
  createPibrasApiServer,
  MAX_JSON_BODY_BYTES,
  PibrasCLI,
  GenericCSVMapper,
} from "../../src/index.ts";
import type { ExposurePolicy } from "../../types/mbras.ts";

const TOKEN = "test-token-for-reference-server";
const AUTH = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };

/** Sobe o servidor com o token de teste e restaura o ambiente ao final, mesmo em falha. */
async function withServer(run: (baseUrl: string, port: number) => Promise<void>): Promise<void> {
  const previous = process.env["PIBRAS_API_TOKEN"];
  process.env["PIBRAS_API_TOKEN"] = TOKEN;
  const server: Server = createPibrasApiServer();
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${port}`, port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previous === undefined) delete process.env["PIBRAS_API_TOKEN"];
    else process.env["PIBRAS_API_TOKEN"] = previous;
  }
}

function feedPolicy(overrides: Partial<ExposurePolicy> = {}): ExposurePolicy {
  return {
    id: "00000000-0000-4000-8000-000000000099",
    tenant_id: null,
    resource_type: "property",
    resource_id: null,
    exposure_level: "public",
    rules: [{ priority: 10, effect: "allow", actions: ["publish", "read"], fields: [], roles: ["portal_feed"], conditions: {}, reason_code: null }],
    requires_approval_for: [],
    allowed_channels: ["portal"],
    default_decision: "deny",
    audit_sensitive_reads: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

/** Anúncio publicado com endereço completo e coordenada exata, para provar a máscara no XML. */
function publishedListing(street: string, numero: string, valor: number) {
  const mapped = GenericCSVMapper.mapRow({ rua: street, numero, bairro: "Jardim Europa", cidade: "São Paulo", uf: "SP", valor, titulo: `Casa ${street}` });
  return {
    property: { ...mapped.property, published: true, property_status: "available" as const },
    unit: { ...mapped.unit, address: { ...(mapped.unit.address ?? { country: "BR" }), postal_code: "01449-000", latitude: -23.583456, longitude: -46.681234 } },
  };
}

test("PIBRAS HTTP REST Server handles ingestion, dedupe, arbitration, and feeds", async () => {
  await withServer(async (baseUrl) => {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as { status: string; version: string };
    assert.equal(healthBody.status, "ok");
    assert.equal(healthBody.version, "0.2.0");
    assert.equal(API_VERSION, "0.2.0");

    const rawRes = await fetch(`${baseUrl}/api/v1/ingest/raw`, {
      method: "POST", headers: AUTH,
      body: JSON.stringify({ source_system: "kenlo", payload: { title: "Cobertura Triplex", price: 30000000 } }),
    });
    assert.equal(rawRes.status, 201);
    const rawBody = (await rawRes.json()) as { success: boolean; data: { payload_sha256: string } };
    assert.equal(rawBody.success, true);
    assert.equal(rawBody.data.payload_sha256.length, 64);

    const csvRowRes = await fetch(`${baseUrl}/api/v1/ingest/csv-row`, {
      method: "POST", headers: AUTH,
      body: JSON.stringify({ row: { rua: "Avenida Europa", numero: "500", bairro: "Jardim Europa", valor: 15000000, area_util: 450 } }),
    });
    assert.equal(csvRowRes.status, 201);
    const csvRowBody = (await csvRowRes.json()) as { data: { property: { asking_price: { amount: number } } } };
    assert.equal(csvRowBody.data.property.asking_price.amount, 1500000000);

    const { unit: candidateUnit } = GenericCSVMapper.mapRow({ rua: "Avenida Europa", numero: "500", bairro: "Jardim Europa", matricula: "112233" });
    const matchRes = await fetch(`${baseUrl}/api/v1/dedupe/match`, {
      method: "POST", headers: AUTH,
      body: JSON.stringify({ incoming_unit: candidateUnit, existing_inventory: [{ id: "unit-999", matricula: "112233" }] }),
    });
    assert.equal(matchRes.status, 200);
    const matchBody = (await matchRes.json()) as { data: { confidence: number; review_state: string } };
    assert.equal(matchBody.data.confidence, 1.0);
    assert.equal(matchBody.data.review_state, "auto_matched");

    // Arbitragem: o tier vem da fonte; reivindicar tier mais confiável é escalada.
    const arbitrate = (extra: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/v1/survivorship/arbitrate`, {
        method: "POST", headers: AUTH,
        body: JSON.stringify({ entity_type: "property", incoming_source: "kenlo", incoming_data: { headline: "Novo" }, ...extra }),
      });
    assert.equal((await arbitrate({ incoming_trust_tier: 1 })).status, 400, "kenlo cannot claim mbras_internal authority");
    assert.equal((await arbitrate({ current_data: {}, current_trust_tier: 1 })).status, 400, "empty current_data is malformed");
    const derived = await arbitrate({ incoming_trust_tier: 6 });
    assert.equal(derived.status, 200, "a less trusted claim is ignored, not rejected");

    // Feed: rascunho não sai (require_published por padrão) e a máscara chega ao XML.
    const published = publishedListing("Rua Seridó", "200", 25000000);
    const draft = GenericCSVMapper.mapRow({ rua: "Rua Rascunho", numero: "9", valor: 1000 });
    const feedRes = await fetch(`${baseUrl}/api/v1/feeds/portal`, {
      method: "POST", headers: AUTH,
      body: JSON.stringify({
        format: "zap",
        items: [
          { ...published, policy: feedPolicy(), listing: { price_display: "on_request", address_display: "approximate" } },
          { property: draft.property, unit: draft.unit, policy: feedPolicy() },
        ],
      }),
    });
    assert.equal(feedRes.status, 200);
    assert.equal(feedRes.headers.get("content-type"), "application/xml; charset=utf-8");
    const feedXml = await feedRes.text();
    assert.ok(feedXml.includes("<Carga>"));
    assert.ok(feedXml.includes("<Logradouro>Rua Seridó</Logradouro>"), "approximate keeps the street");
    assert.ok(!feedXml.includes("<Numero>"), "approximate address must not emit the number");
    assert.ok(!feedXml.includes("<PrecoVenda>"), "price on request must not be emitted");
    assert.ok(!feedXml.includes("Rua Rascunho"), "drafts are not published by default");

    const unauthRes = await fetch(`${baseUrl}/api/v1/non-existent`);
    assert.equal(unauthRes.status, 401, "unauthenticated callers never learn which routes exist");
    const notFoundRes = await fetch(`${baseUrl}/api/v1/non-existent`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(notFoundRes.status, 404);
  });
});

test("Feed with governance returns the SharingEvent alongside the masked XML", async () => {
  await withServer(async (baseUrl) => {
    const listing = publishedListing("Rua Groenlândia", "77", 32000000);
    const governance = {
      tenant_id: "00000000-0000-4000-8000-000000000001",
      partner_relationship_id: "00000000-0000-4000-8000-000000000002",
      processing_purpose_id: "00000000-0000-4000-8000-000000000003",
      legal_basis_assessment_id: "00000000-0000-4000-8000-000000000004",
      field_allowlist_id: "00000000-0000-4000-8000-000000000005",
      field_allowlist_version: 3,
      allowed_fields: ["headline", "asking_price", "address.neighborhood_raw"],
      correlation_id: "batch-2026-12-01-portal",
      delivery_confirmed: false,
    };
    const res = await fetch(`${baseUrl}/api/v1/feeds/portal`, {
      method: "POST", headers: AUTH,
      body: JSON.stringify({ governance, items: [{ ...listing, policy: feedPolicy({ exposure_level: "restricted" }) }] }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      data: { xml: string; record_count: number; sharing_event: { status: string; correlation_id: string; shared_fields: string[]; field_allowlist_version: number } };
    };
    assert.equal(body.data.record_count, 1);
    assert.equal(body.data.sharing_event.status, "authorized", "unconfirmed delivery is only authorized");
    assert.equal(body.data.sharing_event.correlation_id, "batch-2026-12-01-portal");
    assert.equal(body.data.sharing_event.field_allowlist_version, 3);
    assert.ok(!body.data.sharing_event.shared_fields.includes("address.city"), "fields outside the allowlist are not declared");
    assert.ok(body.data.xml.includes("<AddressDisplay>approximate</AddressDisplay>"), "restricted exposure masks the address");
    assert.ok(!body.data.xml.includes("<City>"));
  });
});

test("HTTP contract: 400, 401, 403, 404, 413 and public /health", async () => {
  await withServer(async (baseUrl, port) => {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200, "/health is public");
    assert.equal(((await health.json()) as { version: string }).version, "0.2.0");

    const noCredential = await fetch(`${baseUrl}/api/v1/ingest/raw`, { method: "POST", body: "{}" });
    assert.equal(noCredential.status, 401);
    assert.match(noCredential.headers.get("www-authenticate") ?? "", /^Bearer /);

    const wrongCredential = await fetch(`${baseUrl}/api/v1/ingest/raw`, { method: "POST", headers: { Authorization: "Bearer wrong-token" }, body: "{}" });
    assert.equal(wrongCredential.status, 403);

    const missing = await fetch(`${baseUrl}/api/v1/nowhere`, { method: "POST", headers: AUTH, body: "{}" });
    assert.equal(missing.status, 404);

    const badRequests: Array<[string, unknown, string]> = [
      ["/api/v1/ingest/raw", { source_system: "fax", payload: { a: 1 } }, "INVALID_REQUEST"],
      ["/api/v1/crm/twenty/from", { payload: { id: "t-1" }, currentProperty: {} }, "INVALID_REQUEST"],
      ["/api/v1/crm/twenty/from", { payload: { id: "t-1" }, currentProperty: { id: "p-1", provenance: { trust_tier: 9 } } }, "INVALID_REQUEST"],
      ["/api/v1/feeds/portal", { items: [{ property: { id: "p" }, policy: feedPolicy(), listing: { price_display: "sometimes" } }] }, "INVALID_REQUEST"],
      ["/api/v1/feeds/portal", { items: [{ property: { id: "p" }, policy: feedPolicy() }], governance: { tenant_id: "t" } }, "INVALID_REQUEST"],
      // XmlInputError (profundidade > 64) do mapper ZAP vira 400, não 500.
      ["/api/v1/ingest/zap-xml", { xml_item: `${"<a>".repeat(80)}x${"</a>".repeat(80)}` }, "INVALID_XML"],
    ];
    for (const [path, payload, code] of badRequests) {
      const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: AUTH, body: JSON.stringify(payload) });
      assert.equal(res.status, 400, `${path} ${JSON.stringify(payload).slice(0, 80)}`);
      const json = (await res.json()) as { success: boolean; code: string };
      assert.equal(json.success, false);
      assert.equal(json.code, code, `${path} stable error code`);
    }

    const oversized = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, method: "POST", path: "/api/v1/ingest/raw", headers: { ...AUTH, "Content-Length": String(MAX_JSON_BODY_BYTES + 1) } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
          req.destroy();
        },
      );
      req.on("error", reject);
      req.flushHeaders();
    });
    assert.equal(oversized, 413);
  });
});

test("PibrasCLI executes batch CSV, Kenlo, and XML imports cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "pibras-cli-"));
  try {
    const tmpCsv = join(dir, "import.csv");
    writeFileSync(tmpCsv, "rua,numero,bairro,cidade,valor,area_util\nRua Oscar Freire,1000,Jardins,São Paulo,20000000,500\n", "utf-8");
    const csvResult = PibrasCLI.runCsvImport(tmpCsv);
    assert.equal(csvResult.success, true);
    assert.equal(csvResult.total_processed, 1);

    const tmpJson = join(dir, "kenlo.json");
    writeFileSync(
      tmpJson,
      JSON.stringify([{ codigo: "KL1010", tipo: "Cobertura", precoVenda: "R$ 32.000.000,00", endereco: { logradouro: "Rua Groelândia", bairro: "Jardim Europa" } }]),
      "utf-8",
    );
    const kenloResult = PibrasCLI.runKenloImport(tmpJson);
    assert.equal(kenloResult.success, true);
    assert.equal(kenloResult.total_processed, 1);

    const goldenXml = join(process.cwd(), "tests/golden/portal-feed.valid.xml");
    const xmlResult = PibrasCLI.runXmlImport(goldenXml);
    assert.equal(xmlResult.success, true);
    assert.equal(xmlResult.total_processed, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
