\set ON_ERROR_STOP on

-- =====================================================================
-- Behavioral test of the governance rules in db/schema.sql (PostgreSQL 16).
--
-- Every rule is exercised in both directions: a positive control that must
-- succeed and negative cases that must fail with the exact SQLSTATE (and,
-- where several rules share a SQLSTATE, a message fragment proving which
-- rule fired). Everything runs in one transaction and is rolled back.
--
-- Run after db/schema.sql, as a superuser (or a member of
-- pibras_public_reader): the role section uses SET LOCAL ROLE.
--   psql -v ON_ERROR_STOP=1 -f tests/postgres/governance.sql
-- =====================================================================

BEGIN;
SET search_path TO mbras, public;
-- trg_ownership_total is DEFERRABLE INITIALLY DEFERRED; firing it at the end
-- of each statement lets a single statement be asserted in isolation.
SET CONSTRAINTS ALL IMMEDIATE;

-- Runs p_sql and requires it to fail with p_sqlstate. When p_message_like is
-- given, the error message must also match it (LIKE pattern).
CREATE FUNCTION pg_temp.expect_error(
  p_label text, p_sql text, p_sqlstate text, p_message_like text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE <> p_sqlstate THEN
      RAISE EXCEPTION '%: expected SQLSTATE %, got % (%)', p_label, p_sqlstate, SQLSTATE, SQLERRM;
    END IF;
    IF p_message_like IS NOT NULL AND SQLERRM NOT LIKE p_message_like THEN
      RAISE EXCEPTION '%: SQLSTATE % but unexpected message: %', p_label, SQLSTATE, SQLERRM;
    END IF;
    RETURN;
  END;
  RAISE EXCEPTION '%: statement succeeded, but SQLSTATE % was expected', p_label, p_sqlstate;
END;
$fn$;

CREATE FUNCTION pg_temp.assert_true(p_label text, p_condition boolean)
RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  IF p_condition IS NOT TRUE THEN
    RAISE EXCEPTION 'assertion failed: %', p_label;
  END IF;
END;
$fn$;

-- =====================================================================
-- Fixtures (UUID prefix 20000000-...; property_public.sql uses 10000000-...)
-- =====================================================================
INSERT INTO organization (id, name) VALUES
  ('20000000-0000-4000-8000-000000000001', 'Controladora de teste'),
  ('20000000-0000-4000-8000-000000000002', 'Parceiro de teste');

INSERT INTO tenant (id, organization_id, name) VALUES
  ('20000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000001', 'Tenant A'),
  ('20000000-0000-4000-8000-000000000012', '20000000-0000-4000-8000-000000000001', 'Tenant B');

INSERT INTO processing_purpose (
  id, tenant_id, code, name, description, data_categories, owner_role
) VALUES (
  '20000000-0000-4000-8000-000000000021', '20000000-0000-4000-8000-000000000011',
  'portal_syndication', 'Distribuição para portal', 'Envio de anúncios a portal parceiro',
  ARRAY['listing'], 'dpo'
);

INSERT INTO legal_basis_assessment (
  id, tenant_id, processing_purpose_id, legal_basis, status, rationale, assessed_by, revoked_at
) VALUES
  ('20000000-0000-4000-8000-000000000031', '20000000-0000-4000-8000-000000000011',
   '20000000-0000-4000-8000-000000000021', 'consent', 'approved',
   'Consentimento registrado para distribuição', 'dpo@example.test', NULL),
  ('20000000-0000-4000-8000-000000000032', '20000000-0000-4000-8000-000000000011',
   '20000000-0000-4000-8000-000000000021', 'consent', 'revoked',
   'Consentimento retirado pelo titular', 'dpo@example.test', now());

INSERT INTO partner_relationship (
  id, tenant_id, partner_organization_id, role, contract_ref, dpa_ref,
  valid_from, active, dsar_contact_ref
) VALUES (
  '20000000-0000-4000-8000-000000000041', '20000000-0000-4000-8000-000000000011',
  '20000000-0000-4000-8000-000000000002', 'operator', 'contract://partner/1',
  'dpa://partner/1', CURRENT_DATE - 30, true, 'privacy@partner.example.test'
);

INSERT INTO field_allowlist (
  id, tenant_id, partner_relationship_id, processing_purpose_id, name
) VALUES (
  '20000000-0000-4000-8000-000000000051', '20000000-0000-4000-8000-000000000011',
  '20000000-0000-4000-8000-000000000041', '20000000-0000-4000-8000-000000000021', 'default'
);

-- Version 1 is active and in force; version 2 is suspended.
INSERT INTO field_allowlist_version (
  id, allowlist_id, version_number, status, allowed_fields,
  approved_by, approved_at, effective_from
) VALUES
  ('20000000-0000-4000-8000-000000000061', '20000000-0000-4000-8000-000000000051', 1,
   'active', ARRAY['property.city', 'property.bedrooms'],
   'dpo@example.test', now() - interval '29 days', now() - interval '30 days'),
  ('20000000-0000-4000-8000-000000000062', '20000000-0000-4000-8000-000000000051', 2,
   'suspended', ARRAY['property.city', 'property.bedrooms'],
   NULL, NULL, now() - interval '30 days');

-- =====================================================================
-- 1. enforce_sharing_event_governance + sharing_event append-only
-- =====================================================================

-- Positive control: an authorized event within the active allowlist.
INSERT INTO sharing_event (
  id, tenant_id, partner_relationship_id, processing_purpose_id,
  legal_basis_assessment_id, field_allowlist_id, field_allowlist_version,
  shared_fields, record_count, payload_digest, status, correlation_id
) VALUES (
  '20000000-0000-4000-8000-000000000071', '20000000-0000-4000-8000-000000000011',
  '20000000-0000-4000-8000-000000000041', '20000000-0000-4000-8000-000000000021',
  '20000000-0000-4000-8000-000000000031', '20000000-0000-4000-8000-000000000051', 1,
  ARRAY['property.city'], 1, 'sha256:4f7c', 'authorized', 'gov-ok-authorized'
);
-- A full 64-hex SHA-256 digest is also accepted.
INSERT INTO sharing_event (
  tenant_id, partner_relationship_id, processing_purpose_id,
  legal_basis_assessment_id, field_allowlist_id, field_allowlist_version,
  shared_fields, record_count, payload_digest, status, correlation_id
) VALUES (
  '20000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000041',
  '20000000-0000-4000-8000-000000000021', '20000000-0000-4000-8000-000000000031',
  '20000000-0000-4000-8000-000000000051', 1,
  ARRAY['property.city', 'property.bedrooms'], 2,
  'sha256:' || repeat('ab', 32), 'delivered', 'gov-ok-delivered'
);

SELECT pg_temp.expect_error('sharing_event: tenant diverging from its references', $q$
  INSERT INTO sharing_event (
    tenant_id, partner_relationship_id, processing_purpose_id,
    legal_basis_assessment_id, field_allowlist_id, field_allowlist_version,
    shared_fields, record_count, payload_digest, status, correlation_id
  ) VALUES (
    '20000000-0000-4000-8000-000000000012', '20000000-0000-4000-8000-000000000041',
    '20000000-0000-4000-8000-000000000021', '20000000-0000-4000-8000-000000000031',
    '20000000-0000-4000-8000-000000000051', 1,
    ARRAY['property.city'], 1, 'sha256:4f7c', 'authorized', 'gov-bad-tenant')
$q$, '23514', '%tenant mismatch%');

SELECT pg_temp.expect_error('sharing_event: suspended allowlist version', $q$
  INSERT INTO sharing_event (
    tenant_id, partner_relationship_id, processing_purpose_id,
    legal_basis_assessment_id, field_allowlist_id, field_allowlist_version,
    shared_fields, record_count, payload_digest, status, correlation_id
  ) VALUES (
    '20000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000041',
    '20000000-0000-4000-8000-000000000021', '20000000-0000-4000-8000-000000000031',
    '20000000-0000-4000-8000-000000000051', 2,
    ARRAY['property.city'], 1, 'sha256:4f7c', 'authorized', 'gov-bad-suspended')
$q$, '23514', '%allowlist version%is not active and in force%');

SELECT pg_temp.expect_error('sharing_event: revoked legal basis assessment', $q$
  INSERT INTO sharing_event (
    tenant_id, partner_relationship_id, processing_purpose_id,
    legal_basis_assessment_id, field_allowlist_id, field_allowlist_version,
    shared_fields, record_count, payload_digest, status, correlation_id
  ) VALUES (
    '20000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000041',
    '20000000-0000-4000-8000-000000000021', '20000000-0000-4000-8000-000000000032',
    '20000000-0000-4000-8000-000000000051', 1,
    ARRAY['property.city'], 1, 'sha256:4f7c', 'delivered', 'gov-bad-revoked')
$q$, '23514', '%legal_basis_assessment is not approved and in force%');

SELECT pg_temp.expect_error('sharing_event: field outside the allowlist', $q$
  INSERT INTO sharing_event (
    tenant_id, partner_relationship_id, processing_purpose_id,
    legal_basis_assessment_id, field_allowlist_id, field_allowlist_version,
    shared_fields, record_count, payload_digest, status, correlation_id
  ) VALUES (
    '20000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000041',
    '20000000-0000-4000-8000-000000000021', '20000000-0000-4000-8000-000000000031',
    '20000000-0000-4000-8000-000000000051', 1,
    ARRAY['property.city', 'owner.tax_id'], 1, 'sha256:4f7c', 'authorized', 'gov-bad-field')
$q$, '23514', '%shared_fields outside allowlist%owner.tax_id%');

SELECT pg_temp.expect_error('sharing_event: payload_digest outside the contract pattern', $q$
  INSERT INTO sharing_event (
    tenant_id, partner_relationship_id, processing_purpose_id,
    legal_basis_assessment_id, field_allowlist_id, field_allowlist_version,
    shared_fields, record_count, payload_digest, status, correlation_id
  ) VALUES (
    '20000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000041',
    '20000000-0000-4000-8000-000000000021', '20000000-0000-4000-8000-000000000031',
    '20000000-0000-4000-8000-000000000051', 1,
    ARRAY['property.city'], 1, 'md5:4f7c', 'authorized', 'gov-bad-digest')
$q$, '23514', '%sharing_event_payload_digest_check%');

-- A blocked event records a refusal, so it is accepted even when the version
-- is suspended, the assessment revoked and the fields outside the allowlist.
INSERT INTO sharing_event (
  id, tenant_id, partner_relationship_id, processing_purpose_id,
  legal_basis_assessment_id, field_allowlist_id, field_allowlist_version,
  shared_fields, record_count, payload_digest, status, correlation_id
) VALUES (
  '20000000-0000-4000-8000-000000000072', '20000000-0000-4000-8000-000000000011',
  '20000000-0000-4000-8000-000000000041', '20000000-0000-4000-8000-000000000021',
  '20000000-0000-4000-8000-000000000032', '20000000-0000-4000-8000-000000000051', 2,
  ARRAY['owner.tax_id'], 0, 'sha256:0000', 'blocked', 'gov-ok-blocked'
);
-- Even a blocked event must stay inside its tenant.
SELECT pg_temp.expect_error('sharing_event: blocked event with diverging tenant', $q$
  INSERT INTO sharing_event (
    tenant_id, partner_relationship_id, processing_purpose_id,
    legal_basis_assessment_id, field_allowlist_id, field_allowlist_version,
    shared_fields, record_count, payload_digest, status, correlation_id
  ) VALUES (
    '20000000-0000-4000-8000-000000000012', '20000000-0000-4000-8000-000000000041',
    '20000000-0000-4000-8000-000000000021', '20000000-0000-4000-8000-000000000031',
    '20000000-0000-4000-8000-000000000051', 1,
    ARRAY['property.city'], 0, 'sha256:4f7c', 'blocked', 'gov-bad-blocked-tenant')
$q$, '23514', '%tenant mismatch%');

SELECT pg_temp.assert_true('sharing_event keeps exactly the three accepted events',
  (SELECT count(*) FROM sharing_event
   WHERE tenant_id = '20000000-0000-4000-8000-000000000011') = 3);

SELECT pg_temp.expect_error('sharing_event: UPDATE is rejected', $q$
  UPDATE sharing_event SET record_count = 99
  WHERE id = '20000000-0000-4000-8000-000000000071'
$q$, 'P0001', 'sharing_event is append-only; UPDATE is not permitted');

SELECT pg_temp.expect_error('sharing_event: DELETE is rejected', $q$
  DELETE FROM sharing_event WHERE id = '20000000-0000-4000-8000-000000000071'
$q$, 'P0001', 'sharing_event is append-only; DELETE is not permitted');

-- =====================================================================
-- 2. Inventory fixtures
-- =====================================================================
INSERT INTO building (id, name, addr_city, addr_state, addr_latitude, addr_longitude, src_system, trust_tier) VALUES
  ('20000000-0000-4000-8000-000000000101', 'Edifício Governança', 'São Paulo', 'SP', -23.5842317, -46.6812449, 'manual', 2),
  ('20000000-0000-4000-8000-000000000105', 'Edifício Vizinho', 'São Paulo', 'SP', -23.59, -46.69, 'manual', 2);

INSERT INTO unit (id, building_id, property_type, src_system, trust_tier) VALUES
  ('20000000-0000-4000-8000-000000000102', '20000000-0000-4000-8000-000000000101', 'apartment', 'manual', 2),
  ('20000000-0000-4000-8000-000000000104', '20000000-0000-4000-8000-000000000101', 'apartment', 'manual', 2);

INSERT INTO property (
  id, code, unit_id, building_id, transaction_type, property_status,
  asking_price_amount, asking_price_currency, src_system, trust_tier
) VALUES (
  '20000000-0000-4000-8000-000000000103', 'GOV-HISTORY',
  '20000000-0000-4000-8000-000000000102', '20000000-0000-4000-8000-000000000101',
  'sale', 'draft', 100000000, 'BRL', 'manual', 2
);

INSERT INTO party (id, tenant_id, party_type, name, src_system, trust_tier) VALUES
  ('20000000-0000-4000-8000-000000000111', '20000000-0000-4000-8000-000000000011', 'individual', 'Titular A', 'manual', 2),
  ('20000000-0000-4000-8000-000000000112', '20000000-0000-4000-8000-000000000011', 'individual', 'Titular B', 'manual', 2),
  ('20000000-0000-4000-8000-000000000113', '20000000-0000-4000-8000-000000000011', 'individual', 'Titular C', 'manual', 2),
  ('20000000-0000-4000-8000-000000000114', '20000000-0000-4000-8000-000000000011', 'individual', 'Titular D', 'manual', 2);

-- =====================================================================
-- 3. enforce_ownership_total and the ownership XOR
-- =====================================================================
SELECT pg_temp.expect_error('ownership: unit_id and property_id together violate the XOR', $q$
  INSERT INTO ownership (party_id, unit_id, property_id, ownership_pct, src_system, trust_tier)
  VALUES ('20000000-0000-4000-8000-000000000111', '20000000-0000-4000-8000-000000000102',
          '20000000-0000-4000-8000-000000000103', 10, 'manual', 2)
$q$, '23514', '%ownership_check%');

SELECT pg_temp.expect_error('ownership: neither unit_id nor property_id violates the XOR', $q$
  INSERT INTO ownership (party_id, ownership_pct, src_system, trust_tier)
  VALUES ('20000000-0000-4000-8000-000000000111', 10, 'manual', 2)
$q$, '23514', '%ownership_check%');

-- Positive control: 60% on the unit axis.
INSERT INTO ownership (id, party_id, unit_id, ownership_pct, src_system, trust_tier) VALUES
  ('20000000-0000-4000-8000-000000000121', '20000000-0000-4000-8000-000000000111',
   '20000000-0000-4000-8000-000000000102', 60, 'manual', 2);

SELECT pg_temp.expect_error('ownership: aggregate above 100 percent', $q$
  INSERT INTO ownership (party_id, unit_id, ownership_pct, src_system, trust_tier)
  VALUES ('20000000-0000-4000-8000-000000000112', '20000000-0000-4000-8000-000000000102', 50, 'manual', 2)
$q$, '23514', '%would reach 110 percent, exceeding 100%');

-- Exactly 100 is allowed.
INSERT INTO ownership (party_id, unit_id, ownership_pct, src_system, trust_tier) VALUES
  ('20000000-0000-4000-8000-000000000112', '20000000-0000-4000-8000-000000000102', 40, 'manual', 2);

-- An ownership that ended yesterday no longer counts: a 100% predecessor and
-- a 100% current owner coexist on the second unit.
INSERT INTO ownership (party_id, unit_id, ownership_pct, starts_at, ends_at, src_system, trust_tier) VALUES
  ('20000000-0000-4000-8000-000000000112', '20000000-0000-4000-8000-000000000104', 100,
   CURRENT_DATE - 400, CURRENT_DATE - 1, 'manual', 2);
INSERT INTO ownership (party_id, unit_id, ownership_pct, starts_at, src_system, trust_tier) VALUES
  ('20000000-0000-4000-8000-000000000113', '20000000-0000-4000-8000-000000000104', 100,
   CURRENT_DATE, 'manual', 2);
-- Control: the rule still bites on that unit for an open-ended share.
SELECT pg_temp.expect_error('ownership: expired share ignored, current shares still capped', $q$
  INSERT INTO ownership (party_id, unit_id, ownership_pct, src_system, trust_tier)
  VALUES ('20000000-0000-4000-8000-000000000111', '20000000-0000-4000-8000-000000000104', 10, 'manual', 2)
$q$, '23514', '%would reach 110 percent, exceeding 100%');
-- An ownership ending today is still in force and counts.
SELECT pg_temp.expect_error('ownership: share ending today still counts', $q$
  UPDATE ownership SET ends_at = CURRENT_DATE, ownership_pct = 100
  WHERE party_id = '20000000-0000-4000-8000-000000000112'
    AND unit_id = '20000000-0000-4000-8000-000000000104'
$q$, '23514', '%exceeding 100%');

-- =====================================================================
-- 4. enforce_property_building_matches_unit
-- =====================================================================
SELECT pg_temp.expect_error('property: building differs from the unit building', $q$
  INSERT INTO property (unit_id, building_id, transaction_type, src_system, trust_tier)
  VALUES ('20000000-0000-4000-8000-000000000102', '20000000-0000-4000-8000-000000000105', 'sale', 'manual', 2)
$q$, '23514', '%differs from unit.building_id%');

SELECT pg_temp.expect_error('property: UPDATE to a diverging building', $q$
  UPDATE property SET building_id = '20000000-0000-4000-8000-000000000105'
  WHERE id = '20000000-0000-4000-8000-000000000103'
$q$, '23514', '%differs from unit.building_id%');

-- Positive controls: NULL building (inherited) and the matching building.
INSERT INTO property (unit_id, building_id, transaction_type, src_system, trust_tier) VALUES
  ('20000000-0000-4000-8000-000000000102', NULL, 'rent', 'manual', 2),
  ('20000000-0000-4000-8000-000000000102', '20000000-0000-4000-8000-000000000101', 'rent', 'manual', 2);

-- =====================================================================
-- 5. money_amount domain (centavos 0 .. 2^53 - 1)
-- =====================================================================
SELECT pg_temp.expect_error('money_amount: negative amount', $q$
  INSERT INTO property (unit_id, transaction_type, asking_price_amount, src_system, trust_tier)
  VALUES ('20000000-0000-4000-8000-000000000102', 'sale', -1, 'manual', 2)
$q$, '23514', '%money_amount%');

SELECT pg_temp.expect_error('money_amount: above 2^53 - 1', $q$
  INSERT INTO property (unit_id, transaction_type, asking_price_amount, src_system, trust_tier)
  VALUES ('20000000-0000-4000-8000-000000000102', 'sale', 9007199254740992, 'manual', 2)
$q$, '23514', '%money_amount%');

SELECT pg_temp.expect_error('money_amount: negative offer amount', $q$
  INSERT INTO offer (property_id, amount) VALUES ('20000000-0000-4000-8000-000000000103', -100)
$q$, '23514', '%money_amount%');

-- Boundaries are accepted.
INSERT INTO property (unit_id, transaction_type, asking_price_amount, src_system, trust_tier) VALUES
  ('20000000-0000-4000-8000-000000000102', 'sale', 0, 'manual', 2),
  ('20000000-0000-4000-8000-000000000102', 'sale', 9007199254740991, 'manual', 2);

-- =====================================================================
-- 6. Automatic price/status history and append-only trails
-- =====================================================================
UPDATE property SET asking_price_amount = 120000000, updated_by = 'broker-7'
WHERE id = '20000000-0000-4000-8000-000000000103';

SELECT pg_temp.assert_true('price change recorded once with old/new amounts and provenance',
  (SELECT count(*) FROM price_history
   WHERE property_id = '20000000-0000-4000-8000-000000000103'
     AND old_amount = 100000000 AND new_amount = 120000000 AND currency = 'BRL'
     AND changed_by = 'broker-7' AND source_system = 'manual' AND trust_tier = 2) = 1);
SELECT pg_temp.assert_true('status unchanged, so no status_history row yet',
  (SELECT count(*) FROM status_history
   WHERE property_id = '20000000-0000-4000-8000-000000000103') = 0);

SET LOCAL pibras.change_reason = 'captação concluída';
UPDATE property SET property_status = 'available'
WHERE id = '20000000-0000-4000-8000-000000000103';
SELECT pg_temp.assert_true('status change recorded with the session reason',
  (SELECT count(*) FROM status_history
   WHERE property_id = '20000000-0000-4000-8000-000000000103'
     AND old_status = 'draft' AND new_status = 'available'
     AND reason = 'captação concluída') = 1);
SET LOCAL pibras.change_reason = '';

-- No-op writes and unrelated columns do not create history.
UPDATE property SET asking_price_amount = 120000000, property_status = 'available'
WHERE id = '20000000-0000-4000-8000-000000000103';
UPDATE property SET headline = 'Sem efeito no histórico'
WHERE id = '20000000-0000-4000-8000-000000000103';
SELECT pg_temp.assert_true('no-op updates add no history',
  (SELECT count(*) FROM price_history WHERE property_id = '20000000-0000-4000-8000-000000000103') = 1
  AND (SELECT count(*) FROM status_history WHERE property_id = '20000000-0000-4000-8000-000000000103') = 1);

-- One statement changing both columns writes one row in each trail.
UPDATE property SET asking_price_amount = 110000000, property_status = 'reserved'
WHERE id = '20000000-0000-4000-8000-000000000103';
SELECT pg_temp.assert_true('combined change writes one row per trail, reason empty -> NULL',
  (SELECT count(*) FROM price_history WHERE property_id = '20000000-0000-4000-8000-000000000103') = 2
  AND (SELECT count(*) FROM status_history WHERE property_id = '20000000-0000-4000-8000-000000000103'
       AND new_status = 'reserved' AND reason IS NULL) = 1);

SELECT pg_temp.expect_error('price_history: UPDATE is rejected', $q$
  UPDATE price_history SET new_amount = 1 WHERE property_id = '20000000-0000-4000-8000-000000000103'
$q$, 'P0001', 'price_history is append-only; UPDATE is not permitted');
SELECT pg_temp.expect_error('price_history: DELETE is rejected', $q$
  DELETE FROM price_history WHERE property_id = '20000000-0000-4000-8000-000000000103'
$q$, 'P0001', 'price_history is append-only; DELETE is not permitted');
SELECT pg_temp.expect_error('price_history: TRUNCATE is rejected', $q$
  TRUNCATE price_history
$q$, 'P0001', 'price_history is append-only; TRUNCATE is not permitted');

SELECT pg_temp.expect_error('status_history: UPDATE is rejected', $q$
  UPDATE status_history SET reason = 'reescrito' WHERE property_id = '20000000-0000-4000-8000-000000000103'
$q$, 'P0001', 'status_history is append-only; UPDATE is not permitted');
SELECT pg_temp.expect_error('status_history: DELETE is rejected', $q$
  DELETE FROM status_history WHERE property_id = '20000000-0000-4000-8000-000000000103'
$q$, 'P0001', 'status_history is append-only; DELETE is not permitted');
SELECT pg_temp.expect_error('status_history: TRUNCATE is rejected', $q$
  TRUNCATE status_history
$q$, 'P0001', 'status_history is append-only; TRUNCATE is not permitted');

-- A property with a trail is archived, never deleted (FK ON DELETE RESTRICT).
SELECT pg_temp.expect_error('property with history cannot be deleted', $q$
  DELETE FROM property WHERE id = '20000000-0000-4000-8000-000000000103'
$q$, '23503', '%violates foreign key constraint%_history%');

-- audit_log accepts the v0.2 'read' change type and is append-only.
INSERT INTO audit_log (entity_type, entity_id, field, change_type, actor) VALUES
  ('party', '20000000-0000-4000-8000-000000000111', 'tax_id', 'read', 'broker-7');
SELECT pg_temp.expect_error('audit_log: change_type outside the enum', $q$
  INSERT INTO audit_log (entity_type, entity_id, change_type)
  VALUES ('party', '20000000-0000-4000-8000-000000000111', 'upsert')
$q$, '22P02');
SELECT pg_temp.expect_error('audit_log: UPDATE is rejected', $q$
  UPDATE audit_log SET actor = 'someone-else' WHERE entity_id = '20000000-0000-4000-8000-000000000111'
$q$, 'P0001', 'audit_log is append-only; UPDATE is not permitted');
SELECT pg_temp.expect_error('audit_log: DELETE is rejected', $q$
  DELETE FROM audit_log WHERE entity_id = '20000000-0000-4000-8000-000000000111'
$q$, 'P0001', 'audit_log is append-only; DELETE is not permitted');
SELECT pg_temp.expect_error('audit_log: TRUNCATE is rejected', $q$
  TRUNCATE audit_log
$q$, 'P0001', 'audit_log is append-only; TRUNCATE is not permitted');
SELECT pg_temp.assert_true('audit_log row survived every rejected change',
  (SELECT count(*) FROM audit_log
   WHERE entity_id = '20000000-0000-4000-8000-000000000111'
     AND change_type = 'read' AND actor = 'broker-7') = 1);

-- =====================================================================
-- 7. Additional integrity rules
-- =====================================================================
-- document needs at least one subject.
INSERT INTO document (property_id, document_type) VALUES ('20000000-0000-4000-8000-000000000103', 'matricula');
SELECT pg_temp.expect_error('document without property, unit or owner', $q$
  INSERT INTO document (document_type) VALUES ('other')
$q$, '23514', '%document_has_subject%');

-- matricula is unique among surviving (non-duplicate) units.
INSERT INTO unit (id, matricula, property_type, src_system, trust_tier) VALUES
  ('20000000-0000-4000-8000-000000000131', 'MAT-GOV-1', 'house', 'manual', 2);
SELECT pg_temp.expect_error('unit: second surviving unit with the same matricula', $q$
  INSERT INTO unit (matricula, property_type, src_system, trust_tier)
  VALUES ('MAT-GOV-1', 'house', 'manual', 2)
$q$, '23505', '%uq_unit_matricula_survivor%');
INSERT INTO unit (matricula, duplicate_of_unit_id, property_type, src_system, trust_tier) VALUES
  ('MAT-GOV-1', '20000000-0000-4000-8000-000000000131', 'house', 'manual', 2);

-- An external id points to a single property.
INSERT INTO property_external_id (property_id, namespace, key, value) VALUES
  ('20000000-0000-4000-8000-000000000103', 'portal.example', 'listing_code', 'GOV-001');
SELECT pg_temp.expect_error('property_external_id reused by another property', $q$
  INSERT INTO property_external_id (property_id, namespace, key, value)
  SELECT id, 'portal.example', 'listing_code', 'GOV-001' FROM property
  WHERE unit_id = '20000000-0000-4000-8000-000000000102'
    AND id <> '20000000-0000-4000-8000-000000000103'
  LIMIT 1
$q$, '23505', '%uq_property_external_id_value%');

-- party.retention_policy_id is a real foreign key.
INSERT INTO retention_policy (id, tenant_id, name, retention_period_days, action_on_expiry) VALUES
  ('20000000-0000-4000-8000-000000000141', '20000000-0000-4000-8000-000000000011', 'Leads', 730, 'anonymize');
UPDATE party SET retention_policy_id = '20000000-0000-4000-8000-000000000141'
WHERE id = '20000000-0000-4000-8000-000000000111';
SELECT pg_temp.expect_error('party: unknown retention policy', $q$
  UPDATE party SET retention_policy_id = '20000000-0000-4000-8000-0000000009ff'
  WHERE id = '20000000-0000-4000-8000-000000000112'
$q$, '23503', '%party_retention_policy_id_fkey%');

-- media_asset.perceptual_hash follows the contract pattern.
INSERT INTO media_asset (scope, property_id, media_type, url, perceptual_hash) VALUES
  ('property', '20000000-0000-4000-8000-000000000103', 'photo', 'https://cdn.example.test/a.jpg', '0123456789abcdef');
SELECT pg_temp.expect_error('media_asset: perceptual_hash outside ^[0-9a-f]{16}$', $q$
  INSERT INTO media_asset (scope, property_id, media_type, url, perceptual_hash)
  VALUES ('property', '20000000-0000-4000-8000-000000000103', 'photo',
          'https://cdn.example.test/b.jpg', '0123456789ABCDEF')
$q$, '23514', '%perceptual_hash%');

-- subject_ref_hash keeps the DSAR proof after the subject is erased.
INSERT INTO data_subject_request (id, tenant_id, party_id, subject_ref_hash, request_type, due_at) VALUES
  ('20000000-0000-4000-8000-000000000151', '20000000-0000-4000-8000-000000000011',
   '20000000-0000-4000-8000-000000000114', 'subject-hash-d', 'deletion', now() + interval '15 days');
DELETE FROM party WHERE id = '20000000-0000-4000-8000-000000000114';
SELECT pg_temp.assert_true('DSAR keeps subject_ref_hash after party deletion',
  (SELECT count(*) FROM data_subject_request
   WHERE id = '20000000-0000-4000-8000-000000000151'
     AND party_id IS NULL AND subject_ref_hash = 'subject-hash-d') = 1);

-- A DSAR must stay linked to its subject: party_id or subject_ref_hash.
SELECT pg_temp.expect_error('data_subject_request: neither party_id nor subject_ref_hash', $q$
  INSERT INTO data_subject_request (tenant_id, party_id, subject_ref_hash, request_type, due_at)
  VALUES ('20000000-0000-4000-8000-000000000011', NULL, NULL, 'access', now() + interval '15 days')
$q$, '23514', '%data_subject_request_subject_link_check%');

-- automated_decision: a contract payload without subject is persistible, but
-- a decision that materially affects a subject must identify it.
INSERT INTO automated_decision (
  tenant_id, processing_purpose_id, legal_basis_assessment_id, model_ref,
  model_version, input_categories, outcome, solely_automated, review_status,
  review_request_ref, explanation_ref
) VALUES (
  '20000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000021',
  '20000000-0000-4000-8000-000000000031', 'model://lead-routing', '1.0.0',
  ARRAY['commercial_interest'], 'routed', true, 'requested',
  'review://111', 'explanation://111'
);
SELECT pg_temp.expect_error('automated_decision: material effect without subject', $q$
  INSERT INTO automated_decision (
    tenant_id, processing_purpose_id, legal_basis_assessment_id, model_ref,
    model_version, outcome, materially_affects_subject
  ) VALUES (
    '20000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000021',
    '20000000-0000-4000-8000-000000000031', 'model://credit', '1.0.0', 'denied', true)
$q$, '23514', '%automated_decision_material_subject%');

-- =====================================================================
-- 8. pibras_public_reader isolation
-- =====================================================================
INSERT INTO publication_channel (id, key, name, channel_type, active) VALUES
  ('20000000-0000-4000-8000-000000000201', 'gov_test_site', 'Site de teste (governança)', 'website', true);
INSERT INTO property (
  id, code, unit_id, building_id, transaction_type, property_status,
  asking_price_amount, asking_price_currency, published, src_system, trust_tier
) VALUES (
  '20000000-0000-4000-8000-000000000203', 'GOV-PUBLIC',
  '20000000-0000-4000-8000-000000000102', '20000000-0000-4000-8000-000000000101',
  'sale', 'available', 150000000, 'BRL', true, 'manual', 2
);
INSERT INTO listing (
  id, property_id, channel_id, transaction_type, price_display,
  address_display, listing_status, exposure_level
) VALUES (
  '20000000-0000-4000-8000-000000000202', '20000000-0000-4000-8000-000000000203',
  '20000000-0000-4000-8000-000000000201', 'sale', 'visible', 'full', 'published', 'public'
);

-- Catalog-level guarantees.
SELECT pg_temp.assert_true('property_public is a security_barrier view',
  (SELECT 'security_barrier=true' = ANY (reloptions) FROM pg_class
   WHERE oid = 'mbras.property_public'::regclass));
SELECT pg_temp.assert_true('pibras_public_reader may read property_public',
  has_table_privilege('pibras_public_reader', 'mbras.property_public', 'SELECT'));
SELECT pg_temp.assert_true('pibras_public_reader has no privilege on sensitive relations',
  NOT EXISTS (
    SELECT 1
    FROM unnest(ARRAY['owner', 'party', 'property', 'unit', 'property_full',
                      'sharing_event', 'audit_log', 'data_subject_request']) AS t(name),
         unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p(privilege)
    WHERE has_table_privilege('pibras_public_reader', 'mbras.' || t.name, p.privilege)
  ));

SET LOCAL ROLE pibras_public_reader;

DO $$
DECLARE
  visible BIGINT;
  leaked TEXT[] := '{}';
  rel_name TEXT;
BEGIN
  SELECT count(*) INTO visible
  FROM mbras.property_public
  WHERE id = '20000000-0000-4000-8000-000000000203';
  IF visible <> 1 THEN
    RAISE EXCEPTION 'pibras_public_reader cannot see the public property (rows: %)', visible;
  END IF;

  FOREACH rel_name IN ARRAY ARRAY['property_full', 'owner', 'party', 'property',
                                  'unit', 'sharing_event', 'audit_log', 'data_subject_request'] LOOP
    BEGIN
      EXECUTE format('SELECT 1 FROM mbras.%I LIMIT 1', rel_name);
      leaked := leaked || rel_name;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END LOOP;
  IF cardinality(leaked) > 0 THEN
    RAISE EXCEPTION 'pibras_public_reader could read restricted relations: %', leaked;
  END IF;
END
$$;

RESET ROLE;

ROLLBACK;
