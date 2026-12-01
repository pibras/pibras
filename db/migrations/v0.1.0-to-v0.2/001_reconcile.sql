-- =====================================================================
-- Migração v0.1.0 -> v0.2 · 001_reconcile.sql
--
-- SQL executável das mudanças breaking B1–B5 e do endurecimento H da v0.2
-- (trilhas append-only, histórico automático, integridade e papel público).
-- Racional, auditorias pré-migração, correção de dados e rollback ficam em
-- docs/migrations/v0.1.0-to-v0.2.md; este arquivo é a fonte executável.
--
-- Pré-condições:
--   * banco no DDL v0.1.0 (tag pibras-baseline) no schema mbras;
--   * backup lógico feito; consultas "-- AUDITORIA" do guia vazias;
--   * as correções de dados de B1/B2 aplicadas ANTES deste arquivo: depois
--     dele audit_log passa a ser append-only e rejeita UPDATE/DELETE;
--   * executar como dono do schema com CREATEROLE (o bloco de papel cria
--     pibras_public_reader se ainda não existir).
--
-- Execução (uma transação; ALTER COLUMN ... TYPE reescreve audit_log sob
-- ACCESS EXCLUSIVE, então use janela de manutenção):
--   psql -v ON_ERROR_STOP=1 -f db/migrations/v0.1.0-to-v0.2/001_reconcile.sql
--
-- Idempotência: todo bloco confere o catálogo antes de agir, então uma
-- reexecução sobre um banco já migrado não altera nada.
--
-- Fora deste arquivo (ver o guia): A4, as entidades de governança LGPD, é
-- aplicada a partir da seção "Governanca operacional de privacidade" de
-- db/schema.sql, que já traz as regras v0.2 (payload_digest com pattern,
-- automated_decision reconciliada, trilha append-only de sharing_event).
--
-- Cópias de db/schema.sql: as funções enforce_ownership_total,
-- record_property_history e reject_append_only_change e a view
-- property_public são idênticas às do DDL de referência.
-- tests/contracts/test_deep_parity.py falha se divergirem.
-- =====================================================================
\set ON_ERROR_STOP on

BEGIN;
SET search_path TO mbras, public;
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------
-- B1. audit_log.change_type: TEXT -> enum audit_change_type NOT NULL
--     (o enum v0.2 já inclui 'read' para leitura sensível auditada)
-- ---------------------------------------------------------------------
DO $$
BEGIN
  IF to_regtype('mbras.audit_change_type') IS NULL THEN
    CREATE TYPE mbras.audit_change_type AS ENUM ('insert','update','delete','read');
  END IF;
END
$$;
-- Banco que já tinha o enum v0.2 sem 'read' (o valor só é usável após o COMMIT).
ALTER TYPE audit_change_type ADD VALUE IF NOT EXISTS 'read';

ALTER TABLE audit_log
  ALTER COLUMN change_type TYPE audit_change_type USING change_type::text::audit_change_type,
  ALTER COLUMN change_type SET NOT NULL;

-- ---------------------------------------------------------------------
-- B2. trust_tier: CHECK (1..6) em audit_log e, como no DDL v0.2 atual,
--     também em price_history e pending_change. Os nomes são os que o
--     PostgreSQL gera numa instalação limpa. NOT VALID + VALIDATE reduz o
--     tempo de lock em tabelas grandes.
-- ---------------------------------------------------------------------
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['audit_log', 'price_history', 'pending_change'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = format('mbras.%I', t)::regclass
        AND conname = t || '_trust_tier_check'
    ) THEN
      EXECUTE format(
        'ALTER TABLE mbras.%I ADD CONSTRAINT %I CHECK (trust_tier BETWEEN 1 AND 6) NOT VALID',
        t, t || '_trust_tier_check');
    END IF;
  END LOOP;
END
$$;
ALTER TABLE audit_log VALIDATE CONSTRAINT audit_log_trust_tier_check;
ALTER TABLE price_history VALIDATE CONSTRAINT price_history_trust_tier_check;
ALTER TABLE pending_change VALIDATE CONSTRAINT pending_change_trust_tier_check;

-- ---------------------------------------------------------------------
-- B3. ownership: XOR unit_id/property_id e soma vigente <= 100%
-- ---------------------------------------------------------------------
DO $$
DECLARE
  c TEXT;
BEGIN
  -- Remove o CHECK v0.1.0 localizando-o pela definição, não pelo nome.
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'mbras.ownership'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%unit_id IS NOT NULL%OR%property_id IS NOT NULL%'
  LOOP
    EXECUTE format('ALTER TABLE mbras.ownership DROP CONSTRAINT %I', c);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'mbras.ownership'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%num_nonnulls(unit_id, property_id) = 1%'
  ) THEN
    ALTER TABLE mbras.ownership
      ADD CONSTRAINT ownership_check CHECK (num_nonnulls(unit_id, property_id) = 1);
  END IF;
END
$$;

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

DROP TRIGGER IF EXISTS trg_ownership_total ON ownership;
CREATE CONSTRAINT TRIGGER trg_ownership_total
  AFTER INSERT OR UPDATE ON ownership
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_ownership_total();

-- ---------------------------------------------------------------------
-- B4. media_asset: scope = 'listing' exige listing_id
-- ---------------------------------------------------------------------
ALTER TABLE media_asset
  ADD COLUMN IF NOT EXISTS listing_id UUID REFERENCES listing(id) ON DELETE CASCADE;

-- Backfill (regras 1 e 2 do guia). Nunca sobrescreve decisão já registrada.
UPDATE media_asset m SET listing_id = s.listing_id
FROM (
  SELECT m2.id AS media_id,
         COALESCE(
           (SELECT min(l.id::text)::uuid FROM listing l
             WHERE l.property_id = m2.property_id AND m2.id = ANY (l.media_selection)
             HAVING count(*) = 1),
           (SELECT min(l.id::text)::uuid FROM listing l
             WHERE l.property_id = m2.property_id
             HAVING count(*) = 1)
         ) AS listing_id
  FROM media_asset m2
  WHERE m2.scope = 'listing' AND m2.listing_id IS NULL
) s
WHERE m.id = s.media_id AND s.listing_id IS NOT NULL;

-- Fail-closed: mídia de listing sem listing_id exige decisão manual (regra 3).
DO $$
DECLARE
  pending BIGINT;
BEGIN
  SELECT count(*) INTO pending
  FROM mbras.media_asset WHERE scope = 'listing' AND listing_id IS NULL;
  IF pending > 0 THEN
    RAISE EXCEPTION 'B4: % media_asset row(s) with scope = listing still lack listing_id; resolve them (guide B4, rule 3) before migrating', pending
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;

DO $$
DECLARE
  c TEXT;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'mbras.media_asset'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%scope%property%listing%property_id IS NOT NULL%'
      AND pg_get_constraintdef(oid) NOT ILIKE '%listing_id%'
  LOOP
    EXECUTE format('ALTER TABLE mbras.media_asset DROP CONSTRAINT %I', c);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'mbras.media_asset'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%listing_id IS NOT NULL%'
  ) THEN
    ALTER TABLE mbras.media_asset ADD CONSTRAINT media_asset_check CHECK (
      (scope = 'building' AND building_id IS NOT NULL) OR
      (scope = 'unit'     AND unit_id     IS NOT NULL) OR
      (scope = 'property' AND property_id IS NOT NULL) OR
      (scope = 'listing'  AND listing_id  IS NOT NULL)
    );
  END IF;
END
$$;
CREATE INDEX IF NOT EXISTS idx_media_listing ON media_asset(listing_id);

-- ---------------------------------------------------------------------
-- B5.a property_public: superfície pública fail-closed
-- ---------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_listing_property_public_latest
  ON listing(property_id, updated_at DESC, id DESC)
  WHERE exposure_level = 'public'
    AND listing_status = 'published'
    AND record_state = 'active';

CREATE OR REPLACE VIEW property_public AS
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

ALTER VIEW property_public SET (security_barrier = true);

-- ---------------------------------------------------------------------
-- H1. Trilhas append-only: audit_log, price_history, status_history
--     (UPDATE/DELETE por linha e TRUNCATE por comando)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION reject_append_only_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; % is not permitted', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_log_append_only ON audit_log;
CREATE TRIGGER trg_audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
DROP TRIGGER IF EXISTS trg_audit_log_no_truncate ON audit_log;
CREATE TRIGGER trg_audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
DROP TRIGGER IF EXISTS trg_price_history_append_only ON price_history;
CREATE TRIGGER trg_price_history_append_only BEFORE UPDATE OR DELETE ON price_history FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
DROP TRIGGER IF EXISTS trg_price_history_no_truncate ON price_history;
CREATE TRIGGER trg_price_history_no_truncate BEFORE TRUNCATE ON price_history FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
DROP TRIGGER IF EXISTS trg_status_history_append_only ON status_history;
CREATE TRIGGER trg_status_history_append_only BEFORE UPDATE OR DELETE ON status_history FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
DROP TRIGGER IF EXISTS trg_status_history_no_truncate ON status_history;
CREATE TRIGGER trg_status_history_no_truncate BEFORE TRUNCATE ON status_history FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();

-- A trilha não pode sumir em cascata: imóvel com histórico é arquivado.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.conrelid::regclass AS tbl, c.conname
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND c.conrelid IN ('mbras.price_history'::regclass, 'mbras.status_history'::regclass)
      AND c.confrelid = 'mbras.property'::regclass
      AND c.confdeltype <> 'r'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
    EXECUTE format(
      'ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (property_id) REFERENCES mbras.property(id) ON DELETE RESTRICT',
      r.tbl, r.conname);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------
-- H2. Histórico automático de preço pedido e status
-- ---------------------------------------------------------------------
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

DROP TRIGGER IF EXISTS trg_property_history ON property;
CREATE TRIGGER trg_property_history
  AFTER UPDATE OF asking_price_amount, property_status ON property
  FOR EACH ROW EXECUTE FUNCTION record_property_history();

-- ---------------------------------------------------------------------
-- H3. Integridade adicional
-- ---------------------------------------------------------------------
-- party.retention_policy_id deixa de ser soft ref (AUDITORIA H3.1 do guia).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'mbras.party'::regclass AND conname = 'party_retention_policy_id_fkey'
  ) THEN
    ALTER TABLE mbras.party
      ADD CONSTRAINT party_retention_policy_id_fkey FOREIGN KEY (retention_policy_id)
      REFERENCES mbras.retention_policy(id) ON DELETE SET NULL NOT VALID;
  END IF;
END
$$;
ALTER TABLE party VALIDATE CONSTRAINT party_retention_policy_id_fkey;
CREATE INDEX IF NOT EXISTS idx_party_retention_policy ON party(retention_policy_id) WHERE retention_policy_id IS NOT NULL;

-- document precisa de pelo menos um vínculo (AUDITORIA H3.2).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'mbras.document'::regclass AND conname = 'document_has_subject'
  ) THEN
    ALTER TABLE mbras.document
      ADD CONSTRAINT document_has_subject CHECK (num_nonnulls(property_id, unit_id, owner_id) >= 1) NOT VALID;
  END IF;
END
$$;
ALTER TABLE document VALIDATE CONSTRAINT document_has_subject;

-- Matrícula única entre unidades sobreviventes (AUDITORIA H3.3).
CREATE UNIQUE INDEX IF NOT EXISTS uq_unit_matricula_survivor ON unit(matricula)
  WHERE matricula IS NOT NULL AND duplicate_of_unit_id IS NULL;

-- Identificador externo aponta para um único imóvel (AUDITORIA H3.4). O
-- índice único também serve à busca e substitui o índice v0.1.0.
CREATE UNIQUE INDEX IF NOT EXISTS uq_property_external_id_value ON property_external_id(namespace, key, value);
DROP INDEX IF EXISTS idx_property_external_id_lookup;

-- ---------------------------------------------------------------------
-- H4. Campos aditivos do contrato
-- ---------------------------------------------------------------------
ALTER TABLE media_asset
  ADD COLUMN IF NOT EXISTS perceptual_hash TEXT CHECK (perceptual_hash ~ '^[0-9a-f]{16}$');
CREATE INDEX IF NOT EXISTS idx_media_perceptual_hash ON media_asset(perceptual_hash) WHERE perceptual_hash IS NOT NULL;

ALTER TABLE data_subject_request
  ADD COLUMN IF NOT EXISTS subject_ref_hash TEXT CHECK (subject_ref_hash <> '');
CREATE INDEX IF NOT EXISTS idx_dsr_subject ON data_subject_request(tenant_id, subject_ref_hash) WHERE subject_ref_hash IS NOT NULL;

-- ---------------------------------------------------------------------
-- H5. Papel público mínimo
-- ---------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'pibras_public_reader') THEN
    CREATE ROLE pibras_public_reader NOLOGIN;
  END IF;
END
$$;

-- sharing_event só existe depois de A4; o guia (seção A4) traz o REVOKE
-- correspondente, a executar logo após criar as tabelas de governança.
REVOKE ALL ON TABLE owner, party, property, unit, property_full,
  audit_log, data_subject_request FROM PUBLIC;
REVOKE ALL ON TABLE owner, party, property, unit, property_full,
  audit_log, data_subject_request FROM pibras_public_reader;
GRANT USAGE ON SCHEMA mbras TO pibras_public_reader;
GRANT SELECT ON mbras.property_public TO pibras_public_reader;

COMMIT;
