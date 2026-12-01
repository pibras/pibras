-- =====================================================================
-- Padrão PIBRAS de Dados Imobiliários — Modelo Canônico (Postgres / Neon)
-- Versão 0.2.0 · 2026-12-01
-- Fonte de verdade: docs/PIBRAS-STANDARD-v0.2.md (contrato formal: schema/mbras.schema.json)
--
-- Convenções:
--   * dinheiro: <campo>_amount money_amount (BIGINT em centavos, 0..2^53-1)
--     + <campo>_currency currency
--   * instantes: TIMESTAMPTZ (UTC) · datas: DATE · áreas: NUMERIC (m²)
--   * toda entidade primária carrega provenance (src_*) e audit (created_at...)
--   * enums, campos de governança LGPD, Money e entidades são verificados
--     contra o JSON Schema e o Zod por scripts/check_deep_contract_parity.py
--
-- Escopo de tenant (v0.2):
--   * Inventário (building, unit, property, listing, owner, broker,
--     media_asset, document) é single-tenant POR INSTÂNCIA: o isolamento é
--     por banco/schema, não por coluna. Uma implantação multi-tenant num único
--     banco precisa adicionar tenant_id NOT NULL + FK composta + RLS nessas
--     tabelas (fora do escopo desta referência).
--   * Governança LGPD (processing_purpose, legal_basis_assessment,
--     partner_relationship, field_allowlist, sharing_event,
--     legacy_import_qualification, data_subject_request, retention_policy)
--     carrega tenant_id NOT NULL; field_allowlist e sharing_event impõem
--     coerência de tenant por trigger.
--   * RLS é responsabilidade da implantação. property_public é a única
--     superfície destinada a papéis públicos: o papel pibras_public_reader
--     (criado no fim deste arquivo) recebe SELECT só nela; property_full e as
--     tabelas base nunca devem ser concedidas a ele.
--
-- Trilhas (v0.2): price_history e status_history são preenchidas por trigger
-- de property; audit_log, price_history, status_history e sharing_event são
-- append-only (UPDATE, DELETE e TRUNCATE rejeitados).
-- Migração de uma instância v0.1.0: db/migrations/v0.1.0-to-v0.2/.
-- Teste comportamental: tests/postgres/property_public.sql e
-- tests/postgres/governance.sql.
-- =====================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS mbras;
SET search_path TO mbras, public;

-- gen_random_uuid() é nativo no Postgres >= 13. Em versões antigas: CREATE EXTENSION pgcrypto.

-- ---------------------------------------------------------------------
-- Enums canônicos
-- ---------------------------------------------------------------------
CREATE TYPE source_system   AS ENUM ('mbras_internal','twenty_crm','kenlo','vista','jetimob','imobzi','tecimob','orulo','zap_vivareal','olx','xml_generic','csv_import','excel_import','manual','other');
-- read: leitura sensível auditada (ExposurePolicy.audit_sensitive_reads).
CREATE TYPE audit_change_type AS ENUM ('insert','update','delete','read');
CREATE TYPE record_state    AS ENUM ('draft','pending_review','active','conflict','duplicate','rejected','archived');
CREATE TYPE property_type   AS ENUM ('apartment','penthouse','house','house_condo','studio','loft','flat','land','farm','commercial_room','commercial_building','warehouse','hotel','whole_building','other');
CREATE TYPE transaction_type AS ENUM ('sale','rent','sale_rent','season_rent');
CREATE TYPE property_status AS ENUM ('draft','available','reserved','under_offer','sold','rented','suspended','off_market','archived');
CREATE TYPE availability    AS ENUM ('available','unavailable','conditioned');
CREATE TYPE currency        AS ENUM ('BRL','USD','EUR');
CREATE TYPE exposure_level  AS ENUM ('public','restricted','confidential','off_market');
CREATE TYPE confidentiality AS ENUM ('normal','sensitive','highly_confidential');
CREATE TYPE media_type      AS ENUM ('photo','video','floor_plan','virtual_tour','document','aerial');
CREATE TYPE media_role      AS ENUM ('cover','gallery','floor_plan','facade','common_area','view','amenity','other');
CREATE TYPE media_rights    AS ENUM ('owned','licensed','restricted');
CREATE TYPE media_scope     AS ENUM ('building','unit','property','listing');
CREATE TYPE channel_type    AS ENUM ('website','portal','crm','broker_network','off_market_pdf','paid_ad','landing_page','whatsapp','email');
CREATE TYPE owner_type      AS ENUM ('individual','company');
CREATE TYPE owner_role      AS ENUM ('owner','representative','heir','attorney');
CREATE TYPE broker_role     AS ENUM ('listing','co_listing','capture');
CREATE TYPE document_type   AS ENUM ('matricula','iptu','contrato','escritura','laudo_avaliacao','planta_aprovada','habite_se','other');
CREATE TYPE listing_status  AS ENUM ('draft','published','paused','expired','removed');
CREATE TYPE price_display   AS ENUM ('visible','on_request');
CREATE TYPE address_display AS ENUM ('full','approximate','hidden');
CREATE TYPE sun_orientation AS ENUM ('morning','afternoon','full_day','none');
CREATE TYPE building_status AS ENUM ('planning','under_construction','ready');
CREATE TYPE geo_precision   AS ENUM ('exact','approximate','neighborhood','none');
CREATE TYPE computed_by     AS ENUM ('human','agent','hermes');
CREATE TYPE geography_type  AS ENUM ('country','state','city','zone','neighborhood','microregion','condominium_region');
CREATE TYPE party_type      AS ENUM ('individual','company');
CREATE TYPE policy_effect   AS ENUM ('allow','deny');
CREATE TYPE policy_action   AS ENUM ('read','write','publish','export','send','approve');
CREATE TYPE policy_decision AS ENUM ('allow','deny','mask','needs_approval');
CREATE TYPE policy_resource_type AS ENUM ('unit','property','listing','media','document','party','price','address');
CREATE TYPE dedupe_review_state AS ENUM ('unreviewed','auto_matched','needs_review','confirmed_duplicate','confirmed_unique');
CREATE TYPE dsar_request_type AS ENUM ('access','correction','deletion','portability','objection');
CREATE TYPE dsar_status AS ENUM ('received','verifying_identity','in_progress','fulfilled','rejected','expired');
CREATE TYPE retention_action AS ENUM ('delete','anonymize','review','archive');
CREATE TYPE import_source_type AS ENUM ('api','csv','excel','xml','database_dump','manual');
CREATE TYPE import_batch_status AS ENUM ('draft','mapping','validating','reviewing','imported','failed','cancelled');
CREATE TYPE lead_stage      AS ENUM ('new','qualified','engaged','negotiating','won','lost');
CREATE TYPE visit_status    AS ENUM ('scheduled','done','no_show','cancelled');
CREATE TYPE offer_status    AS ENUM ('submitted','countered','accepted','rejected','withdrawn');
-- Governança LGPD v0.2: conjunto canônico idêntico ao JSON Schema e ao Zod.
-- Reconciliação v0.2.0: rights_exercise -> judicial_exercise; allowed -> authorized;
-- pending -> draft e completed -> imported (legacy_qualification_status).
CREATE TYPE legal_basis_type AS ENUM ('consent','legal_obligation','public_policy','research','contract','judicial_exercise','life_protection','health_protection','legitimate_interest','credit_protection');
CREATE TYPE assessment_status AS ENUM ('draft','approved','rejected','expired','revoked');
CREATE TYPE partner_role AS ENUM ('operator','independent_controller','joint_controller');
CREATE TYPE allowlist_status AS ENUM ('draft','active','suspended','retired');
CREATE TYPE allowlist_transformation AS ENUM ('none','mask','tokenize','truncate','aggregate');
CREATE TYPE sharing_event_status AS ENUM ('authorized','delivered','failed','blocked');
CREATE TYPE sharing_direction AS ENUM ('hub_to_spoke','spoke_to_hub');
CREATE TYPE dsar_propagation_status AS ENUM ('pending','sent','acknowledged','fulfilled','failed','not_applicable');
CREATE TYPE automated_decision_outcome AS ENUM ('approved','denied','ranked','routed','flagged','no_effect','other');
CREATE TYPE automated_review_status AS ENUM ('not_requested','requested','under_review','completed');
CREATE TYPE legacy_qualification_status AS ENUM ('draft','reviewing','approved','rejected','quarantined','imported');

-- ---------------------------------------------------------------------
-- Money: centavos inteiros, nunca negativos, dentro do intervalo de inteiros
-- seguros de JSON/JS (2^53 - 1), igual a Money.amount no JSON Schema e no Zod.
-- ---------------------------------------------------------------------
CREATE DOMAIN money_amount AS BIGINT
  CHECK (VALUE >= 0 AND VALUE <= 9007199254740991);

-- ---------------------------------------------------------------------
-- Gatilho genérico: updated_at + version++
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION touch_row() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  NEW.version    := COALESCE(OLD.version, 0) + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Variante para tabelas sem coluna version (ex.: field_allowlist_version,
-- cujo número de versão é dado de negócio, não contador de linha).
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE organization (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  legal_name      TEXT,
  tax_id          TEXT,
  website_url     TEXT,
  country         CHAR(2) NOT NULL DEFAULT 'BR',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1
);
CREATE TRIGGER trg_organization_touch BEFORE UPDATE ON organization FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE tenant (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  data_controller_tenant_id UUID REFERENCES tenant(id) ON DELETE SET NULL,
  data_processor_org_id UUID REFERENCES organization(id) ON DELETE SET NULL,
  retention_policy_id UUID,  -- FK -> retention_policy.id (soft ref; evita ciclo de DDL)
  international_transfer_allowed BOOLEAN NOT NULL DEFAULT false,
  active          BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1,
  UNIQUE (organization_id, name)
);
CREATE TRIGGER trg_tenant_touch BEFORE UPDATE ON tenant FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE retention_policy (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  legal_basis     TEXT,
  processing_purpose TEXT,
  retention_period_days INTEGER NOT NULL CHECK (retention_period_days >= 0),
  action_on_expiry retention_action NOT NULL,
  applies_to      TEXT[] NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX idx_retention_policy_tenant ON retention_policy(tenant_id);
CREATE TRIGGER trg_retention_policy_touch BEFORE UPDATE ON retention_policy FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE "user" (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID REFERENCES tenant(id) ON DELETE SET NULL,
  organization_id UUID REFERENCES organization(id) ON DELETE SET NULL,
  name            TEXT NOT NULL,
  email           TEXT,
  roles           TEXT[] NOT NULL DEFAULT '{}',
  active          BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX idx_user_tenant ON "user"(tenant_id);
CREATE INDEX idx_user_organization ON "user"(organization_id);
CREATE TRIGGER trg_user_touch BEFORE UPDATE ON "user" FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- Neighborhood (referência de normalização)
-- =====================================================================
CREATE TABLE neighborhood (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  canonical_name  TEXT NOT NULL,
  aliases         TEXT[] NOT NULL DEFAULT '{}',
  city            TEXT,
  state           CHAR(2),
  zone            TEXT,
  centroid_lat    DOUBLE PRECISION CHECK (centroid_lat BETWEEN -90 AND 90),
  centroid_lng    DOUBLE PRECISION CHECK (centroid_lng BETWEEN -180 AND 180),
  polygon         JSONB,                  -- GeoJSON Polygon
  demand_index    NUMERIC,
  avg_price_m2_amount   money_amount,
  avg_price_m2_currency currency DEFAULT 'BRL',
  UNIQUE (canonical_name, city, state)
);
CREATE INDEX idx_neighborhood_aliases ON neighborhood USING GIN (aliases);

CREATE TABLE geography (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  geography_type  geography_type NOT NULL DEFAULT 'neighborhood',
  parent_id       UUID REFERENCES geography(id) ON DELETE SET NULL,
  canonical_name  TEXT NOT NULL,
  aliases         TEXT[] NOT NULL DEFAULT '{}',
  city            TEXT,
  state           CHAR(2),
  zone            TEXT,
  centroid_lat    DOUBLE PRECISION CHECK (centroid_lat BETWEEN -90 AND 90),
  centroid_lng    DOUBLE PRECISION CHECK (centroid_lng BETWEEN -180 AND 180),
  polygon         JSONB,
  demand_index    NUMERIC,
  avg_price_m2_amount   money_amount,
  avg_price_m2_currency currency DEFAULT 'BRL',
  UNIQUE (geography_type, canonical_name, city, state)
);
CREATE INDEX idx_geography_aliases ON geography USING GIN (aliases);
CREATE INDEX idx_geography_parent ON geography(parent_id);

-- =====================================================================
-- Building / Condomínio
-- =====================================================================
CREATE TABLE building (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  developer       TEXT,
  -- address (embutido)
  addr_street     TEXT,
  addr_number     TEXT,
  addr_complement TEXT,
  addr_neighborhood_id UUID REFERENCES neighborhood(id),
  addr_neighborhood_raw TEXT,
  addr_city       TEXT,
  addr_state      CHAR(2),
  addr_postal_code TEXT,
  addr_country    CHAR(2) NOT NULL DEFAULT 'BR',
  addr_latitude   DOUBLE PRECISION CHECK (addr_latitude BETWEEN -90 AND 90),
  addr_longitude  DOUBLE PRECISION CHECK (addr_longitude BETWEEN -180 AND 180),
  addr_geo_precision geo_precision,
  building_status building_status,
  year_built      INTEGER,
  delivery_date   DATE,
  floors          INTEGER,
  towers          INTEGER,
  total_units     INTEGER,
  amenities       TEXT[] NOT NULL DEFAULT '{}',
  description     TEXT,
  -- provenance
  src_system      source_system NOT NULL,
  src_record_id   TEXT,
  src_url         TEXT,
  trust_tier      SMALLINT NOT NULL CHECK (trust_tier BETWEEN 1 AND 6),
  ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ingested_by     TEXT,
  sync_batch_id   UUID,
  raw_payload_ref TEXT,
  -- audit
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      TEXT,
  updated_by      TEXT,
  version         INTEGER NOT NULL DEFAULT 1,
  record_state    record_state NOT NULL DEFAULT 'active',
  completeness_score SMALLINT CHECK (completeness_score BETWEEN 0 AND 100),
  data_quality    JSONB,
  UNIQUE (src_system, src_record_id)
);
CREATE TRIGGER trg_building_touch BEFORE UPDATE ON building FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- Unit (identidade física durável)
-- =====================================================================
CREATE TABLE unit (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  building_id     UUID REFERENCES building(id) ON DELETE SET NULL,
  matricula       TEXT,                   -- chave durável de identidade física
  dedupe_key      TEXT,
  normalized_address_key TEXT,
  area_signature  TEXT,
  duplicate_of_unit_id UUID REFERENCES unit(id) ON DELETE SET NULL,
  dedupe_confidence NUMERIC CHECK (dedupe_confidence >= 0 AND dedupe_confidence <= 1),
  dedupe_review_state dedupe_review_state NOT NULL DEFAULT 'unreviewed',
  property_type   property_type NOT NULL,
  -- address próprio (casa/terreno); senão herda do building
  addr_street     TEXT,
  addr_number     TEXT,
  addr_complement TEXT,
  addr_neighborhood_id UUID REFERENCES neighborhood(id),
  addr_neighborhood_raw TEXT,
  addr_city       TEXT,
  addr_state      CHAR(2),
  addr_postal_code TEXT,
  addr_country    CHAR(2) DEFAULT 'BR',
  addr_latitude   DOUBLE PRECISION CHECK (addr_latitude BETWEEN -90 AND 90),
  addr_longitude  DOUBLE PRECISION CHECK (addr_longitude BETWEEN -180 AND 180),
  addr_geo_precision geo_precision,
  unit_number     TEXT,
  tower           TEXT,
  floor           INTEGER,
  usable_area_m2  NUMERIC CHECK (usable_area_m2 >= 0),
  total_area_m2   NUMERIC CHECK (total_area_m2 >= 0),
  lot_area_m2     NUMERIC CHECK (lot_area_m2 >= 0),
  bedrooms        INTEGER CHECK (bedrooms >= 0),
  suites          INTEGER CHECK (suites >= 0),
  bathrooms       INTEGER CHECK (bathrooms >= 0),
  parking_spaces  INTEGER CHECK (parking_spaces >= 0),
  sun_orientation sun_orientation,
  view_type       TEXT,
  ceiling_height_m NUMERIC CHECK (ceiling_height_m >= 0),
  features        TEXT[] NOT NULL DEFAULT '{}',
  condo_fee_amount    money_amount,
  condo_fee_currency  currency DEFAULT 'BRL',
  iptu_annual_amount   money_amount,
  iptu_annual_currency currency DEFAULT 'BRL',
  -- provenance
  src_system      source_system NOT NULL,
  src_record_id   TEXT,
  src_url         TEXT,
  trust_tier      SMALLINT NOT NULL CHECK (trust_tier BETWEEN 1 AND 6),
  ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ingested_by     TEXT,
  sync_batch_id   UUID,
  raw_payload_ref TEXT,
  -- audit
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      TEXT,
  updated_by      TEXT,
  version         INTEGER NOT NULL DEFAULT 1,
  record_state    record_state NOT NULL DEFAULT 'active',
  completeness_score SMALLINT CHECK (completeness_score BETWEEN 0 AND 100),
  data_quality    JSONB,
  -- Uma unidade nunca é duplicata de si mesma (laço impediria a sobrevivência).
  CHECK (duplicate_of_unit_id IS NULL OR duplicate_of_unit_id <> id)
);
CREATE INDEX idx_unit_building ON unit(building_id);
CREATE INDEX idx_unit_matricula ON unit(matricula) WHERE matricula IS NOT NULL;
-- Matrícula é a chave durável da unidade física: só uma unidade sobrevivente
-- (não marcada como duplicata) pode carregá-la.
CREATE UNIQUE INDEX uq_unit_matricula_survivor ON unit(matricula)
  WHERE matricula IS NOT NULL AND duplicate_of_unit_id IS NULL;
CREATE INDEX idx_unit_dedupe_key ON unit(dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX idx_unit_normalized_address_key ON unit(normalized_address_key) WHERE normalized_address_key IS NOT NULL;
CREATE INDEX idx_unit_geo ON unit(addr_latitude, addr_longitude);
CREATE TRIGGER trg_unit_touch BEFORE UPDATE ON unit FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- Owner (PII sensível)
-- =====================================================================
CREATE TABLE owner (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type      owner_type NOT NULL,
  name            TEXT NOT NULL,
  legal_name      TEXT,
  tax_id          TEXT,                   -- CPF/CNPJ — altamente confidencial
  email           TEXT,
  phone           TEXT,
  whatsapp        TEXT,
  addr_street     TEXT,
  addr_number     TEXT,
  addr_complement TEXT,
  addr_neighborhood_id UUID REFERENCES geography(id) ON DELETE SET NULL,
  addr_neighborhood_raw TEXT,
  addr_city       TEXT,
  addr_state      CHAR(2),
  addr_postal_code TEXT,
  addr_country    CHAR(2) DEFAULT 'BR',
  addr_latitude   DOUBLE PRECISION CHECK (addr_latitude BETWEEN -90 AND 90),
  addr_longitude  DOUBLE PRECISION CHECK (addr_longitude BETWEEN -180 AND 180),
  addr_geo_precision geo_precision,
  addr_formatted  TEXT,
  preferred_contact TEXT,
  marketing_consent BOOLEAN NOT NULL DEFAULT false,
  notes           TEXT,
  src_system      source_system NOT NULL,
  src_record_id   TEXT,
  trust_tier      SMALLINT NOT NULL CHECK (trust_tier BETWEEN 1 AND 6),
  ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ingested_by     TEXT,
  sync_batch_id   UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      TEXT,
  updated_by      TEXT,
  version         INTEGER NOT NULL DEFAULT 1,
  record_state    record_state NOT NULL DEFAULT 'active'
);
CREATE INDEX idx_owner_tax_id ON owner(tax_id) WHERE tax_id IS NOT NULL;
CREATE TRIGGER trg_owner_touch BEFORE UPDATE ON owner FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- Broker
-- =====================================================================
CREATE TABLE broker (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL,
  creci       TEXT,
  email       TEXT,
  phone       TEXT,
  team        TEXT,
  active      BOOLEAN NOT NULL DEFAULT true,
  src_system  source_system NOT NULL DEFAULT 'mbras_internal',
  trust_tier  SMALLINT NOT NULL DEFAULT 2 CHECK (trust_tier BETWEEN 1 AND 6),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  version     INTEGER NOT NULL DEFAULT 1,
  record_state record_state NOT NULL DEFAULT 'active'
);
CREATE TRIGGER trg_broker_touch BEFORE UPDATE ON broker FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- Property (registro de inventário)
-- =====================================================================
CREATE TABLE property (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code            TEXT,
  unit_id         UUID NOT NULL REFERENCES unit(id) ON DELETE RESTRICT,
  building_id     UUID REFERENCES building(id) ON DELETE SET NULL,
  transaction_type transaction_type NOT NULL,
  property_status property_status NOT NULL DEFAULT 'draft',
  availability    availability,
  asking_price_amount    money_amount,
  asking_price_currency  currency DEFAULT 'BRL',
  min_accepted_price_amount   money_amount,     -- sensível
  min_accepted_price_currency currency DEFAULT 'BRL',
  rent_price_amount      money_amount,
  rent_price_currency    currency DEFAULT 'BRL',
  exclusive       BOOLEAN NOT NULL DEFAULT false,
  exclusivity_until DATE,
  headline        TEXT,
  summary         TEXT,
  primary_broker_id UUID REFERENCES broker(id) ON DELETE SET NULL,
  published       BOOLEAN NOT NULL DEFAULT false,
  last_price_change_at TIMESTAMPTZ,
  -- provenance
  src_system      source_system NOT NULL,
  src_record_id   TEXT,
  src_url         TEXT,
  trust_tier      SMALLINT NOT NULL CHECK (trust_tier BETWEEN 1 AND 6),
  ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ingested_by     TEXT,
  sync_batch_id   UUID,
  raw_payload_ref TEXT,
  -- audit
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      TEXT,
  updated_by      TEXT,
  version         INTEGER NOT NULL DEFAULT 1,
  record_state    record_state NOT NULL DEFAULT 'active',
  completeness_score SMALLINT CHECK (completeness_score BETWEEN 0 AND 100),
  data_quality    JSONB,
  UNIQUE (src_system, src_record_id)
);
CREATE INDEX idx_property_unit ON property(unit_id);
CREATE UNIQUE INDEX idx_property_code_unique ON property(code) WHERE code IS NOT NULL;
CREATE INDEX idx_property_status ON property(property_status);
CREATE INDEX idx_property_record_state ON property(record_state);
CREATE INDEX idx_property_txn ON property(transaction_type);
CREATE TRIGGER trg_property_touch BEFORE UPDATE ON property FOR EACH ROW EXECUTE FUNCTION touch_row();

-- Property.building_id, quando informado, precisa coincidir com o edifício da
-- Unit. Sem isso property_full/property_public (COALESCE) escolheriam um
-- edifício silenciosamente divergente.
CREATE OR REPLACE FUNCTION enforce_property_building_matches_unit() RETURNS trigger AS $$
DECLARE
  v_unit_building UUID;
BEGIN
  IF NEW.building_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT building_id INTO v_unit_building FROM unit WHERE id = NEW.unit_id;
  IF v_unit_building IS NOT NULL AND v_unit_building <> NEW.building_id THEN
    RAISE EXCEPTION 'property %: building_id % differs from unit.building_id %',
      NEW.id, NEW.building_id, v_unit_building
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_property_building_matches_unit
  BEFORE INSERT OR UPDATE OF building_id, unit_id ON property
  FOR EACH ROW EXECUTE FUNCTION enforce_property_building_matches_unit();

CREATE TABLE property_external_id (
  property_id   UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
  namespace     TEXT NOT NULL,
  key           TEXT NOT NULL,
  value         TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (property_id, namespace, key, value)
);
-- Um identificador externo aponta para um único imóvel. As três colunas são
-- NOT NULL, então o índice único cobre todas as linhas e também serve à busca.
CREATE UNIQUE INDEX uq_property_external_id_value ON property_external_id(namespace, key, value);

-- =====================================================================
-- PropertyIntelligence (1:1 com Property — camada premium)
-- =====================================================================
CREATE TABLE property_intelligence (
  property_id     UUID PRIMARY KEY REFERENCES property(id) ON DELETE CASCADE,
  ideal_buyer_profile TEXT,
  likely_objections  TEXT[] NOT NULL DEFAULT '{}',
  selling_arguments  TEXT[] NOT NULL DEFAULT '{}',
  privacy_level   TEXT,
  rarity_score    SMALLINT CHECK (rarity_score BETWEEN 0 AND 100),
  architecture_notes TEXT,
  view_quality    SMALLINT CHECK (view_quality BETWEEN 0 AND 100),
  natural_light   SMALLINT CHECK (natural_light BETWEEN 0 AND 100),
  noise_level     SMALLINT CHECK (noise_level BETWEEN 0 AND 100),
  liquidity_score SMALLINT CHECK (liquidity_score BETWEEN 0 AND 100),
  match_score     SMALLINT CHECK (match_score BETWEEN 0 AND 100),
  defensible_price_amount   money_amount,
  defensible_price_currency currency DEFAULT 'BRL',
  off_market_potential SMALLINT CHECK (off_market_potential BETWEEN 0 AND 100),
  demand_notes    TEXT,
  last_computed_at TIMESTAMPTZ,
  computed_by     computed_by,
  confidence      SMALLINT CHECK (confidence BETWEEN 0 AND 100)
);

-- =====================================================================
-- Vínculos N:N
-- =====================================================================
CREATE TABLE property_owners (
  property_id   UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
  owner_id      UUID NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  ownership_pct NUMERIC CHECK (ownership_pct BETWEEN 0 AND 100),
  owner_role    owner_role NOT NULL DEFAULT 'owner',
  is_primary    BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (property_id, owner_id)
);

CREATE TABLE party (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID REFERENCES tenant(id) ON DELETE SET NULL,
  party_type      party_type NOT NULL,
  name            TEXT NOT NULL,
  legal_name      TEXT,
  tax_id          TEXT,
  email           TEXT,
  phone           TEXT,
  whatsapp        TEXT,
  addr_street     TEXT,
  addr_number     TEXT,
  addr_complement TEXT,
  addr_neighborhood_id UUID REFERENCES geography(id) ON DELETE SET NULL,
  addr_neighborhood_raw TEXT,
  addr_city       TEXT,
  addr_state      CHAR(2),
  addr_postal_code TEXT,
  addr_country    CHAR(2) DEFAULT 'BR',
  addr_latitude   DOUBLE PRECISION CHECK (addr_latitude BETWEEN -90 AND 90),
  addr_longitude  DOUBLE PRECISION CHECK (addr_longitude BETWEEN -180 AND 180),
  addr_geo_precision geo_precision,
  addr_formatted  TEXT,
  -- Migrados de owner (v0.1.0) para que Owner -> Party não perca consentimento.
  preferred_contact TEXT,
  marketing_consent BOOLEAN NOT NULL DEFAULT false,
  notes           TEXT,
  legal_basis     TEXT,
  processing_purpose TEXT,
  -- retention_policy é criada antes de party, então a FK é real (sem ciclo).
  retention_policy_id UUID REFERENCES retention_policy(id) ON DELETE SET NULL,
  data_subject_request_ids UUID[] NOT NULL DEFAULT '{}',
  src_system      source_system NOT NULL,
  src_record_id   TEXT,
  trust_tier      SMALLINT NOT NULL CHECK (trust_tier BETWEEN 1 AND 6),
  ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ingested_by     TEXT,
  sync_batch_id   UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      TEXT,
  updated_by      TEXT,
  version         INTEGER NOT NULL DEFAULT 1,
  record_state    record_state NOT NULL DEFAULT 'active'
);
CREATE INDEX idx_party_tax_id ON party(tax_id) WHERE tax_id IS NOT NULL;
CREATE INDEX idx_party_tenant ON party(tenant_id);
CREATE INDEX idx_party_retention_policy ON party(retention_policy_id) WHERE retention_policy_id IS NOT NULL;
CREATE TRIGGER trg_party_touch BEFORE UPDATE ON party FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE ownership (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  party_id      UUID NOT NULL REFERENCES party(id) ON DELETE CASCADE,
  unit_id       UUID REFERENCES unit(id) ON DELETE CASCADE,
  property_id   UUID REFERENCES property(id) ON DELETE CASCADE,
  ownership_pct NUMERIC CHECK (ownership_pct BETWEEN 0 AND 100),
  owner_role    owner_role NOT NULL DEFAULT 'owner',
  is_primary    BOOLEAN NOT NULL DEFAULT false,
  starts_at     DATE,
  ends_at       DATE,
  src_system    source_system NOT NULL,
  src_record_id TEXT,
  trust_tier    SMALLINT NOT NULL CHECK (trust_tier BETWEEN 1 AND 6),
  ingested_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  version       INTEGER NOT NULL DEFAULT 1,
  record_state  record_state NOT NULL DEFAULT 'active',
  -- XOR: a titularidade recai sobre a unidade física OU sobre o ciclo
  -- comercial, nunca sobre ambos. Vincular os dois torna ambígua a soma
  -- de participação e duplica a mesma titularidade em dois eixos.
  -- Espelhado no oneOf do JSON Schema e no .refine() do Zod.
  CHECK (num_nonnulls(unit_id, property_id) = 1),
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at >= starts_at)
);
-- A soma de participação vigente por recurso não pode exceder 100%. Um CHECK
-- de tabela não alcança outras linhas, então a regra vive em trigger.
-- Ficam fora da soma: linhas com ownership_pct NULL (participação não
-- declarada) e vínculos encerrados (ends_at < CURRENT_DATE), que permanecem
-- como histórico de titularidade sem bloquear o titular atual.
CREATE OR REPLACE FUNCTION enforce_ownership_total() RETURNS trigger AS $$
DECLARE
  total NUMERIC;
BEGIN
  SELECT COALESCE(SUM(o.ownership_pct), 0) INTO total
  FROM ownership o
  WHERE o.record_state = 'active'
    AND o.ownership_pct IS NOT NULL
    AND o.owner_role = 'owner'
    AND (o.ends_at IS NULL OR o.ends_at >= CURRENT_DATE)
    AND (
      (NEW.unit_id     IS NOT NULL AND o.unit_id     = NEW.unit_id) OR
      (NEW.property_id IS NOT NULL AND o.property_id = NEW.property_id)
    );

  IF total > 100 THEN
    RAISE EXCEPTION
      'aggregate ownership for this resource would reach % percent, exceeding 100',
      total
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER trg_ownership_total
  AFTER INSERT OR UPDATE ON ownership
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_ownership_total();

CREATE INDEX idx_ownership_party ON ownership(party_id);
CREATE INDEX idx_ownership_unit ON ownership(unit_id);
CREATE INDEX idx_ownership_property ON ownership(property_id);
CREATE TRIGGER trg_ownership_touch BEFORE UPDATE ON ownership FOR EACH ROW EXECUTE FUNCTION touch_row();

-- ---------------------------------------------------------------------
-- Migração Owner -> Party / Ownership (v0.1.0 -> v0.2)
--
-- owner e property_owners permanecem (compatibilidade v0.1.0; nenhuma tabela
-- é removida). As duas views abaixo projetam o modelo antigo no formato v0.2
-- sem cópia, e são a base da migração física:
--
--   owner_as_party                 owner           -> party (todos os campos,
--                                  inclusive preferred_contact,
--                                  marketing_consent e notes)
--   property_owners_as_ownership   property_owners -> ownership (eixo property)
--
-- Migração física (uma vez, numa transação, depois de aplicar este DDL;
-- :tenant_id é o tenant controlador da instância):
--
--   INSERT INTO party (id, tenant_id, party_type, name, legal_name, tax_id,
--     email, phone, whatsapp, addr_street, addr_number, addr_complement,
--     addr_neighborhood_id, addr_neighborhood_raw, addr_city, addr_state,
--     addr_postal_code, addr_country, addr_latitude, addr_longitude,
--     addr_geo_precision, addr_formatted, preferred_contact,
--     marketing_consent, notes, src_system, src_record_id, trust_tier,
--     ingested_at, ingested_by, sync_batch_id, created_at, updated_at,
--     created_by, updated_by, version, record_state)
--   SELECT id, :tenant_id, party_type, name, legal_name, tax_id, email, phone,
--     whatsapp, addr_street, addr_number, addr_complement,
--     addr_neighborhood_id, addr_neighborhood_raw, addr_city, addr_state,
--     addr_postal_code, addr_country, addr_latitude, addr_longitude,
--     addr_geo_precision, addr_formatted, preferred_contact,
--     marketing_consent, notes, src_system, src_record_id, trust_tier,
--     ingested_at, ingested_by, sync_batch_id, created_at, updated_at,
--     created_by, updated_by, version, record_state
--   FROM owner_as_party
--   ON CONFLICT (id) DO NOTHING;
--
--   INSERT INTO ownership (party_id, property_id, ownership_pct, owner_role,
--     is_primary, src_system, src_record_id, trust_tier)
--   SELECT party_id, property_id, ownership_pct, owner_role, is_primary,
--     src_system, src_record_id, trust_tier
--   FROM property_owners_as_ownership;
--
-- O id de owner é preservado como id de party, então document.owner_id e
-- PropertyOwnerLink.owner_id continuam resolvendo para o mesmo titular.
-- addr_neighborhood_id aponta para geography em owner e em party (mesmo alvo).
-- Verificação de ida e volta: para todo owner o,
--   (SELECT count(*) FROM party p WHERE p.id = o.id) = 1, e os campos de
--   owner_as_party coincidem com party campo a campo (EXCEPT vazio).
-- ---------------------------------------------------------------------
CREATE VIEW owner_as_party AS
SELECT
  o.id,
  o.owner_type::text::party_type AS party_type,
  o.name,
  o.legal_name,
  o.tax_id,
  o.email,
  o.phone,
  o.whatsapp,
  o.addr_street,
  o.addr_number,
  o.addr_complement,
  o.addr_neighborhood_id,
  o.addr_neighborhood_raw,
  o.addr_city,
  o.addr_state,
  o.addr_postal_code,
  o.addr_country,
  o.addr_latitude,
  o.addr_longitude,
  o.addr_geo_precision,
  o.addr_formatted,
  o.preferred_contact,
  o.marketing_consent,
  o.notes,
  o.src_system,
  o.src_record_id,
  o.trust_tier,
  o.ingested_at,
  o.ingested_by,
  o.sync_batch_id,
  o.created_at,
  o.updated_at,
  o.created_by,
  o.updated_by,
  o.version,
  o.record_state
FROM owner o;

CREATE VIEW property_owners_as_ownership AS
SELECT
  po.owner_id      AS party_id,
  po.property_id,
  po.ownership_pct,
  po.owner_role,
  po.is_primary,
  o.src_system,
  o.src_record_id,
  o.trust_tier
FROM property_owners po
JOIN owner o ON o.id = po.owner_id;

COMMENT ON VIEW owner_as_party IS
  'Compatibilidade v0.1.0 -> v0.2: owner projetado como party (sem tenant_id; a migração atribui o tenant controlador).';
COMMENT ON VIEW property_owners_as_ownership IS
  'Compatibilidade v0.1.0 -> v0.2: property_owners projetado como ownership no eixo property (XOR com unit_id).';

CREATE TABLE property_brokers (
  property_id  UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
  broker_id    UUID NOT NULL REFERENCES broker(id) ON DELETE CASCADE,
  broker_role  broker_role NOT NULL DEFAULT 'listing',
  is_primary   BOOLEAN NOT NULL DEFAULT false,
  assigned_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (property_id, broker_id)
);

-- =====================================================================
-- PublicationChannel + Listing
-- =====================================================================
CREATE TABLE publication_channel (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key          TEXT NOT NULL UNIQUE,      -- website_mbras, zap, vivareal, olx, broker_net, offmarket_pdf, meta_ads
  name         TEXT NOT NULL,
  channel_type channel_type NOT NULL,
  config       JSONB,
  active       BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE listing (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id     UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
  channel_id      UUID NOT NULL REFERENCES publication_channel(id) ON DELETE RESTRICT,
  locale          TEXT NOT NULL DEFAULT 'pt-BR',
  transaction_type transaction_type NOT NULL,
  title_public    TEXT,
  title_internal  TEXT,
  description_public  TEXT,
  description_internal TEXT,
  price_display   price_display NOT NULL DEFAULT 'visible',
  display_price_amount   money_amount,
  display_price_currency currency DEFAULT 'BRL',
  address_display address_display NOT NULL DEFAULT 'full',
  media_selection UUID[] NOT NULL DEFAULT '{}',
  listing_status  listing_status NOT NULL DEFAULT 'draft',
  exposure_level  exposure_level,
  published_at    TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ,
  external_listing_id TEXT,
  external_url    TEXT,
  src_system      source_system NOT NULL DEFAULT 'mbras_internal',
  trust_tier      SMALLINT NOT NULL DEFAULT 2 CHECK (trust_tier BETWEEN 1 AND 6),
  ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1,
  record_state    record_state NOT NULL DEFAULT 'active',
  UNIQUE (property_id, channel_id, locale)
);
CREATE INDEX idx_listing_property ON listing(property_id);
CREATE INDEX idx_listing_channel ON listing(channel_id);
CREATE INDEX idx_listing_status ON listing(listing_status);
CREATE INDEX idx_listing_property_public_latest
  ON listing(property_id, updated_at DESC, id DESC)
  WHERE exposure_level = 'public'
    AND listing_status = 'published'
    AND record_state = 'active';
CREATE TRIGGER trg_listing_touch BEFORE UPDATE ON listing FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- MediaAsset
-- =====================================================================
CREATE TABLE media_asset (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope        media_scope NOT NULL,
  building_id  UUID REFERENCES building(id) ON DELETE CASCADE,
  unit_id      UUID REFERENCES unit(id) ON DELETE CASCADE,
  property_id  UUID REFERENCES property(id) ON DELETE CASCADE,
  listing_id   UUID REFERENCES listing(id) ON DELETE CASCADE,
  media_type   media_type NOT NULL,
  media_role   media_role NOT NULL DEFAULT 'gallery',
  url          TEXT NOT NULL,
  storage_key  TEXT,
  width        INTEGER,
  height       INTEGER,
  duration_s   INTEGER,
  order_index  INTEGER,
  caption      TEXT,
  media_rights media_rights DEFAULT 'owned',
  visibility   exposure_level DEFAULT 'public',
  is_cover     BOOLEAN NOT NULL DEFAULT false,
  checksum     TEXT,                      -- hash criptográfico do arquivo (dedupe exato)
  -- hash perceptual de 64 bits (dedupe visual); mesmo pattern do contrato
  perceptual_hash TEXT CHECK (perceptual_hash ~ '^[0-9a-f]{16}$'),
  ai_tags      TEXT[] NOT NULL DEFAULT '{}',
  src_system   source_system NOT NULL DEFAULT 'mbras_internal',
  trust_tier   SMALLINT NOT NULL DEFAULT 2 CHECK (trust_tier BETWEEN 1 AND 6),
  ingested_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  version      INTEGER NOT NULL DEFAULT 1,
  record_state record_state NOT NULL DEFAULT 'active',
  -- Cada escopo exige o seu próprio vínculo. Mídia de listing precisa de
  -- listing_id real: sem ele não é possível representar ordenação por
  -- portal, direitos por canal ou seleção específica do anúncio.
  CHECK (
    (scope = 'building' AND building_id IS NOT NULL) OR
    (scope = 'unit'     AND unit_id     IS NOT NULL) OR
    (scope = 'property' AND property_id IS NOT NULL) OR
    (scope = 'listing'  AND listing_id  IS NOT NULL)
  )
);
CREATE INDEX idx_media_building ON media_asset(building_id);
CREATE INDEX idx_media_unit ON media_asset(unit_id);
CREATE INDEX idx_media_property ON media_asset(property_id);
CREATE INDEX idx_media_listing ON media_asset(listing_id);
CREATE INDEX idx_media_checksum ON media_asset(checksum) WHERE checksum IS NOT NULL;
CREATE INDEX idx_media_perceptual_hash ON media_asset(perceptual_hash) WHERE perceptual_hash IS NOT NULL;
CREATE TRIGGER trg_media_touch BEFORE UPDATE ON media_asset FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- Document
-- =====================================================================
CREATE TABLE document (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id   UUID REFERENCES property(id) ON DELETE CASCADE,
  unit_id       UUID REFERENCES unit(id) ON DELETE CASCADE,
  owner_id      UUID REFERENCES owner(id) ON DELETE CASCADE,
  document_type document_type NOT NULL,
  title         TEXT,
  url           TEXT,
  storage_key   TEXT,
  confidentiality confidentiality NOT NULL DEFAULT 'sensitive',
  valid_until   DATE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  version       INTEGER NOT NULL DEFAULT 1,
  -- Documento órfão (sem imóvel, unidade ou titular) não tem dono para
  -- política de exposição nem para eliminação LGPD.
  CONSTRAINT document_has_subject CHECK (num_nonnulls(property_id, unit_id, owner_id) >= 1)
);
CREATE TRIGGER trg_document_touch BEFORE UPDATE ON document FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- ExposureRule
-- =====================================================================
CREATE TABLE exposure_rule (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id     UUID REFERENCES property(id) ON DELETE CASCADE,  -- NULL = regra default por nível
  exposure_level  exposure_level NOT NULL,
  field_visibility JSONB NOT NULL DEFAULT '{}',  -- { "address.number": "director", "owner": "broker" }
  allowed_channels TEXT[] NOT NULL DEFAULT '{}',
  price_display   price_display,
  address_display address_display,
  requires_approval BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX idx_exposure_property ON exposure_rule(property_id);

CREATE TABLE exposure_policy (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID REFERENCES tenant(id) ON DELETE SET NULL,
  resource_type   policy_resource_type NOT NULL,
  resource_id     UUID,
  exposure_level  exposure_level NOT NULL,
  rules           JSONB NOT NULL DEFAULT '[]',
  requires_approval_for policy_action[] NOT NULL DEFAULT '{}',
  allowed_channels TEXT[] NOT NULL DEFAULT '{}',
  default_decision policy_decision NOT NULL DEFAULT 'deny',
  audit_sensitive_reads BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX idx_exposure_policy_resource ON exposure_policy(resource_type, resource_id);
CREATE INDEX idx_exposure_policy_tenant ON exposure_policy(tenant_id);
CREATE TRIGGER trg_exposure_policy_touch BEFORE UPDATE ON exposure_policy FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- LeadInterest · Visit · Offer (eventos comerciais)
-- =====================================================================
CREATE TABLE lead_interest (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id   UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
  contact_name  TEXT,
  contact_email TEXT,
  contact_phone TEXT,
  lead_stage    lead_stage NOT NULL DEFAULT 'new',
  score         SMALLINT CHECK (score BETWEEN 0 AND 100),
  match_score   SMALLINT CHECK (match_score BETWEEN 0 AND 100),
  source        source_system,
  crm_external_id TEXT,
  notes         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_lead_property ON lead_interest(property_id);

CREATE TABLE visit (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id   UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
  lead_ref      TEXT,
  broker_id     UUID REFERENCES broker(id) ON DELETE SET NULL,
  scheduled_at  TIMESTAMPTZ,
  visit_status  visit_status NOT NULL DEFAULT 'scheduled',
  feedback      TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE offer (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id   UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
  buyer_ref     TEXT,
  amount        money_amount,
  currency      currency DEFAULT 'BRL',
  offer_status  offer_status NOT NULL DEFAULT 'submitted',
  conditions    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at    TIMESTAMPTZ
);

CREATE TABLE data_subject_request (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  -- A eliminação física do titular anula party_id; subject_ref_hash (mesmo
  -- esquema de sharing_event.subject_ref_hash) preserva a prova do pedido.
  party_id      UUID REFERENCES party(id) ON DELETE SET NULL,
  subject_ref_hash TEXT CHECK (subject_ref_hash <> ''),
  request_type  dsar_request_type NOT NULL,
  status        dsar_status NOT NULL DEFAULT 'received',
  requested_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  due_at        TIMESTAMPTZ NOT NULL,
  fulfilled_at  TIMESTAMPTZ,
  legal_basis   TEXT,
  processing_purpose TEXT,
  audit_log_ref TEXT,
  resolution_action retention_action,
  affected_record_ids UUID[] NOT NULL DEFAULT '{}',
  notes         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  version       INTEGER NOT NULL DEFAULT 1,
  -- Prazo nunca antecede o pedido; atendimento exige carimbo (espelhado no
  -- allOf do JSON Schema e no .refine() do Zod).
  CHECK (due_at >= requested_at),
  CHECK (status <> 'fulfilled' OR fulfilled_at IS NOT NULL),
  -- O pedido nunca perde o vínculo com o titular: sem party_id (inclusive
  -- depois do ON DELETE SET NULL) o subject_ref_hash tem de estar presente.
  -- Apagar o titular de um DSAR sem hash falha até o hash ser gravado.
  CONSTRAINT data_subject_request_subject_link_check
    CHECK (party_id IS NOT NULL OR subject_ref_hash IS NOT NULL)
);
CREATE INDEX idx_dsr_tenant ON data_subject_request(tenant_id);
CREATE INDEX idx_dsr_party ON data_subject_request(party_id);
CREATE INDEX idx_dsr_subject ON data_subject_request(tenant_id, subject_ref_hash) WHERE subject_ref_hash IS NOT NULL;
CREATE INDEX idx_dsr_status ON data_subject_request(status);
CREATE TRIGGER trg_dsr_touch BEFORE UPDATE ON data_subject_request FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE import_source (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL,
  source_system source_system NOT NULL,
  source_type   import_source_type NOT NULL,
  auth_type     TEXT,
  base_url      TEXT,
  active        BOOLEAN NOT NULL DEFAULT true,
  last_sync_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  version       INTEGER NOT NULL DEFAULT 1
);
CREATE TRIGGER trg_import_source_touch BEFORE UPDATE ON import_source FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE import_batch (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id     UUID NOT NULL REFERENCES import_source(id) ON DELETE CASCADE,
  status        import_batch_status NOT NULL DEFAULT 'draft',
  file_name     TEXT,
  sync_batch_id UUID,
  total_rows    INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  valid_rows    INTEGER NOT NULL DEFAULT 0 CHECK (valid_rows >= 0),
  invalid_rows  INTEGER NOT NULL DEFAULT 0 CHECK (invalid_rows >= 0),
  duplicates_found INTEGER NOT NULL DEFAULT 0 CHECK (duplicates_found >= 0),
  conflicts_found INTEGER NOT NULL DEFAULT 0 CHECK (conflicts_found >= 0),
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  report_url    TEXT,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_import_batch_source ON import_batch(source_id);
CREATE INDEX idx_import_batch_sync ON import_batch(sync_batch_id);

CREATE TABLE import_mapping (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id     UUID NOT NULL REFERENCES import_source(id) ON DELETE CASCADE,
  external_field TEXT NOT NULL,
  pibras_field  TEXT NOT NULL,
  transform_rule TEXT,
  required      BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  version       INTEGER NOT NULL DEFAULT 1,
  UNIQUE (source_id, external_field, pibras_field)
);
CREATE INDEX idx_import_mapping_source ON import_mapping(source_id);
CREATE TRIGGER trg_import_mapping_touch BEFORE UPDATE ON import_mapping FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- Governanca operacional de privacidade (LGPD / integracoes Hub-and-Spoke)
-- Estas tabelas registram fundamento, autorizacao e prova de compartilhamento.
-- O ledger guarda somente metadados; payloads e valores pessoais nao pertencem aqui.
-- =====================================================================
--
-- Modelo canônico = JSON Schema (schema/mbras.schema.json). Colunas têm o
-- mesmo nome dos campos do contrato; NOT NULL sem DEFAULT só existe para
-- campos obrigatórios no contrato, de modo que todo payload válido da API é
-- persistível. Colunas exclusivas do DDL (version, normalizações) aparecem
-- no contrato como campos opcionais ou são puramente de armazenamento.
-- Reconciliação v0.2.0 (nomes antigos -> contrato): purpose_id ->
-- processing_purpose_id; valid_until -> expires_at (assessment);
-- effective_from/until -> valid_from/until (partner); request_id ->
-- data_subject_request_id; field_paths -> shared_fields; suppression_checked
-- -> suppression_applied; origin_evidence_ref -> evidence_ref; wave_size ->
-- record_count; allowlist_version_id -> (field_allowlist_id,
-- field_allowlist_version).
-- =====================================================================
CREATE TABLE processing_purpose (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  code            TEXT NOT NULL CHECK (code <> ''),
  name            TEXT NOT NULL CHECK (name <> ''),
  description     TEXT NOT NULL CHECK (description <> ''),
  data_categories TEXT[] NOT NULL CHECK (cardinality(data_categories) > 0),
  retention_policy_id UUID REFERENCES retention_policy(id) ON DELETE SET NULL,
  owner_role      TEXT NOT NULL CHECK (owner_role <> ''),
  owner_user_id   UUID REFERENCES "user"(id) ON DELETE SET NULL,
  compatible_with_original_purpose BOOLEAN NOT NULL DEFAULT false,
  active          BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, code)
);
CREATE INDEX idx_processing_purpose_tenant ON processing_purpose(tenant_id) WHERE active;
CREATE TRIGGER trg_processing_purpose_touch BEFORE UPDATE ON processing_purpose FOR EACH ROW EXECUTE FUNCTION touch_row();

-- assessed_by é o responsável normativo (usuário, papel ou e-mail funcional);
-- approved_by é segunda assinatura opcional.
CREATE TABLE legal_basis_assessment (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  processing_purpose_id UUID NOT NULL REFERENCES processing_purpose(id) ON DELETE RESTRICT,
  legal_basis     legal_basis_type NOT NULL,
  status          assessment_status NOT NULL DEFAULT 'draft',
  rationale       TEXT NOT NULL CHECK (rationale <> ''),
  safeguards      TEXT[] NOT NULL DEFAULT '{}',
  evidence_ref    TEXT,
  balancing_test_ref TEXT CHECK (balancing_test_ref <> ''),
  transparency_notice_ref TEXT,
  assessed_by     TEXT NOT NULL CHECK (assessed_by <> ''),
  approved_by     TEXT,
  assessed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ,
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1,
  CHECK (expires_at IS NULL OR expires_at > assessed_at),
  CHECK (revoked_at IS NULL OR status = 'revoked'),
  CHECK (legal_basis <> 'legitimate_interest' OR balancing_test_ref IS NOT NULL)
);
CREATE INDEX idx_legal_basis_purpose_status ON legal_basis_assessment(processing_purpose_id, status);
CREATE INDEX idx_legal_basis_validity ON legal_basis_assessment(expires_at) WHERE status = 'approved';
CREATE TRIGGER trg_legal_basis_assessment_touch BEFORE UPDATE ON legal_basis_assessment FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE partner_relationship (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  partner_organization_id UUID NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
  role            partner_role NOT NULL,
  contract_ref    TEXT NOT NULL CHECK (contract_ref <> ''),
  dpa_ref         TEXT NOT NULL CHECK (dpa_ref <> ''),
  valid_from      DATE NOT NULL,
  valid_until     DATE,
  active          BOOLEAN NOT NULL DEFAULT true,
  dsar_contact_ref TEXT NOT NULL CHECK (dsar_contact_ref <> ''),
  retention_period_days INTEGER CHECK (retention_period_days >= 0),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1,
  CHECK (valid_until IS NULL OR valid_until >= valid_from),
  UNIQUE (tenant_id, partner_organization_id, role, valid_from)
);
CREATE INDEX idx_partner_relationship_active ON partner_relationship(tenant_id, partner_organization_id) WHERE active;
CREATE TRIGGER trg_partner_relationship_touch BEFORE UPDATE ON partner_relationship FOR EACH ROW EXECUTE FUNCTION touch_row();

-- FieldAllowlist do contrato = uma linha de field_allowlist (id lógico,
-- parceiro, finalidade) + uma linha de field_allowlist_version (version ->
-- version_number, allowed_fields, status, aprovação, vigência). Detalhe por
-- campo (FieldAllowlist.items) vive em field_allowlist_item. A view
-- field_allowlist_contract devolve exatamente o formato do contrato.
CREATE TABLE field_allowlist (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Opcional no contrato: derivado do partner_relationship pelo trigger abaixo.
  tenant_id       UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  partner_relationship_id UUID NOT NULL REFERENCES partner_relationship(id) ON DELETE CASCADE,
  processing_purpose_id UUID NOT NULL REFERENCES processing_purpose(id) ON DELETE RESTRICT,
  name            TEXT NOT NULL DEFAULT 'default' CHECK (name <> ''),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (partner_relationship_id, processing_purpose_id, name)
);

CREATE OR REPLACE FUNCTION enforce_field_allowlist_tenant() RETURNS trigger AS $$
DECLARE
  v_partner_tenant UUID;
  v_purpose_tenant UUID;
BEGIN
  SELECT tenant_id INTO v_partner_tenant FROM partner_relationship WHERE id = NEW.partner_relationship_id;
  SELECT tenant_id INTO v_purpose_tenant FROM processing_purpose WHERE id = NEW.processing_purpose_id;
  NEW.tenant_id := COALESCE(NEW.tenant_id, v_partner_tenant);
  IF NEW.tenant_id IS DISTINCT FROM v_partner_tenant
     OR NEW.tenant_id IS DISTINCT FROM v_purpose_tenant THEN
    RAISE EXCEPTION 'field_allowlist %: tenant % does not match partner_relationship (%) and processing_purpose (%)',
      NEW.id, NEW.tenant_id, v_partner_tenant, v_purpose_tenant
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_field_allowlist_tenant
  BEFORE INSERT OR UPDATE ON field_allowlist
  FOR EACH ROW EXECUTE FUNCTION enforce_field_allowlist_tenant();

CREATE TABLE field_allowlist_version (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  allowlist_id    UUID NOT NULL REFERENCES field_allowlist(id) ON DELETE CASCADE,
  version_number  INTEGER NOT NULL CHECK (version_number > 0),
  status          allowlist_status NOT NULL DEFAULT 'draft',
  allowed_fields  TEXT[] NOT NULL CHECK (
    cardinality(allowed_fields) > 0
    AND array_position(allowed_fields, ''::text) IS NULL
    AND array_position(allowed_fields, NULL::text) IS NULL
  ),
  -- Quando presente, todo sharing_event desta versão precisa citar a mesma avaliação.
  legal_basis_assessment_id UUID REFERENCES legal_basis_assessment(id) ON DELETE RESTRICT,
  approved_by     TEXT,
  approved_at     TIMESTAMPTZ,
  effective_from  TIMESTAMPTZ NOT NULL,
  effective_until TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status <> 'active' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK (effective_until IS NULL OR effective_until > effective_from),
  UNIQUE (allowlist_id, version_number)
);
CREATE UNIQUE INDEX uq_field_allowlist_one_active ON field_allowlist_version(allowlist_id) WHERE status = 'active';
CREATE INDEX idx_field_allowlist_version_basis ON field_allowlist_version(legal_basis_assessment_id);
CREATE TRIGGER trg_field_allowlist_version_touch BEFORE UPDATE ON field_allowlist_version FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE field_allowlist_item (
  allowlist_version_id UUID NOT NULL REFERENCES field_allowlist_version(id) ON DELETE CASCADE,
  field_path      TEXT NOT NULL CHECK (field_path <> ''),
  required        BOOLEAN NOT NULL DEFAULT false,
  transformation  allowlist_transformation,
  justification   TEXT,
  PRIMARY KEY (allowlist_version_id, field_path)
);

-- Cada item detalha um campo que a versão já autoriza.
CREATE OR REPLACE FUNCTION enforce_field_allowlist_item_scope() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM field_allowlist_version v
    WHERE v.id = NEW.allowlist_version_id
      AND NEW.field_path = ANY (v.allowed_fields)
  ) THEN
    RAISE EXCEPTION 'field_allowlist_item: field_path % is not in allowed_fields of version %',
      NEW.field_path, NEW.allowlist_version_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_field_allowlist_item_scope
  BEFORE INSERT OR UPDATE ON field_allowlist_item
  FOR EACH ROW EXECUTE FUNCTION enforce_field_allowlist_item_scope();

CREATE VIEW field_allowlist_contract AS
SELECT
  a.id,
  a.tenant_id,
  a.partner_relationship_id,
  a.processing_purpose_id,
  a.name,
  v.legal_basis_assessment_id,
  v.version_number AS version,
  v.allowed_fields,
  v.status,
  v.approved_by,
  v.approved_at,
  v.effective_from,
  v.effective_until,
  v.created_at,
  v.updated_at
FROM field_allowlist a
JOIN field_allowlist_version v ON v.allowlist_id = a.id;

COMMENT ON VIEW field_allowlist_contract IS
  'Tradução explícita DDL -> contrato: uma linha por versão, no formato de FieldAllowlist (items em field_allowlist_item).';

-- Ledger append-only sem payload: referências, campos e digest técnico.
CREATE TABLE sharing_event (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenant(id) ON DELETE RESTRICT,
  partner_relationship_id UUID NOT NULL REFERENCES partner_relationship(id) ON DELETE RESTRICT,
  processing_purpose_id UUID NOT NULL REFERENCES processing_purpose(id) ON DELETE RESTRICT,
  legal_basis_assessment_id UUID NOT NULL REFERENCES legal_basis_assessment(id) ON DELETE RESTRICT,
  field_allowlist_id UUID NOT NULL REFERENCES field_allowlist(id) ON DELETE RESTRICT,
  field_allowlist_version INTEGER NOT NULL CHECK (field_allowlist_version > 0),
  shared_fields   TEXT[] NOT NULL CHECK (
    cardinality(shared_fields) > 0
    AND array_position(shared_fields, ''::text) IS NULL
    AND array_position(shared_fields, NULL::text) IS NULL
  ),
  record_count    INTEGER NOT NULL CHECK (record_count >= 0),
  -- sha256: + 4..64 hex minúsculos (mesmo pattern do contrato).
  payload_digest  TEXT NOT NULL CHECK (payload_digest ~ '^sha256:[0-9a-f]{4,64}$'),
  status          sharing_event_status NOT NULL,
  direction       sharing_direction NOT NULL DEFAULT 'hub_to_spoke',
  subject_ref_hash TEXT CHECK (subject_ref_hash <> ''),
  correlation_id  TEXT NOT NULL CHECK (correlation_id <> ''),
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  failure_code    TEXT,
  CHECK (status <> 'failed' OR failure_code IS NOT NULL),
  -- Idempotência: reenvio com o mesmo correlation_id -> 409 na API.
  UNIQUE (tenant_id, correlation_id),
  FOREIGN KEY (field_allowlist_id, field_allowlist_version)
    REFERENCES field_allowlist_version(allowlist_id, version_number) ON DELETE RESTRICT
);
CREATE INDEX idx_sharing_event_subject ON sharing_event(tenant_id, subject_ref_hash, occurred_at DESC) WHERE subject_ref_hash IS NOT NULL;
CREATE INDEX idx_sharing_event_partner ON sharing_event(partner_relationship_id, occurred_at DESC);
CREATE INDEX idx_sharing_event_purpose ON sharing_event(processing_purpose_id, occurred_at DESC);

-- Guarda genérica de trilhas append-only: usada por linha (UPDATE/DELETE) e
-- por comando (TRUNCATE, que não dispara gatilhos de linha). Também protege
-- audit_log, price_history e status_history (ver "Trilhas de histórico").
CREATE OR REPLACE FUNCTION reject_append_only_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; % is not permitted', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_sharing_event_append_only BEFORE UPDATE OR DELETE ON sharing_event FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
CREATE TRIGGER trg_sharing_event_no_truncate BEFORE TRUNCATE ON sharing_event FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();

-- Default-deny no banco: o ledger só aceita eventos com lastro.
--   * sempre: parceiro, finalidade, avaliação e allowlist pertencem ao mesmo
--     tenant do evento; a avaliação é da mesma finalidade; a allowlist é do
--     mesmo parceiro e finalidade; se a versão cita uma avaliação, o evento
--     cita a mesma;
--   * eventos que afirmam compartilhamento (authorized, delivered, failed):
--     versão active e vigente em occurred_at; parceiro ativo e vigente;
--     avaliação approved e não expirada; shared_fields ⊆ allowed_fields e,
--     quando houver itens registrados, shared_fields ⊆ field_allowlist_item.
--   * blocked registra uma negativa e por isso dispensa a segunda parte.
CREATE OR REPLACE FUNCTION enforce_sharing_event_governance() RETURNS trigger AS $$
DECLARE
  v_partner partner_relationship%ROWTYPE;
  v_purpose processing_purpose%ROWTYPE;
  v_basis   legal_basis_assessment%ROWTYPE;
  v_list    field_allowlist%ROWTYPE;
  v_version field_allowlist_version%ROWTYPE;
  v_outside TEXT[];
BEGIN
  SELECT * INTO v_partner FROM partner_relationship WHERE id = NEW.partner_relationship_id;
  SELECT * INTO v_purpose FROM processing_purpose WHERE id = NEW.processing_purpose_id;
  SELECT * INTO v_basis FROM legal_basis_assessment WHERE id = NEW.legal_basis_assessment_id;
  SELECT * INTO v_list FROM field_allowlist WHERE id = NEW.field_allowlist_id;
  SELECT * INTO v_version FROM field_allowlist_version
   WHERE allowlist_id = NEW.field_allowlist_id AND version_number = NEW.field_allowlist_version;

  IF v_partner.id IS NULL OR v_purpose.id IS NULL OR v_basis.id IS NULL
     OR v_list.id IS NULL OR v_version.id IS NULL THEN
    RAISE EXCEPTION 'sharing_event %: unknown partner, purpose, assessment or allowlist version', NEW.correlation_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_partner.tenant_id <> NEW.tenant_id OR v_purpose.tenant_id <> NEW.tenant_id
     OR v_basis.tenant_id <> NEW.tenant_id OR v_list.tenant_id <> NEW.tenant_id THEN
    RAISE EXCEPTION 'sharing_event %: tenant mismatch between event and its governance references', NEW.correlation_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_basis.processing_purpose_id <> NEW.processing_purpose_id THEN
    RAISE EXCEPTION 'sharing_event %: legal_basis_assessment belongs to another processing_purpose', NEW.correlation_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_list.partner_relationship_id <> NEW.partner_relationship_id
     OR v_list.processing_purpose_id <> NEW.processing_purpose_id THEN
    RAISE EXCEPTION 'sharing_event %: field_allowlist belongs to another partner or purpose', NEW.correlation_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_version.legal_basis_assessment_id IS NOT NULL
     AND v_version.legal_basis_assessment_id <> NEW.legal_basis_assessment_id THEN
    RAISE EXCEPTION 'sharing_event %: allowlist version is bound to another legal_basis_assessment', NEW.correlation_id
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status = 'blocked' THEN
    RETURN NEW;
  END IF;

  IF v_version.status <> 'active'
     OR v_version.effective_from > NEW.occurred_at
     OR (v_version.effective_until IS NOT NULL AND v_version.effective_until <= NEW.occurred_at) THEN
    RAISE EXCEPTION 'sharing_event %: allowlist version % is not active and in force at %',
      NEW.correlation_id, NEW.field_allowlist_version, NEW.occurred_at
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT v_partner.active
     OR v_partner.valid_from > NEW.occurred_at::date
     OR (v_partner.valid_until IS NOT NULL AND v_partner.valid_until < NEW.occurred_at::date) THEN
    RAISE EXCEPTION 'sharing_event %: partner_relationship is not active and in force', NEW.correlation_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_basis.status <> 'approved'
     OR (v_basis.expires_at IS NOT NULL AND v_basis.expires_at <= NEW.occurred_at) THEN
    RAISE EXCEPTION 'sharing_event %: legal_basis_assessment is not approved and in force', NEW.correlation_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT array_agg(f) INTO v_outside
  FROM unnest(NEW.shared_fields) AS f
  WHERE f <> ALL (v_version.allowed_fields);
  IF v_outside IS NOT NULL THEN
    RAISE EXCEPTION 'sharing_event %: shared_fields outside allowlist: %', NEW.correlation_id, v_outside
      USING ERRCODE = 'check_violation';
  END IF;

  IF EXISTS (SELECT 1 FROM field_allowlist_item i WHERE i.allowlist_version_id = v_version.id) THEN
    SELECT array_agg(f) INTO v_outside
    FROM unnest(NEW.shared_fields) AS f
    WHERE NOT EXISTS (
      SELECT 1 FROM field_allowlist_item i
      WHERE i.allowlist_version_id = v_version.id AND i.field_path = f
    );
    IF v_outside IS NOT NULL THEN
      RAISE EXCEPTION 'sharing_event %: shared_fields without field_allowlist_item: %', NEW.correlation_id, v_outside
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_sharing_event_governance
  BEFORE INSERT ON sharing_event
  FOR EACH ROW EXECUTE FUNCTION enforce_sharing_event_governance();

CREATE TABLE dsar_propagation (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_subject_request_id UUID NOT NULL REFERENCES data_subject_request(id) ON DELETE CASCADE,
  partner_relationship_id UUID NOT NULL REFERENCES partner_relationship(id) ON DELETE RESTRICT,
  sharing_event_id UUID REFERENCES sharing_event(id) ON DELETE RESTRICT,
  status          dsar_propagation_status NOT NULL DEFAULT 'pending',
  action          retention_action NOT NULL,
  sent_at         TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  fulfilled_at    TIMESTAMPTZ,
  due_at          TIMESTAMPTZ NOT NULL,
  evidence_ref    TEXT,
  external_reference TEXT,
  failure_code    TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1,
  CHECK (status <> 'sent' OR sent_at IS NOT NULL),
  CHECK (status <> 'acknowledged' OR acknowledged_at IS NOT NULL),
  CHECK (status <> 'fulfilled' OR fulfilled_at IS NOT NULL),
  CHECK (status <> 'failed' OR failure_code IS NOT NULL),
  UNIQUE (data_subject_request_id, partner_relationship_id)
);
CREATE INDEX idx_dsar_propagation_due ON dsar_propagation(status, due_at);
CREATE TRIGGER trg_dsar_propagation_touch BEFORE UPDATE ON dsar_propagation FOR EACH ROW EXECUTE FUNCTION touch_row();

-- Contrato AutomatedDecisionRecord: sole_automated -> solely_automated,
-- decided_at -> occurred_at. reason_codes, materially_affects_subject,
-- review_available, review_requested_at, reviewed_by e final_outcome são
-- colunas de armazenamento (anuláveis ou com DEFAULT), então todo payload
-- válido do contrato é persistível.
CREATE TABLE automated_decision (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  processing_purpose_id UUID NOT NULL REFERENCES processing_purpose(id) ON DELETE RESTRICT,
  legal_basis_assessment_id UUID NOT NULL REFERENCES legal_basis_assessment(id) ON DELETE RESTRICT,
  -- Opcional no contrato; obrigatório quando a decisão afeta materialmente o titular.
  subject_ref_hash TEXT CHECK (subject_ref_hash <> ''),
  model_ref       TEXT NOT NULL CHECK (model_ref <> ''),
  model_version   TEXT NOT NULL CHECK (model_version <> ''),
  input_categories TEXT[] NOT NULL DEFAULT '{}',
  outcome         automated_decision_outcome NOT NULL,
  reason_codes    TEXT[] NOT NULL DEFAULT '{}',
  solely_automated BOOLEAN NOT NULL DEFAULT true,
  materially_affects_subject BOOLEAN NOT NULL DEFAULT false,
  review_available BOOLEAN NOT NULL DEFAULT true,
  review_status   automated_review_status NOT NULL DEFAULT 'not_requested',
  review_request_ref TEXT,
  explanation_ref TEXT,
  review_requested_at TIMESTAMPTZ,
  reviewed_by     UUID REFERENCES "user"(id) ON DELETE SET NULL,
  reviewed_at     TIMESTAMPTZ,
  final_outcome   automated_decision_outcome,
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (NOT (solely_automated AND materially_affects_subject) OR review_available),
  CONSTRAINT automated_decision_material_subject
    CHECK (NOT materially_affects_subject OR subject_ref_hash IS NOT NULL),
  CHECK (reviewed_at IS NULL OR reviewed_by IS NOT NULL)
);
CREATE INDEX idx_automated_decision_subject ON automated_decision(tenant_id, subject_ref_hash, occurred_at DESC) WHERE subject_ref_hash IS NOT NULL;
CREATE INDEX idx_automated_decision_review ON automated_decision(review_requested_at) WHERE reviewed_at IS NULL;

-- assessed_by/assessed_at registram o responsável pela qualificação;
-- approved_by/approved_at são segunda assinatura opcional.
CREATE TABLE legacy_import_qualification (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  import_batch_id UUID NOT NULL REFERENCES import_batch(id) ON DELETE CASCADE,
  processing_purpose_id UUID NOT NULL REFERENCES processing_purpose(id) ON DELETE RESTRICT,
  legal_basis_assessment_id UUID NOT NULL REFERENCES legal_basis_assessment(id) ON DELETE RESTRICT,
  status          legacy_qualification_status NOT NULL DEFAULT 'draft',
  origin_verified BOOLEAN NOT NULL DEFAULT false,
  purpose_compatible BOOLEAN NOT NULL DEFAULT false,
  suppression_applied BOOLEAN NOT NULL DEFAULT false,
  evidence_ref    TEXT,
  wave_number     INTEGER NOT NULL CHECK (wave_number > 0),
  record_count    INTEGER NOT NULL CHECK (record_count >= 0),
  qualified_rows  INTEGER NOT NULL DEFAULT 0 CHECK (qualified_rows >= 0),
  rejected_rows   INTEGER NOT NULL DEFAULT 0 CHECK (rejected_rows >= 0),
  assessed_by     TEXT NOT NULL CHECK (assessed_by <> ''),
  assessed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by     TEXT,
  approved_at     TIMESTAMPTZ,
  notes           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INTEGER NOT NULL DEFAULT 1,
  CHECK (qualified_rows + rejected_rows <= record_count),
  CHECK (status <> 'approved' OR (origin_verified AND purpose_compatible AND suppression_applied)),
  UNIQUE (import_batch_id, wave_number)
);
CREATE INDEX idx_legacy_qualification_status ON legacy_import_qualification(status, created_at);
CREATE TRIGGER trg_legacy_import_qualification_touch BEFORE UPDATE ON legacy_import_qualification FOR EACH ROW EXECUTE FUNCTION touch_row();

-- =====================================================================
-- ComparableProperty
-- =====================================================================
CREATE TABLE comparable_property (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id   UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
  addr_formatted TEXT,
  area_m2       NUMERIC,
  price_amount  money_amount,
  price_currency currency DEFAULT 'BRL',
  sold_at       DATE,
  source        source_system,
  similarity_score SMALLINT CHECK (similarity_score BETWEEN 0 AND 100),
  notes         TEXT
);
CREATE INDEX idx_comparable_property ON comparable_property(property_id);

-- =====================================================================
-- Trilhas de histórico
--
-- price_history e status_history são preenchidas pelo trigger
-- trg_property_history (abaixo), não pelos escritores. As duas tabelas e
-- audit_log são append-only. Por isso a FK para property é RESTRICT: um
-- imóvel com trilha é arquivado (record_state = 'archived'), não apagado.
-- =====================================================================
CREATE TABLE price_history (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id   UUID NOT NULL REFERENCES property(id) ON DELETE RESTRICT,
  old_amount    money_amount,
  new_amount    money_amount,
  currency      currency NOT NULL DEFAULT 'BRL',
  changed_by    TEXT,
  source_system source_system,
  trust_tier    SMALLINT CHECK (trust_tier BETWEEN 1 AND 6),
  reason        TEXT,
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_price_hist_property ON price_history(property_id, changed_at DESC);

CREATE TABLE status_history (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id   UUID NOT NULL REFERENCES property(id) ON DELETE RESTRICT,
  old_status    property_status,
  new_status    property_status,
  changed_by    TEXT,
  source_system source_system,
  reason        TEXT,
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_status_hist_property ON status_history(property_id, changed_at DESC);

-- Histórico automático: toda mudança efetiva de preço pedido ou de status
-- gera uma linha, independentemente do escritor. changed_by vem de
-- property.updated_by; reason vem da configuração de sessão opcional
-- pibras.change_reason (SET LOCAL pibras.change_reason = '...').
CREATE OR REPLACE FUNCTION record_property_history() RETURNS trigger AS $$
DECLARE
  v_reason TEXT := NULLIF(current_setting('pibras.change_reason', true), '');
BEGIN
  IF NEW.asking_price_amount IS DISTINCT FROM OLD.asking_price_amount THEN
    INSERT INTO price_history (property_id, old_amount, new_amount, currency,
                               changed_by, source_system, trust_tier, reason)
    VALUES (NEW.id, OLD.asking_price_amount, NEW.asking_price_amount,
            COALESCE(NEW.asking_price_currency, OLD.asking_price_currency, 'BRL'),
            NEW.updated_by, NEW.src_system, NEW.trust_tier, v_reason);
  END IF;
  IF NEW.property_status IS DISTINCT FROM OLD.property_status THEN
    INSERT INTO status_history (property_id, old_status, new_status,
                                changed_by, source_system, reason)
    VALUES (NEW.id, OLD.property_status, NEW.property_status,
            NEW.updated_by, NEW.src_system, v_reason);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_property_history
  AFTER UPDATE OF asking_price_amount, property_status ON property
  FOR EACH ROW EXECUTE FUNCTION record_property_history();

CREATE TRIGGER trg_price_history_append_only BEFORE UPDATE OR DELETE ON price_history FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
CREATE TRIGGER trg_price_history_no_truncate BEFORE TRUNCATE ON price_history FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
CREATE TRIGGER trg_status_history_append_only BEFORE UPDATE OR DELETE ON status_history FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
CREATE TRIGGER trg_status_history_no_truncate BEFORE TRUNCATE ON status_history FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();

-- =====================================================================
-- audit_log genérico (toda entidade, mudança campo a campo)
-- =====================================================================
CREATE TABLE audit_log (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type   TEXT NOT NULL,
  entity_id     UUID NOT NULL,
  field         TEXT,
  old_value     JSONB,
  new_value     JSONB,
  change_type   audit_change_type NOT NULL,
  source_system source_system,
  trust_tier    SMALLINT CHECK (trust_tier BETWEEN 1 AND 6),
  actor         TEXT,
  sync_batch_id UUID,
  occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_entity ON audit_log(entity_type, entity_id, occurred_at DESC);
CREATE TRIGGER trg_audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
CREATE TRIGGER trg_audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();

-- =====================================================================
-- Governança de ingestão: registro bruto + mudanças pendentes / conflitos
-- =====================================================================
CREATE TABLE ingestion_record (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_system source_system NOT NULL,
  source_record_id TEXT,
  sync_batch_id UUID,
  payload       JSONB NOT NULL,           -- payload bruto como recebido
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed     BOOLEAN NOT NULL DEFAULT false,
  processing_error TEXT
);
CREATE INDEX idx_ingestion_batch ON ingestion_record(sync_batch_id);
CREATE INDEX idx_ingestion_unprocessed ON ingestion_record(processed) WHERE processed = false;

-- Diffs propostos aguardando aprovação (regra de ouro: externo entra como sugestão)
CREATE TABLE pending_change (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type   TEXT NOT NULL,
  entity_id     UUID,                     -- NULL se for criação de novo registro
  proposed      JSONB NOT NULL,           -- diff proposto (campo -> novo valor)
  current_snapshot JSONB,                 -- estado atual, para o revisor comparar
  source_system source_system NOT NULL,
  trust_tier    SMALLINT NOT NULL CHECK (trust_tier BETWEEN 1 AND 6),
  ingestion_record_id UUID REFERENCES ingestion_record(id) ON DELETE SET NULL,
  state         record_state NOT NULL DEFAULT 'pending_review',  -- pending_review | conflict | rejected
  conflict_reason TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_by   TEXT,
  reviewed_at   TIMESTAMPTZ
);
CREATE INDEX idx_pending_entity ON pending_change(entity_type, entity_id);
CREATE INDEX idx_pending_state ON pending_change(state);

CREATE TABLE conformance_test_case (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  version         TEXT NOT NULL,
  fixture_path    TEXT NOT NULL,
  expected_result TEXT NOT NULL CHECK (expected_result IN ('valid','invalid')),
  applies_to      TEXT[] NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =====================================================================
-- Read model INTERNO: property_full
--
-- ATENÇÃO: esta view NÃO é uma superfície de publicação.
-- Ela contém campos restritos (matrícula, coordenadas exatas, preço,
-- scores internos) e existe apenas para consumo interno autenticado.
--
-- Publicação para site, portais ou parceiros DEVE passar por uma
-- projeção governada por ExposurePolicy — ver property_public abaixo.
-- Conceder SELECT desta view a papéis públicos viola a política de
-- exposição do padrão.
-- =====================================================================
CREATE MATERIALIZED VIEW property_full AS
SELECT
  p.id,
  p.code,
  p.transaction_type,
  p.property_status,
  p.availability,
  p.asking_price_amount,
  p.asking_price_currency,
  p.exclusive,
  p.published,
  u.id            AS unit_id,
  u.property_type,
  u.matricula,
  u.usable_area_m2,
  u.total_area_m2,
  u.bedrooms,
  u.suites,
  u.bathrooms,
  u.parking_spaces,
  u.sun_orientation,
  u.view_type,
  COALESCE(u.addr_city,    b.addr_city)    AS city,
  COALESCE(u.addr_state,   b.addr_state)   AS state,
  COALESCE(u.addr_neighborhood_id, b.addr_neighborhood_id) AS neighborhood_id,
  COALESCE(u.addr_latitude,  b.addr_latitude)  AS latitude,
  COALESCE(u.addr_longitude, b.addr_longitude) AS longitude,
  b.id            AS building_id,
  b.name          AS building_name,
  b.amenities,
  pi.liquidity_score,
  pi.match_score,
  pi.rarity_score,
  pi.off_market_potential,
  p.record_state,
  p.completeness_score,
  p.updated_at
FROM property p
JOIN unit u            ON u.id = p.unit_id
LEFT JOIN building b   ON b.id = COALESCE(p.building_id, u.building_id)
LEFT JOIN property_intelligence pi ON pi.property_id = p.id
WHERE p.record_state = 'active';

CREATE UNIQUE INDEX idx_property_full_id ON property_full(id);
CREATE INDEX idx_property_full_city ON property_full(city, state);
CREATE INDEX idx_property_full_price ON property_full(asking_price_amount);
-- Atualize com: REFRESH MATERIALIZED VIEW CONCURRENTLY mbras.property_full;

-- =====================================================================
-- Limite público minimizado: property_public
--
-- Esta view consulta as tabelas base para que revogações e alterações de
-- exposição tenham efeito imediato. Ela é um limite estático, fail-closed:
-- somente listings explicitamente públicos, publicados, ativos, não expirados
-- e pertencentes a canais ativos de natureza pública (website, portal,
-- paid_ad, landing_page) entram; canais internos ou um-a-um (crm,
-- broker_network, off_market_pdf, whatsapp, email) nunca alimentam esta view.
-- A avaliação contextual completa de ExposurePolicy continua sendo
-- responsabilidade do policy engine.
--
-- Garantias estruturais:
--   - matrícula, PII, documentos e scores internos não são selecionados;
--   - coordenadas públicas nunca excedem duas casas decimais;
--   - address_display = 'hidden' remove geografia e nome do edifício;
--   - address_display = 'approximate' remove o nome do edifício (que
--     revelaria o endereço exato) e mantém cidade/bairro/coordenada reduzida;
--   - preço aparece somente quando price_display = 'visible'.
-- O contrato JSON desta linha é PropertyPublic (schema/mbras.schema.json).
-- =====================================================================
CREATE VIEW property_public AS
SELECT
  p.id,
  p.code,
  p.transaction_type,
  p.property_status,
  p.availability,
  CASE WHEN l.price_display = 'visible'
       THEN COALESCE(l.display_price_amount, p.asking_price_amount) END
    AS asking_price_amount,
  CASE WHEN l.price_display = 'visible'
       THEN COALESCE(l.display_price_currency, p.asking_price_currency) END
    AS asking_price_currency,
  u.property_type,
  u.usable_area_m2,
  u.total_area_m2,
  u.bedrooms,
  u.suites,
  u.bathrooms,
  u.parking_spaces,
  u.sun_orientation,
  u.view_type,
  CASE WHEN l.address_display = 'hidden'
       THEN NULL ELSE COALESCE(u.addr_city, b.addr_city) END AS city,
  CASE WHEN l.address_display = 'hidden'
       THEN NULL ELSE COALESCE(u.addr_state, b.addr_state) END AS state,
  CASE WHEN l.address_display = 'hidden'
       THEN NULL ELSE COALESCE(u.addr_neighborhood_id, b.addr_neighborhood_id) END
    AS neighborhood_id,
  CASE WHEN l.address_display = 'hidden' THEN NULL
       ELSE round(COALESCE(u.addr_latitude, b.addr_latitude)::numeric, 2)::double precision END
    AS latitude_approx,
  CASE WHEN l.address_display = 'hidden' THEN NULL
       ELSE round(COALESCE(u.addr_longitude, b.addr_longitude)::numeric, 2)::double precision END
    AS longitude_approx,
  CASE WHEN l.address_display = 'hidden' OR l.address_display = 'approximate'
       THEN NULL ELSE b.name END AS building_name,
  b.amenities,
  -- Só o carimbo do listing público: edições internas de property, unit ou
  -- building (ex.: min_accepted_price, matrícula) não vazam pela data.
  l.updated_at AS updated_at
FROM property p
JOIN unit u ON u.id = p.unit_id
LEFT JOIN building b ON b.id = COALESCE(p.building_id, u.building_id)
JOIN LATERAL (
  SELECT
    candidate.id,
    candidate.price_display,
    candidate.display_price_amount,
    candidate.display_price_currency,
    candidate.address_display,
    candidate.updated_at
  FROM listing candidate
  JOIN publication_channel channel ON channel.id = candidate.channel_id
  WHERE candidate.property_id = p.id
    AND candidate.exposure_level = 'public'
    AND candidate.listing_status = 'published'
    AND candidate.record_state = 'active'
    AND channel.active = true
    AND channel.channel_type IN ('website', 'portal', 'paid_ad', 'landing_page')
    AND (candidate.expires_at IS NULL OR candidate.expires_at > CURRENT_TIMESTAMP)
  ORDER BY candidate.updated_at DESC, candidate.id DESC
  LIMIT 1
) l ON true
WHERE p.published = true
  AND p.record_state = 'active'
  AND p.property_status NOT IN ('draft', 'off_market', 'archived');

COMMENT ON VIEW property_public IS
  'Limite público minimizado. Exige listing público explícito em canal público ativo; sem matrícula, coordenadas exatas, PII ou scores internos; building_name só com address_display = full. A política contextual ainda deve ser avaliada pelo policy engine.';

-- security_barrier impede que predicados do chamador (ex.: funções com efeito
-- colateral num WHERE) sejam avaliados antes dos filtros da view e enxerguem
-- linhas não públicas. Aplicado por ALTER para manter a definição acima
-- estável para os validadores estáticos.
ALTER VIEW property_public SET (security_barrier = true);

-- =====================================================================
-- Papéis e privilégios: superfície pública mínima
--
-- pibras_public_reader é o único papel de leitura pública previsto pelo
-- padrão: SELECT apenas em property_public (a view roda com os privilégios
-- do dono, então o papel não precisa e não recebe acesso às tabelas base).
-- O bloco é idempotente: papéis são globais ao cluster e sobrevivem a
-- reaplicações do DDL em outros bancos.
-- =====================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'pibras_public_reader') THEN
    CREATE ROLE pibras_public_reader NOLOGIN;
  END IF;
END
$$;

REVOKE ALL ON TABLE owner, party, property, unit, property_full, sharing_event,
  audit_log, data_subject_request FROM PUBLIC;
REVOKE ALL ON TABLE owner, party, property, unit, property_full, sharing_event,
  audit_log, data_subject_request FROM pibras_public_reader;
GRANT USAGE ON SCHEMA mbras TO pibras_public_reader;
GRANT SELECT ON mbras.property_public TO pibras_public_reader;

COMMIT;
