\set ON_ERROR_STOP on

BEGIN;
SET search_path TO mbras, public;

INSERT INTO building (
  id, name, addr_city, addr_state, addr_latitude, addr_longitude,
  amenities, src_system, trust_tier
) VALUES (
  '10000000-0000-4000-8000-000000000001', 'Edifício Teste', 'São Paulo', 'SP',
  -23.5842317, -46.6812449, ARRAY['piscina'], 'manual', 2
);

INSERT INTO unit (
  id, building_id, property_type, usable_area_m2, bedrooms,
  src_system, trust_tier
) VALUES (
  '10000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000001',
  'apartment', 220, 3, 'manual', 2
);

INSERT INTO property (
  id, code, unit_id, building_id, transaction_type, property_status,
  availability, asking_price_amount, asking_price_currency, published,
  src_system, trust_tier
) VALUES (
  '10000000-0000-4000-8000-000000000003', 'PUBLIC-TEST',
  '10000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000001',
  'sale', 'available', 'available', 1750000000, 'BRL', true, 'manual', 2
);

INSERT INTO publication_channel (id, key, name, channel_type, active)
VALUES (
  '10000000-0000-4000-8000-000000000004',
  'public_test', 'Canal público de teste', 'website', true
);

INSERT INTO listing (
  id, property_id, channel_id, transaction_type, price_display,
  address_display, listing_status, exposure_level
) VALUES (
  '10000000-0000-4000-8000-000000000005',
  '10000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000004',
  'sale', 'visible', 'full', 'published', 'public'
);

DO $$
DECLARE projected RECORD;
BEGIN
  SELECT * INTO STRICT projected
  FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000003';

  IF projected.latitude_approx <> -23.58 OR projected.longitude_approx <> -46.68 THEN
    RAISE EXCEPTION 'public coordinates were not reduced: %, %',
      projected.latitude_approx, projected.longitude_approx;
  END IF;
  IF projected.asking_price_amount <> 1750000000 OR projected.building_name <> 'Edifício Teste' THEN
    RAISE EXCEPTION 'public price/building projection is incorrect';
  END IF;
END;
$$;

-- Base-table updates must appear immediately; no materialized-view refresh.
UPDATE building
SET addr_latitude = -23.5967, addr_longitude = -46.6941
WHERE id = '10000000-0000-4000-8000-000000000001';

DO $$
DECLARE projected RECORD;
BEGIN
  SELECT * INTO STRICT projected FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000003';
  IF projected.latitude_approx <> -23.60 OR projected.longitude_approx <> -46.69 THEN
    RAISE EXCEPTION 'public projection is stale: %, %',
      projected.latitude_approx, projected.longitude_approx;
  END IF;
END;
$$;

UPDATE listing
SET price_display = 'on_request', address_display = 'hidden'
WHERE id = '10000000-0000-4000-8000-000000000005';

DO $$
DECLARE projected RECORD;
BEGIN
  SELECT * INTO STRICT projected FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000003';
  IF projected.asking_price_amount IS NOT NULL OR projected.asking_price_currency IS NOT NULL THEN
    RAISE EXCEPTION 'on_request listing exposed price';
  END IF;
  IF projected.city IS NOT NULL OR projected.state IS NOT NULL
     OR projected.neighborhood_id IS NOT NULL
     OR projected.latitude_approx IS NOT NULL OR projected.longitude_approx IS NOT NULL
     OR projected.building_name IS NOT NULL THEN
    RAISE EXCEPTION 'hidden listing exposed location';
  END IF;
END;
$$;

-- Single building_name contract (R5-07): address_display = 'approximate' keeps
-- city/state/neighborhood and the 2-decimal coordinates but nulls
-- building_name, because the building name reveals the exact address. The same
-- rule is enforced by scripts/validate_conformance.py (DDL token + projection
-- and feed executors). The positive control (full -> name visible) is the first
-- assertion of this file and is repeated here on the same row.
UPDATE listing
SET price_display = 'visible', address_display = 'approximate'
WHERE id = '10000000-0000-4000-8000-000000000005';

DO $$
DECLARE projected RECORD;
BEGIN
  SELECT * INTO STRICT projected FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000003';
  IF projected.building_name IS NOT NULL THEN
    RAISE EXCEPTION 'approximate listing exposed building_name %', projected.building_name;
  END IF;
  IF projected.city IS DISTINCT FROM 'São Paulo' OR projected.state IS DISTINCT FROM 'SP'
     OR projected.latitude_approx IS DISTINCT FROM -23.60
     OR projected.longitude_approx IS DISTINCT FROM -46.69 THEN
    RAISE EXCEPTION 'approximate listing must keep city/state and reduced coordinates: % % % %',
      projected.city, projected.state, projected.latitude_approx, projected.longitude_approx;
  END IF;

  UPDATE listing SET address_display = 'full'
  WHERE id = '10000000-0000-4000-8000-000000000005';
  SELECT * INTO STRICT projected FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000003';
  IF projected.building_name IS DISTINCT FROM 'Edifício Teste' THEN
    RAISE EXCEPTION 'building_name control: full listing must expose the building name, got %',
      projected.building_name;
  END IF;
END;
$$;

-- NULL/restricted exposure is fail-closed.
UPDATE listing
SET exposure_level = NULL, address_display = 'approximate'
WHERE id = '10000000-0000-4000-8000-000000000005';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM property_public WHERE id = '10000000-0000-4000-8000-000000000003') THEN
    RAISE EXCEPTION 'NULL exposure listing entered property_public';
  END IF;
END;
$$;

UPDATE listing SET exposure_level = 'restricted'
WHERE id = '10000000-0000-4000-8000-000000000005';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM property_public WHERE id = '10000000-0000-4000-8000-000000000003') THEN
    RAISE EXCEPTION 'restricted listing entered property_public';
  END IF;
END;
$$;

UPDATE listing SET exposure_level = 'public'
WHERE id = '10000000-0000-4000-8000-000000000005';
UPDATE property SET published = false
WHERE id = '10000000-0000-4000-8000-000000000003';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM property_public WHERE id = '10000000-0000-4000-8000-000000000003') THEN
    RAISE EXCEPTION 'revoked property remained public';
  END IF;
END;
$$;

-- =====================================================================
-- Filter coverage (E5-02). Each scenario uses its own property so a
-- regression in one filter cannot be masked by state from another, and
-- each negative is paired with a positive control proving that the filter
-- under test, not some other predicate, is what suppresses the row.
-- building_name under address_display = 'approximate' is asserted NULL above.
-- =====================================================================

INSERT INTO publication_channel (id, key, name, channel_type, active) VALUES
  ('10000000-0000-4000-8000-000000000011', 'inactive_test', 'Canal inativo de teste', 'portal', false),
  ('10000000-0000-4000-8000-000000000012', 'secondary_test', 'Canal secundário de teste', 'portal', true),
  ('10000000-0000-4000-8000-000000000013', 'tertiary_test', 'Canal terciário de teste', 'website', true);

INSERT INTO property (
  id, code, unit_id, building_id, transaction_type, property_status,
  availability, asking_price_amount, asking_price_currency, published,
  src_system, trust_tier
) VALUES
  ('10000000-0000-4000-8000-000000000101', 'STATUS-TEST',
   '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
   'sale', 'available', 'available', 1750000000, 'BRL', true, 'manual', 2),
  ('10000000-0000-4000-8000-000000000201', 'CHANNEL-TEST',
   '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
   'sale', 'available', 'available', 1750000000, 'BRL', true, 'manual', 2),
  ('10000000-0000-4000-8000-000000000301', 'EXPIRY-TEST',
   '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
   'sale', 'available', 'available', 1750000000, 'BRL', true, 'manual', 2),
  ('10000000-0000-4000-8000-000000000401', 'OVERRIDE-TEST',
   '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
   'sale', 'available', 'available', 1750000000, 'BRL', true, 'manual', 2),
  ('10000000-0000-4000-8000-000000000501', 'MULTI-LISTING-TEST',
   '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
   'sale', 'available', 'available', 1750000000, 'BRL', true, 'manual', 2);

-- 1. Unpublishable property_status values are suppressed.
INSERT INTO listing (
  id, property_id, channel_id, transaction_type, price_display,
  address_display, listing_status, exposure_level
) VALUES (
  '10000000-0000-4000-8000-000000000102',
  '10000000-0000-4000-8000-000000000101',
  '10000000-0000-4000-8000-000000000004',
  'sale', 'visible', 'full', 'published', 'public'
);

DO $$
DECLARE status_value property_status;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM property_public WHERE id = '10000000-0000-4000-8000-000000000101') THEN
    RAISE EXCEPTION 'status control: available property is not public';
  END IF;
  FOREACH status_value IN ARRAY ARRAY['draft', 'off_market', 'archived']::property_status[] LOOP
    UPDATE property SET property_status = status_value
    WHERE id = '10000000-0000-4000-8000-000000000101';
    IF EXISTS (SELECT 1 FROM property_public WHERE id = '10000000-0000-4000-8000-000000000101') THEN
      RAISE EXCEPTION 'property_status % entered property_public', status_value;
    END IF;
  END LOOP;
  UPDATE property SET property_status = 'under_offer'
  WHERE id = '10000000-0000-4000-8000-000000000101';
  IF NOT EXISTS (SELECT 1 FROM property_public WHERE id = '10000000-0000-4000-8000-000000000101') THEN
    RAISE EXCEPTION 'publishable property_status under_offer was suppressed';
  END IF;
END;
$$;

-- 2. A listing on an inactive channel is not public.
INSERT INTO listing (
  id, property_id, channel_id, transaction_type, price_display,
  address_display, listing_status, exposure_level
) VALUES (
  '10000000-0000-4000-8000-000000000202',
  '10000000-0000-4000-8000-000000000201',
  '10000000-0000-4000-8000-000000000011',
  'sale', 'visible', 'full', 'published', 'public'
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM property_public WHERE id = '10000000-0000-4000-8000-000000000201') THEN
    RAISE EXCEPTION 'listing on inactive channel entered property_public';
  END IF;
  UPDATE publication_channel SET active = true
  WHERE id = '10000000-0000-4000-8000-000000000011';
  IF NOT EXISTS (SELECT 1 FROM property_public WHERE id = '10000000-0000-4000-8000-000000000201') THEN
    RAISE EXCEPTION 'channel control: listing on reactivated channel is not public';
  END IF;
  UPDATE publication_channel SET active = false
  WHERE id = '10000000-0000-4000-8000-000000000011';
END;
$$;

-- 3. An expired listing is not public.
INSERT INTO listing (
  id, property_id, channel_id, transaction_type, price_display,
  address_display, listing_status, exposure_level, expires_at
) VALUES (
  '10000000-0000-4000-8000-000000000302',
  '10000000-0000-4000-8000-000000000301',
  '10000000-0000-4000-8000-000000000004',
  'sale', 'visible', 'full', 'published', 'public', now() - interval '1 day'
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM property_public WHERE id = '10000000-0000-4000-8000-000000000301') THEN
    RAISE EXCEPTION 'expired listing entered property_public';
  END IF;
  UPDATE listing SET expires_at = now() + interval '1 day'
  WHERE id = '10000000-0000-4000-8000-000000000302';
  IF NOT EXISTS (SELECT 1 FROM property_public WHERE id = '10000000-0000-4000-8000-000000000301') THEN
    RAISE EXCEPTION 'expiry control: unexpired listing is not public';
  END IF;
END;
$$;

-- 4. display_price_* overrides the asking price only when price is visible.
INSERT INTO listing (
  id, property_id, channel_id, transaction_type, price_display,
  display_price_amount, display_price_currency,
  address_display, listing_status, exposure_level
) VALUES (
  '10000000-0000-4000-8000-000000000402',
  '10000000-0000-4000-8000-000000000401',
  '10000000-0000-4000-8000-000000000004',
  'sale', 'visible', 1690000000, 'USD', 'full', 'published', 'public'
);

DO $$
DECLARE projected RECORD;
BEGIN
  SELECT * INTO STRICT projected FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000401';
  IF projected.asking_price_amount IS DISTINCT FROM 1690000000
     OR projected.asking_price_currency IS DISTINCT FROM 'USD' THEN
    RAISE EXCEPTION 'display price override not applied: % %',
      projected.asking_price_amount, projected.asking_price_currency;
  END IF;

  UPDATE listing SET price_display = 'on_request'
  WHERE id = '10000000-0000-4000-8000-000000000402';
  SELECT * INTO STRICT projected FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000401';
  IF projected.asking_price_amount IS NOT NULL OR projected.asking_price_currency IS NOT NULL THEN
    RAISE EXCEPTION 'on_request listing leaked display price override';
  END IF;

  UPDATE listing
  SET price_display = 'visible', display_price_amount = NULL, display_price_currency = NULL
  WHERE id = '10000000-0000-4000-8000-000000000402';
  SELECT * INTO STRICT projected FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000401';
  IF projected.asking_price_amount IS DISTINCT FROM 1750000000
     OR projected.asking_price_currency IS DISTINCT FROM 'BRL' THEN
    RAISE EXCEPTION 'visible listing without override did not fall back to asking price';
  END IF;
END;
$$;

-- 5. Multiple listings: a newer non-public listing never suppresses or leaks
--    into an older public one; the most recent public listing prevails.
--    updated_at is set explicitly on insert (the touch trigger only fires on
--    UPDATE, where it stamps the transaction timestamp).
INSERT INTO listing (
  id, property_id, channel_id, transaction_type, price_display,
  display_price_amount, display_price_currency, address_display,
  listing_status, exposure_level, updated_at
) VALUES
  ('10000000-0000-4000-8000-000000000502', '10000000-0000-4000-8000-000000000501',
   '10000000-0000-4000-8000-000000000004', 'sale', 'visible', 1500000000, 'BRL',
   'hidden', 'published', 'public', now() - interval '2 days'),
  ('10000000-0000-4000-8000-000000000503', '10000000-0000-4000-8000-000000000501',
   '10000000-0000-4000-8000-000000000012', 'sale', 'visible', 1400000000, 'BRL',
   'full', 'published', 'restricted', now() - interval '1 hour'),
  ('10000000-0000-4000-8000-000000000504', '10000000-0000-4000-8000-000000000501',
   '10000000-0000-4000-8000-000000000013', 'sale', 'visible', 1300000000, 'BRL',
   'full', 'paused', 'public', now() - interval '1 minute');

DO $$
DECLARE projected RECORD;
BEGIN
  SELECT * INTO STRICT projected FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000501';
  IF projected.asking_price_amount IS DISTINCT FROM 1500000000 THEN
    RAISE EXCEPTION 'newer non-public listing leaked price %', projected.asking_price_amount;
  END IF;
  IF projected.city IS NOT NULL OR projected.latitude_approx IS NOT NULL THEN
    RAISE EXCEPTION 'newer non-public full-address listing leaked location';
  END IF;

  -- The restricted listing becomes public; the UPDATE stamps it as newest.
  UPDATE listing SET exposure_level = 'public'
  WHERE id = '10000000-0000-4000-8000-000000000503';
  SELECT * INTO STRICT projected FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000501';
  IF projected.asking_price_amount IS DISTINCT FROM 1400000000 OR projected.city IS NULL THEN
    RAISE EXCEPTION 'most recent public listing did not prevail: % %',
      projected.asking_price_amount, projected.city;
  END IF;

  -- An archived listing record is not a candidate; the older public one returns.
  UPDATE listing SET record_state = 'archived'
  WHERE id = '10000000-0000-4000-8000-000000000503';
  SELECT * INTO STRICT projected FROM property_public
  WHERE id = '10000000-0000-4000-8000-000000000501';
  IF projected.asking_price_amount IS DISTINCT FROM 1500000000 OR projected.city IS NOT NULL THEN
    RAISE EXCEPTION 'archived listing record remained the public candidate';
  END IF;

  IF (SELECT count(*) FROM property_public WHERE id = '10000000-0000-4000-8000-000000000501') <> 1 THEN
    RAISE EXCEPTION 'property_public must emit exactly one row per property';
  END IF;
END;
$$;

-- 6. The view's column set is exactly the public allowlist (PUBLIC_SURFACE in
--    scripts/export_schema_org.py); restricted columns never appear.
DO $$
DECLARE
  allowlist text[] := ARRAY[
    'id', 'code', 'transaction_type', 'property_status', 'availability',
    'asking_price_amount', 'asking_price_currency', 'property_type',
    'usable_area_m2', 'total_area_m2', 'bedrooms', 'suites', 'bathrooms',
    'parking_spaces', 'sun_orientation', 'view_type', 'city', 'state',
    'neighborhood_id', 'latitude_approx', 'longitude_approx',
    'building_name', 'amenities', 'updated_at'
  ];
  column_count integer;
  unexpected text[];
  restricted text[];
BEGIN
  SELECT count(*) INTO column_count
  FROM information_schema.columns
  WHERE table_schema = 'mbras' AND table_name = 'property_public';
  IF column_count = 0 THEN
    RAISE EXCEPTION 'property_public has no columns in information_schema';
  END IF;

  SELECT array_agg(column_name::text ORDER BY column_name) INTO unexpected
  FROM information_schema.columns
  WHERE table_schema = 'mbras' AND table_name = 'property_public'
    AND column_name::text <> ALL (allowlist);
  IF unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'property_public exposes columns outside the public allowlist: %', unexpected;
  END IF;

  SELECT array_agg(column_name::text ORDER BY column_name) INTO restricted
  FROM information_schema.columns
  WHERE table_schema = 'mbras' AND table_name = 'property_public'
    AND column_name::text ~ '(min_accepted|matricula|owner|intelligence|tax_id|addr_|_internal|score|^latitude$|^longitude$)';
  IF restricted IS NOT NULL THEN
    RAISE EXCEPTION 'property_public exposes restricted columns: %', restricted;
  END IF;
END;
$$;

ROLLBACK;
