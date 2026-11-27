-- ============================================================
-- Migration 118: lead_source_events legível só por admin (e owner) da própria empresa.
-- Nada é gravado (termina em ROLLBACK). Precisa do banco local migrado até a 118:
--   docker exec -i supabase_db_semprecrm psql -v ON_ERROR_STOP=1 -U postgres -d postgres < supabase/tests/lead_events_admin_only.sql
-- Nunca rode `supabase db reset`.
-- ============================================================
\set ON_ERROR_STOP on
BEGIN;
CREATE FUNCTION pg_temp.assert_eq(actual numeric, expected numeric, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF actual IS DISTINCT FROM expected THEN RAISE EXCEPTION 'FAIL: % (got %, want %)', label, actual, expected; END IF; END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;

INSERT INTO auth.users(id, email, raw_user_meta_data) VALUES
 ('11800000-0000-4000-8000-00000000000a', 'owner-a@le.test', '{"full_name":"Owner A"}'),
 ('11800000-0000-4000-8000-00000000000b', 'owner-b@le.test', '{"full_name":"Owner B"}'),
 ('11800000-0000-4000-8000-00000000000c', 'agent@le.test', '{"full_name":"Agent"}'),
 ('11800000-0000-4000-8000-00000000000e', 'admin@le.test', '{"full_name":"Admin"}');
CREATE TEMP TABLE ctx AS
SELECT (SELECT account_id FROM profiles WHERE user_id = '11800000-0000-4000-8000-00000000000a') AS acc_a,
       (SELECT account_id FROM profiles WHERE user_id = '11800000-0000-4000-8000-00000000000b') AS acc_b;
GRANT SELECT ON ctx TO authenticated;
UPDATE profiles SET account_id = (SELECT acc_a FROM ctx), account_role = 'agent' WHERE user_id = '11800000-0000-4000-8000-00000000000c';
UPDATE profiles SET account_id = (SELECT acc_a FROM ctx), account_role = 'admin' WHERE user_id = '11800000-0000-4000-8000-00000000000e';

WITH s AS (
  INSERT INTO lead_sources(account_id, name, token) VALUES
    ((SELECT acc_a FROM ctx), 'Form A', repeat('a', 64)), ((SELECT acc_b FROM ctx), 'Form B', repeat('b', 64))
  RETURNING id, account_id)
INSERT INTO lead_source_events(account_id, source_id, status, payload)
SELECT account_id, id, 'ok', '{"name":"Lead","phone":"5511999999999"}' FROM s;

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11800000-0000-4000-8000-00000000000c', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM lead_source_events), 0, 'agent reads no lead events');
SELECT set_config('request.jwt.claim.sub', '11800000-0000-4000-8000-00000000000e', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM lead_source_events), 1, 'admin reads only its own company events');
SELECT set_config('request.jwt.claim.sub', '11800000-0000-4000-8000-00000000000a', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM lead_source_events), 1, 'owner reads its own company events');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);

ROLLBACK;
SELECT 'lead_events_admin_only.sql: all assertions passed' AS result;
