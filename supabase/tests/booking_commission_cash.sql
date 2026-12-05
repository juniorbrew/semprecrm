-- ============================================================
-- Migration 119 (comissão + caixa do dia): percent CHECKs, the commission trigger (frozen value,
-- per-service override, deposit in the base), who sees which commission, the cash-day summary
-- (account time zone), the drawer check and the AG019 block. Nothing is committed (ends in ROLLBACK).
-- Needs 117 and 119 applied (each has its own BEGIN/COMMIT, so apply them first):
--   docker exec -i supabase_db_semprecrm psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/migrations/119_booking_commission_cash.sql
--   docker exec -i supabase_db_semprecrm psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/booking_commission_cash.sql
-- Round trip: apply, test, supabase/rollback/119_rollback.sql, apply, test again. Never `supabase db reset`.
-- ============================================================
\set ON_ERROR_STOP on
BEGIN;
CREATE FUNCTION pg_temp.assert_true(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %', label; END IF; END $$;
CREATE FUNCTION pg_temp.assert_eq(actual numeric, expected numeric, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF actual IS DISTINCT FROM expected THEN RAISE EXCEPTION 'FAIL: % (got %, want %)', label, actual, expected; END IF; END $$;
CREATE FUNCTION pg_temp.fails(stmt text, state text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = state THEN RETURN; END IF;
    RAISE EXCEPTION 'FAIL (wrong error % / %): %', SQLSTATE, SQLERRM, label;
  END;
  RAISE EXCEPTION 'FAIL (accepted): %', label;
END $$;
CREATE FUNCTION pg_temp.ok(stmt text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'FAIL (refused: % / %): %', SQLSTATE, SQLERRM, label;
  END;
END $$;

-- ---------- fixtures: A has owner, admin, two agents (one per professional), viewer; B has an owner ----------
INSERT INTO auth.users(id, email, raw_user_meta_data) VALUES
 ('11900000-0000-4000-8000-0000000000a1', 'owner-a@com.test', '{"full_name":"Owner A"}'),
 ('11900000-0000-4000-8000-0000000000a2', 'admin-a@com.test', '{"full_name":"Admin A"}'),
 ('11900000-0000-4000-8000-0000000000a3', 'agent1-a@com.test', '{"full_name":"Agent 1"}'),
 ('11900000-0000-4000-8000-0000000000a4', 'viewer-a@com.test', '{"full_name":"Viewer A"}'),
 ('11900000-0000-4000-8000-0000000000a5', 'agent2-a@com.test', '{"full_name":"Agent 2"}'),
 ('11900000-0000-4000-8000-0000000000b1', 'owner-b@com.test', '{"full_name":"Owner B"}');
CREATE TEMP TABLE t AS
SELECT (SELECT account_id FROM profiles WHERE user_id = '11900000-0000-4000-8000-0000000000a1') AS acc_a,
       (SELECT account_id FROM profiles WHERE user_id = '11900000-0000-4000-8000-0000000000b1') AS acc_b,
       NULL::uuid AS contact_a, NULL::uuid AS contact_b, NULL::uuid AS svc1, NULL::uuid AS svc2, NULL::uuid AS svc_b,
       NULL::uuid AS res1, NULL::uuid AS res2, NULL::uuid AS res3, NULL::uuid AS res_b;
GRANT SELECT ON t TO anon, authenticated, service_role;
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'admin'  WHERE user_id = '11900000-0000-4000-8000-0000000000a2';
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'agent'  WHERE user_id = '11900000-0000-4000-8000-0000000000a3';
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'viewer' WHERE user_id = '11900000-0000-4000-8000-0000000000a4';
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'agent'  WHERE user_id = '11900000-0000-4000-8000-0000000000a5';

DO $$
DECLARE v_c uuid; v_s1 uuid; v_s2 uuid; v_r1 uuid; v_r2 uuid; v_r3 uuid; v_sb uuid; v_rb uuid; v_cb uuid;
BEGIN
  INSERT INTO contacts(user_id, account_id, phone, name)
    SELECT '11900000-0000-4000-8000-0000000000a1', acc_a, '+5511977910001', 'Cliente A' FROM t RETURNING id INTO v_c;
  INSERT INTO contacts(user_id, account_id, phone, name)
    SELECT '11900000-0000-4000-8000-0000000000b1', acc_b, '+5511977920002', 'Cliente B' FROM t RETURNING id INTO v_cb;
  INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) SELECT acc_a, 'Corte', 30, 10000 FROM t RETURNING id INTO v_s1;
  INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) SELECT acc_a, 'Barba', 30, 3333 FROM t RETURNING id INTO v_s2;
  INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) SELECT acc_b, 'Corte B', 30, 5000 FROM t RETURNING id INTO v_sb;
  -- res1: 10% default. res2: 20% default, 50% on Corte. res3: no percent at all.
  INSERT INTO agenda_resources(account_id, name, user_id, commission_percent) SELECT acc_a, 'Prof 1', '11900000-0000-4000-8000-0000000000a3', 10 FROM t RETURNING id INTO v_r1;
  INSERT INTO agenda_resources(account_id, name, user_id, commission_percent) SELECT acc_a, 'Prof 2', '11900000-0000-4000-8000-0000000000a5', 20 FROM t RETURNING id INTO v_r2;
  INSERT INTO agenda_resources(account_id, name) SELECT acc_a, 'Prof 3' FROM t RETURNING id INTO v_r3;
  INSERT INTO agenda_resources(account_id, name, user_id, commission_percent) SELECT acc_b, 'Prof B', '11900000-0000-4000-8000-0000000000b1', 30 FROM t RETURNING id INTO v_rb;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id, commission_percent) SELECT v_r1, v_s1, acc_a, NULL FROM t;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id, commission_percent) SELECT v_r1, v_s2, acc_a, NULL FROM t;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id, commission_percent) SELECT v_r2, v_s1, acc_a, 50 FROM t;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id, commission_percent) SELECT v_r2, v_s2, acc_a, NULL FROM t;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id) SELECT v_r3, v_s1, acc_a FROM t;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id) SELECT v_rb, v_sb, acc_b FROM t;
  UPDATE t SET contact_a = v_c, contact_b = v_cb, svc1 = v_s1, svc2 = v_s2, svc_b = v_sb, res1 = v_r1, res2 = v_r2, res3 = v_r3, res_b = v_rb;
END $$;

-- Appointments (2030-01-07 is a Monday; each on its own hour so nothing overlaps).
CREATE TEMP TABLE ev AS
SELECT l.label, (agenda_book_appointment(t.acc_a, l.svc, l.res, t.contact_a, l.ts::timestamptz)).id AS id
  FROM t, LATERAL (VALUES
    ('r1a', t.svc1, t.res1, '2030-01-07 12:00+00'), ('r1b', t.svc1, t.res1, '2030-01-07 14:00+00'), ('dp', t.svc1, t.res1, '2030-01-07 16:00+00'),
    ('r2a', t.svc1, t.res2, '2030-01-07 12:00+00'), ('r2b', t.svc2, t.res2, '2030-01-07 14:00+00'),
    ('np',  t.svc1, t.res3, '2030-01-07 12:00+00'),
    ('c1',  t.svc1, t.res1, '2030-01-08 12:00+00'), ('c2', t.svc1, t.res1, '2030-01-08 14:00+00'), ('c3', t.svc1, t.res1, '2030-01-08 16:00+00'),
    ('d1',  t.svc1, t.res1, '2030-01-09 12:00+00'), ('d2', t.svc1, t.res1, '2030-01-09 14:00+00'),
    ('x1',  t.svc1, t.res1, '2030-01-10 12:00+00'), ('x2', t.svc1, t.res1, '2030-01-10 14:00+00'), ('x3', t.svc1, t.res1, '2030-01-10 16:00+00')) AS l(label, svc, res, ts)
UNION ALL
SELECT 'b', (agenda_book_appointment(t.acc_b, t.svc_b, t.res_b, t.contact_b, '2030-01-07 12:00+00')).id FROM t;
GRANT SELECT ON ev TO anon, authenticated, service_role;
CREATE FUNCTION pg_temp.ev(l text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ev WHERE label = l $$;
-- Close an appointment of A as `actor` (suffix of the fixture uuid: a1 owner, a2 admin, a3 agent...). Run as service_role.
CREATE FUNCTION pg_temp.cl(lbl text, actor text, items jsonb, disc int, pays jsonb) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.booking_close_appointment((SELECT acc_a FROM t), pg_temp.ev(lbl), ('11900000-0000-4000-8000-0000000000' || actor)::uuid, items, disc, pays);
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;

-- ================= percent CHECKs =================
SELECT pg_temp.fails(format($q$UPDATE agenda_resources SET commission_percent = -0.01 WHERE id = %L$q$, (SELECT res1 FROM t)), '23514', 'percent below 0');
SELECT pg_temp.fails(format($q$UPDATE agenda_resources SET commission_percent = 100.01 WHERE id = %L$q$, (SELECT res1 FROM t)), '23514', 'percent above 100');
SELECT pg_temp.fails(format($q$UPDATE agenda_resource_services SET commission_percent = 101 WHERE resource_id = %L$q$, (SELECT res1 FROM t)), '23514', 'service percent above 100');
SELECT pg_temp.ok(format($q$UPDATE agenda_resources SET commission_percent = 100 WHERE id = %L$q$, (SELECT res3 FROM t)), '100 is allowed');
SELECT pg_temp.ok(format($q$UPDATE agenda_resources SET commission_percent = NULL WHERE id = %L$q$, (SELECT res3 FROM t)), 'empty means no commission');
SELECT pg_temp.ok(format($q$UPDATE agenda_resources SET commission_percent = 12.34 WHERE id = %L$q$, (SELECT res1 FROM t)), 'two decimals');
SELECT pg_temp.assert_eq((SELECT commission_percent FROM agenda_resources WHERE id = (SELECT res1 FROM t)), 12.34, 'stored with two decimals');
UPDATE agenda_resources SET commission_percent = 10 WHERE id = (SELECT res1 FROM t);

-- ================= the trigger fills the commission at closing =================
SET LOCAL ROLE service_role;
-- r1a: items 12000 - discount 2000 = base 10000; res1 10%.
SELECT pg_temp.cl('r1a', 'a3', '[{"label":"Corte","cents":10000},{"label":"Gel","cents":2000}]', 2000, '[{"method":"pix","cents":10000}]');
SELECT pg_temp.cl('r1b', 'a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"card","cents":5000}]');
RESET ROLE;
-- dp: a paid deposit is part of the base (items 5000, deposit 1500, 3500 at the counter): 10% of 5000.
INSERT INTO booking_deposits(account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, expires_at, paid_at)
  SELECT acc_a, pg_temp.ev('dp'), contact_a, 'pay_dp', 'cus_a', 1500, 'paid', now(), now() FROM t;
SET LOCAL ROLE service_role;
SELECT pg_temp.cl('dp', 'a2', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":3500}]');
-- r2a: res2 has 50% on Corte (beats the 20% default): items 10000 - 1000 = 9000 -> 4500.
SELECT pg_temp.cl('r2a', 'a5', '[{"label":"Corte","cents":10000}]', 1000, '[{"method":"cash","cents":9000}]');
-- r2b: Barba has no override: the 20% default; 3333 * 20% = 666.6 -> rounded down to 666.
SELECT pg_temp.cl('r2b', 'a5', '[{"label":"Barba","cents":3333}]', 0, '[{"method":"pix","cents":3333}]');
-- np: res3 has no percent: commission 0 and percent NULL.
SELECT pg_temp.cl('np', 'a2', '[{"label":"Corte","cents":10000}]', 0, '[{"method":"cash","cents":10000}]');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT commission_percent = 10 AND commission_cents = 1000 AND resource_id = (SELECT res1 FROM t) FROM booking_closings WHERE event_id = pg_temp.ev('r1a')), 'default percent, base = items - discount');
SELECT pg_temp.assert_eq((SELECT commission_cents FROM booking_closings WHERE event_id = pg_temp.ev('r1b')), 500, 'r1b 10% of 5000');
SELECT pg_temp.assert_true((SELECT commission_cents = 500 AND deposit_cents = 1500 AND total_cents = 3500 FROM booking_closings WHERE event_id = pg_temp.ev('dp')), 'the deposit is part of the base');
SELECT pg_temp.assert_true((SELECT commission_percent = 50 AND commission_cents = 4500 FROM booking_closings WHERE event_id = pg_temp.ev('r2a')), 'the per-service percent beats the default');
SELECT pg_temp.assert_true((SELECT commission_percent = 20 AND commission_cents = 666 FROM booking_closings WHERE event_id = pg_temp.ev('r2b')), 'rounded down');
SELECT pg_temp.assert_true((SELECT commission_percent IS NULL AND commission_cents = 0 AND resource_id = (SELECT res3 FROM t) FROM booking_closings WHERE event_id = pg_temp.ev('np')), 'no percent: no commission');

-- A forged value on INSERT is overwritten; an UPDATE of the frozen columns is refused.
DELETE FROM booking_closings WHERE event_id = pg_temp.ev('np');
INSERT INTO booking_closings(account_id, event_id, items, discount_cents, deposit_cents, total_cents, payments, resource_id, commission_percent, commission_cents)
  SELECT acc_a, pg_temp.ev('np'), '[{"label":"Corte","cents":1000}]', 0, 0, 1000, '[{"method":"cash","cents":1000}]', res1, 99, 99999 FROM t;
SELECT pg_temp.assert_true((SELECT commission_percent IS NULL AND commission_cents = 0 AND resource_id = (SELECT res3 FROM t) FROM booking_closings WHERE event_id = pg_temp.ev('np')), 'the trigger overwrites what the caller sent');
SELECT pg_temp.fails(format($q$UPDATE booking_closings SET commission_cents = 1 WHERE event_id = %L$q$, pg_temp.ev('r1a')), '23514', 'commission cents are frozen');
SELECT pg_temp.fails(format($q$UPDATE booking_closings SET commission_percent = 1 WHERE event_id = %L$q$, pg_temp.ev('r1a')), '23514', 'commission percent is frozen');
SELECT pg_temp.fails(format($q$UPDATE booking_closings SET resource_id = %L WHERE event_id = %L$q$, (SELECT res2 FROM t), pg_temp.ev('r1a')), '23514', 'the professional is frozen');

-- ================= the past does not change when the percent changes =================
SELECT pg_temp.assert_eq((SELECT sum(commission_cents) FROM booking_closings WHERE resource_id = (SELECT res1 FROM t)), 2000, 'res1 before: 1000 + 500 + 500');
UPDATE agenda_resources SET commission_percent = 90 WHERE id = (SELECT res1 FROM t);
SELECT pg_temp.assert_eq((SELECT sum(commission_cents) FROM booking_closings WHERE resource_id = (SELECT res1 FROM t)), 2000, 'res1 after raising the percent: the past is the same');
-- reopened closings do not count; the new closing uses the new percent
SET LOCAL ROLE service_role;
SELECT booking_reopen_closing((SELECT acc_a FROM t), pg_temp.ev('r1b'), '11900000-0000-4000-8000-0000000000a2');
SELECT pg_temp.cl('r1b', 'a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"card","cents":5000}]');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT commission_percent = 90 AND commission_cents = 4500 FROM booking_closings WHERE event_id = pg_temp.ev('r1b') AND reopened_at IS NULL), 'the new closing uses the new percent');
SELECT pg_temp.assert_true((SELECT commission_percent = 10 AND commission_cents = 500 FROM booking_closings WHERE event_id = pg_temp.ev('r1b') AND reopened_at IS NOT NULL), 'the reopened closing keeps its own value');

-- ================= who reads which commission =================
CREATE TEMP TABLE per AS SELECT ((now() AT TIME ZONE 'America/Sao_Paulo')::date - 1) AS d1, ((now() AT TIME ZONE 'America/Sao_Paulo')::date + 1) AS d2;
GRANT SELECT ON per TO service_role;
SET LOCAL ROLE service_role;
CREATE TEMP TABLE sum_admin AS SELECT s.* FROM per, booking_commission_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a2', per.d1, per.d2) s;
CREATE TEMP TABLE sum_owner AS SELECT s.* FROM per, booking_commission_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a1', per.d1, per.d2) s;
CREATE TEMP TABLE sum_a3 AS SELECT s.* FROM per, booking_commission_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a3', per.d1, per.d2) s;
CREATE TEMP TABLE sum_a5 AS SELECT s.* FROM per, booking_commission_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a5', per.d1, per.d2) s;
CREATE TEMP TABLE sum_a4 AS SELECT s.* FROM per, booking_commission_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a4', per.d1, per.d2) s;
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT count(*) FROM sum_admin), 3, 'the admin sees the three professionals');
SELECT pg_temp.assert_eq((SELECT count(*) FROM sum_owner), 3, 'the owner too');
SELECT pg_temp.assert_true((SELECT appointments = 3 AND base_cents = 20000 AND commission_cents = 1000 + 500 + 4500 FROM sum_admin WHERE resource_name = 'Prof 1'), 'Prof 1: 3 appointments, base 20000, commission 6000');
SELECT pg_temp.assert_true((SELECT appointments = 2 AND base_cents = 9000 + 3333 AND commission_cents = 4500 + 666 FROM sum_admin WHERE resource_name = 'Prof 2'), 'Prof 2');
SELECT pg_temp.assert_true((SELECT appointments = 1 AND commission_cents = 0 FROM sum_admin WHERE resource_name = 'Prof 3'), 'Prof 3: no commission');
SELECT pg_temp.assert_true((SELECT count(*) = 1 AND min(resource_name) = 'Prof 1' FROM sum_a3), 'agent 1 sees only their own line');
SELECT pg_temp.assert_true((SELECT count(*) = 1 AND min(resource_name) = 'Prof 2' AND min(commission_cents) = 4500 + 666 FROM sum_a5), 'agent 2 sees only their own line');
SELECT pg_temp.assert_eq((SELECT count(*) FROM sum_a4), 0, 'a member who is no professional sees none');

SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT * FROM booking_commission_summary(%L, '11900000-0000-4000-8000-0000000000b1', current_date - 1, current_date + 1)$q$, (SELECT acc_a FROM t)), '42501', 'another account''s owner cannot read A');
SELECT pg_temp.fails(format($q$SELECT * FROM booking_commission_summary(%L, '11900000-0000-4000-8000-0000000000a1', current_date, current_date - 1)$q$, (SELECT acc_a FROM t)), 'AG015', 'inverted period');
SELECT pg_temp.fails(format($q$SELECT * FROM booking_commission_summary(%L, '11900000-0000-4000-8000-0000000000a1', current_date - 400, current_date)$q$, (SELECT acc_a FROM t)), 'AG015', 'period over a year');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_commission_lines((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a2', current_date - 1, current_date + 1, (SELECT res2 FROM t))), 2, 'the admin lists a professional''s closings');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_commission_lines((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a3', current_date - 1, current_date + 1, (SELECT res1 FROM t))), 3, 'an agent lists their own closings');
SELECT pg_temp.fails(format($q$SELECT * FROM booking_commission_lines(%L, '11900000-0000-4000-8000-0000000000a3', current_date - 1, current_date + 1, %L)$q$, (SELECT acc_a FROM t), (SELECT res2 FROM t)), '42501', 'an agent cannot list another professional''s closings');
SELECT pg_temp.fails(format($q$SELECT * FROM booking_commission_lines(%L, '11900000-0000-4000-8000-0000000000a4', current_date - 1, current_date + 1, %L)$q$, (SELECT acc_a FROM t), (SELECT res1 FROM t)), '42501', 'a viewer not linked to the professional cannot');
-- B: its owner reads B only; naming A's professional under B's account is refused.
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_commission_summary((SELECT acc_b FROM t), '11900000-0000-4000-8000-0000000000b1', current_date - 1, current_date + 1)), 0, 'B has no closings');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11900000-0000-4000-8000-0000000000b1', '[{"label":"X","cents":1000}]', 0, '[{"method":"cash","cents":1000}]')$q$, (SELECT acc_b FROM t), pg_temp.ev('np')), 'AG009', 'B cannot close an appointment of A');
RESET ROLE;

-- users never read the commission columns (grant by column), but still read the closing itself
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11900000-0000-4000-8000-0000000000a3', true);
SELECT pg_temp.assert_true((SELECT count(*) > 0 FROM booking_closings), 'an agent still reads the closings of A');
SELECT pg_temp.fails($q$SELECT commission_cents FROM booking_closings$q$, '42501', 'the commission column is not readable by a user');
SELECT pg_temp.fails($q$SELECT * FROM booking_closings$q$, '42501', 'select * is refused (it would include the commission)');
SELECT pg_temp.fails(format($q$SELECT * FROM booking_commission_summary(%L, '11900000-0000-4000-8000-0000000000a3', current_date, current_date)$q$, (SELECT acc_a FROM t)), '42501', 'users cannot call the commission function');
SELECT pg_temp.fails(format($q$SELECT booking_cash_summary(%L, '11900000-0000-4000-8000-0000000000a1', current_date)$q$, (SELECT acc_a FROM t)), '42501', 'users cannot call the cash function');
SELECT pg_temp.fails(format($q$SELECT booking_cash_close_day(%L, '11900000-0000-4000-8000-0000000000a1', current_date, 0, 0, NULL)$q$, (SELECT acc_a FROM t)), '42501', 'users cannot close a cash day');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE anon;
SELECT pg_temp.fails($q$SELECT commission_percent FROM agenda_resources$q$, '42501', 'anon reads nothing');
RESET ROLE;

-- ================= cash day: summary by payment method, in the account time zone =================
-- Three closings moved to March 2020 (Sao Paulo is UTC-3): c1 12:00 on the 10th, c2 22:00 on the 10th, c3 00:30 on the 11th.
SET LOCAL ROLE service_role;
SELECT pg_temp.cl('c1', 'a2', '[{"label":"Corte","cents":6000}]', 0, '[{"method":"cash","cents":4000},{"method":"pix","cents":2000}]');
SELECT pg_temp.cl('c2', 'a2', '[{"label":"Corte","cents":3000}]', 0, '[{"method":"card","cents":3000}]');
SELECT pg_temp.cl('c3', 'a2', '[{"label":"Corte","cents":2500}]', 500, '[{"method":"cash","cents":2000}]');
RESET ROLE;
UPDATE booking_closings SET closed_at = '2020-03-10 15:00+00' WHERE event_id = pg_temp.ev('c1');
UPDATE booking_closings SET closed_at = '2020-03-11 01:00+00' WHERE event_id = pg_temp.ev('c2');
UPDATE booking_closings SET closed_at = '2020-03-11 03:30+00' WHERE event_id = pg_temp.ev('c3');
-- deposits: d1 paid on the 10th; d2 paid on the 10th and refunded on the 11th.
INSERT INTO booking_deposits(account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, expires_at, paid_at, refunded_at)
  SELECT acc_a, pg_temp.ev('d1'), contact_a, 'pay_d1', 'cus_a', 1500, 'paid', now(), '2020-03-10 12:00+00'::timestamptz, NULL::timestamptz FROM t
  UNION ALL SELECT acc_a, pg_temp.ev('d2'), contact_a, 'pay_d2', 'cus_a', 700, 'refunded', now(), '2020-03-10 13:00+00'::timestamptz, '2020-03-11 12:00+00'::timestamptz FROM t;

SET LOCAL ROLE service_role;
CREATE TEMP TABLE day10 AS SELECT booking_cash_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a2', '2020-03-10') AS j;
CREATE TEMP TABLE day11 AS SELECT booking_cash_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a1', '2020-03-11') AS j;
CREATE TEMP TABLE list10 AS SELECT * FROM booking_cash_closings((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a2', '2020-03-10');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT (j->>'timezone') = 'America/Sao_Paulo' FROM day10), 'default time zone');
SELECT pg_temp.assert_true((SELECT (j->>'closings')::int = 2 AND (j->>'cash_cents')::int = 4000 AND (j->>'card_cents')::int = 3000
  AND (j->>'pix_cents')::int = 2000 AND (j->>'other_cents')::int = 0 AND (j->>'total_cents')::int = 9000 AND (j->>'discount_cents')::int = 0 FROM day10), 'the 10th: c1 and c2 (22:00 local belongs to the 10th)');
SELECT pg_temp.assert_true((SELECT (j->>'deposits_paid_count')::int = 2 AND (j->>'deposits_paid_cents')::int = 2200 AND (j->>'deposits_refunded_count')::int = 0 FROM day10), 'deposits paid on the 10th');
SELECT pg_temp.assert_true((SELECT (j->>'closings')::int = 1 AND (j->>'cash_cents')::int = 2000 AND (j->>'discount_cents')::int = 500 FROM day11), 'the 11th: only c3 (00:30 local)');
SELECT pg_temp.assert_true((SELECT (j->>'deposits_refunded_count')::int = 1 AND (j->>'deposits_refunded_cents')::int = 700 AND (j->>'deposits_paid_count')::int = 0 FROM day11), 'refund on the 11th');
SELECT pg_temp.assert_true((SELECT j->'cash_day' = 'null'::jsonb FROM day10), 'not checked yet');
SELECT pg_temp.assert_eq((SELECT count(*) FROM list10), 2, 'the list has the two closings of the 10th');

-- the account time zone moves the day: in Tokyo (UTC+9) all three closings fall on the 11th
UPDATE accounts SET preferences = jsonb_set(COALESCE(preferences, '{}'::jsonb), '{business_hours}', '{"timezone":"Asia/Tokyo"}') WHERE id = (SELECT acc_a FROM t);
SELECT pg_temp.assert_eq((SELECT booking_account_tz((SELECT acc_a FROM t))::text = 'Asia/Tokyo')::int, 1, 'time zone read from preferences');
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_eq((booking_cash_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a1', '2020-03-11')->>'closings')::int, 3, 'Tokyo: three closings on the 11th');
SELECT pg_temp.assert_eq((booking_cash_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a1', '2020-03-10')->>'closings')::int, 0, 'Tokyo: none on the 10th');
RESET ROLE;
UPDATE accounts SET preferences = jsonb_set(preferences, '{business_hours,timezone}', '"Mars/Base"') WHERE id = (SELECT acc_a FROM t);
SELECT pg_temp.assert_true((SELECT booking_account_tz((SELECT acc_a FROM t)) = 'America/Sao_Paulo'), 'an unknown zone falls back to Sao Paulo');
UPDATE accounts SET preferences = preferences #- '{business_hours,timezone}' WHERE id = (SELECT acc_a FROM t);

-- only admin+ reads the cash
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_cash_summary(%L, '11900000-0000-4000-8000-0000000000a3', '2020-03-10')$q$, (SELECT acc_a FROM t)), '42501', 'an agent cannot read the cash');
SELECT pg_temp.fails(format($q$SELECT booking_cash_summary(%L, '11900000-0000-4000-8000-0000000000a4', '2020-03-10')$q$, (SELECT acc_a FROM t)), '42501', 'a viewer cannot read the cash');
SELECT pg_temp.fails(format($q$SELECT booking_cash_summary(%L, '11900000-0000-4000-8000-0000000000b1', '2020-03-10')$q$, (SELECT acc_a FROM t)), '42501', 'B''s owner cannot read A''s cash');
SELECT pg_temp.fails(format($q$SELECT * FROM booking_cash_closings(%L, '11900000-0000-4000-8000-0000000000a3', '2020-03-10')$q$, (SELECT acc_a FROM t)), '42501', 'an agent cannot list the day''s closings');
SELECT pg_temp.assert_eq((booking_cash_summary((SELECT acc_b FROM t), '11900000-0000-4000-8000-0000000000b1', '2020-03-10')->>'closings')::int, 0, 'B sees none of A''s closings');

-- ================= drawer check: close the day, AG019, reopen the day =================
SELECT pg_temp.fails(format($q$SELECT booking_cash_close_day(%L, '11900000-0000-4000-8000-0000000000a3', '2020-03-10', 5000, 8500, NULL)$q$, (SELECT acc_a FROM t)), '42501', 'an agent cannot check the drawer');
SELECT pg_temp.fails(format($q$SELECT booking_cash_close_day(%L, '11900000-0000-4000-8000-0000000000a2', current_date + 5, 5000, 8500, NULL)$q$, (SELECT acc_a FROM t)), 'AG015', 'a future day');
SELECT pg_temp.fails(format($q$SELECT booking_cash_close_day(%L, '11900000-0000-4000-8000-0000000000a2', '2020-03-10', -1, 8500, NULL)$q$, (SELECT acc_a FROM t)), 'AG015', 'a negative opening');
SELECT pg_temp.fails(format($q$SELECT booking_cash_close_day(%L, '11900000-0000-4000-8000-0000000000a2', '2020-03-10', 5000, 8500, repeat('x', 201))$q$, (SELECT acc_a FROM t)), 'AG015', 'a note over 200 characters');
SELECT pg_temp.fails(format($q$SELECT booking_cash_reopen_day(%L, '11900000-0000-4000-8000-0000000000a2', '2020-03-10')$q$, (SELECT acc_a FROM t)), 'AG020', 'a day that was never checked cannot be reopened');
-- opening 5000 + cash received 4000 = 9000 expected; counted 8500 -> difference -500
SELECT pg_temp.ok(format($q$SELECT booking_cash_close_day(%L, '11900000-0000-4000-8000-0000000000a2', '2020-03-10', 5000, 8500, 'sobrou nada')$q$, (SELECT acc_a FROM t)), 'the admin checks the 10th');
SELECT pg_temp.fails(format($q$SELECT booking_cash_close_day(%L, '11900000-0000-4000-8000-0000000000a1', '2020-03-10', 0, 0, NULL)$q$, (SELECT acc_a FROM t)), 'AG020', 'a day is checked once');
SELECT pg_temp.assert_true((SELECT (booking_cash_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a1', '2020-03-10')->'cash_day'->>'difference_cents')::int = -500
  AND (booking_cash_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a1', '2020-03-10')->'cash_day'->>'cash_cents')::int = 4000), 'the summary carries the check: difference -500, cash 4000');
-- a checked day blocks reopening its closings (even for the owner)
SELECT pg_temp.fails(format($q$SELECT booking_reopen_closing(%L, %L, '11900000-0000-4000-8000-0000000000a1')$q$, (SELECT acc_a FROM t), pg_temp.ev('c1')), 'AG019', 'a closing of a checked day cannot be reopened (owner)');
SELECT pg_temp.fails(format($q$SELECT booking_reopen_closing(%L, %L, '11900000-0000-4000-8000-0000000000a2')$q$, (SELECT acc_a FROM t), pg_temp.ev('c2')), 'AG019', 'nor by an admin (22:00 local is still the 10th)');
-- the 11th is not checked: c3 reopens fine
SELECT pg_temp.ok(format($q$SELECT booking_reopen_closing(%L, %L, '11900000-0000-4000-8000-0000000000a2')$q$, (SELECT acc_a FROM t), pg_temp.ev('c3')), 'a closing of an unchecked day reopens');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT count(*) FROM audit_log WHERE account_id = (SELECT acc_a FROM t) AND action = 'booking.cash_day_checked'), 1, 'checking the day is audited');
-- who reads the check rows
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11900000-0000-4000-8000-0000000000a2', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_cash_days), 1, 'an admin reads the check');
SELECT set_config('request.jwt.claim.sub', '11900000-0000-4000-8000-0000000000a3', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_cash_days), 0, 'an agent does not');
SELECT set_config('request.jwt.claim.sub', '11900000-0000-4000-8000-0000000000b1', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_cash_days), 0, 'B does not');
SELECT pg_temp.fails($q$DELETE FROM booking_cash_days$q$, '42501', 'no user delete');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
-- reopen the day: an agent cannot, an admin can; then the closing reopens
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_cash_reopen_day(%L, '11900000-0000-4000-8000-0000000000a3', '2020-03-10')$q$, (SELECT acc_a FROM t)), '42501', 'an agent cannot reopen the day');
SELECT pg_temp.fails(format($q$SELECT booking_cash_reopen_day(%L, '11900000-0000-4000-8000-0000000000b1', '2020-03-10')$q$, (SELECT acc_a FROM t)), '42501', 'B''s owner cannot reopen A''s day');
SELECT pg_temp.ok(format($q$SELECT booking_cash_reopen_day(%L, '11900000-0000-4000-8000-0000000000a2', '2020-03-10')$q$, (SELECT acc_a FROM t)), 'an admin reopens the day');
SELECT pg_temp.ok(format($q$SELECT booking_reopen_closing(%L, %L, '11900000-0000-4000-8000-0000000000a2')$q$, (SELECT acc_a FROM t), pg_temp.ev('c1')), 'now the closing reopens');
-- and the day can be checked again (the first check stays in the history)
SELECT pg_temp.ok(format($q$SELECT booking_cash_close_day(%L, '11900000-0000-4000-8000-0000000000a2', '2020-03-10', 0, 3000, NULL)$q$, (SELECT acc_a FROM t)), 'the day is checked again');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_cash_days WHERE day = '2020-03-10'), 2, 'both checks stay on record');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_cash_days WHERE day = '2020-03-10' AND reopened_at IS NULL), 1, 'only one is open');
SELECT pg_temp.assert_eq((SELECT count(*) FROM audit_log WHERE account_id = (SELECT acc_a FROM t) AND action = 'booking.cash_day_reopened'), 1, 'reopening the day is audited');
SELECT pg_temp.assert_eq((SELECT difference_cents FROM booking_cash_days WHERE day = '2020-03-10' AND reopened_at IS NULL), 3000, 'second check: counted 3000 - opening 0 - cash 0 (c1 was reopened)');

-- ================= a reopened closing is not part of the day =================
SELECT pg_temp.assert_true((SELECT (j->>'closings')::int = 1 AND (j->>'cash_cents')::int = 0 AND (j->>'card_cents')::int = 3000 AND (j->>'pix_cents')::int = 0 AND (j->>'total_cents')::int = 3000
  FROM (SELECT booking_cash_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a1', '2020-03-10') AS j) q), 'the 10th without c1 (reopened): only c2 is counted');
SELECT pg_temp.assert_true((SELECT (booking_cash_summary((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a1', '2020-03-10')->'cash_day'->>'cash_cents')::int = 0), 'the new check froze the cash of the day as it was then');

-- ================= a discount bigger than the items is refused =================
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11900000-0000-4000-8000-0000000000a2', '[{"label":"Corte","cents":1000}]', 1001, '[]')$q$, (SELECT acc_a FROM t), pg_temp.ev('x3')), 'AG015', 'a discount bigger than the items');
RESET ROLE;

-- ================= deleting an appointment cannot erase its closing =================
UPDATE calendar_events SET owner_user_id = '11900000-0000-4000-8000-0000000000a3' WHERE id IN (pg_temp.ev('x1'), pg_temp.ev('x2'));
SET LOCAL ROLE service_role;
SELECT pg_temp.cl('x1', 'a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11900000-0000-4000-8000-0000000000a3', true);
SELECT pg_temp.fails(format($q$DELETE FROM calendar_events WHERE id = %L$q$, pg_temp.ev('x1')), 'AG016', 'an agent cannot delete an appointment that has an open closing');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_closings WHERE event_id = pg_temp.ev('x1') AND reopened_at IS NULL), 1, 'the closing is still there');
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE service_role;
SELECT booking_reopen_closing((SELECT acc_a FROM t), pg_temp.ev('x1'), '11900000-0000-4000-8000-0000000000a2');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11900000-0000-4000-8000-0000000000a3', true);
SELECT pg_temp.ok(format($q$DELETE FROM calendar_events WHERE id = %L$q$, pg_temp.ev('x1')), 'after reopening the bill the appointment can be deleted');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM calendar_events WHERE id = pg_temp.ev('x1')), 0, 'it is gone');
-- an appointment never closed is deleted as before
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11900000-0000-4000-8000-0000000000a3', true);
SELECT pg_temp.ok(format($q$DELETE FROM calendar_events WHERE id = %L$q$, pg_temp.ev('x2')), 'an appointment without a closing is deleted');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM calendar_events WHERE id = pg_temp.ev('x2')), 0, 'x2 is gone (the agent owns it, so RLS allowed the delete)');

-- ================= a checked day takes no new closing =================
CREATE TEMP TABLE today AS SELECT (now() AT TIME ZONE booking_account_tz((SELECT acc_a FROM t)))::date AS d;
GRANT SELECT ON today TO service_role;
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_cash_close_day(%L, '11900000-0000-4000-8000-0000000000a2', %L, 0, 0, NULL)$q$, (SELECT acc_a FROM t), (SELECT d FROM today)), 'the admin checks today');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11900000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$, (SELECT acc_a FROM t), pg_temp.ev('x3')), 'AG019', 'an agent cannot close a bill on a checked day');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11900000-0000-4000-8000-0000000000a1', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$, (SELECT acc_a FROM t), pg_temp.ev('x3')), 'AG019', 'nor the owner');
SELECT booking_cash_reopen_day((SELECT acc_a FROM t), '11900000-0000-4000-8000-0000000000a2', (SELECT d FROM today));
SELECT pg_temp.ok(format($q$SELECT booking_close_appointment(%L, %L, '11900000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$, (SELECT acc_a FROM t), pg_temp.ev('x3')), 'after the day is reopened the bill closes');
RESET ROLE;

-- ================= commission percents are hidden from users (column grants) =================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11900000-0000-4000-8000-0000000000a3', true);
SELECT pg_temp.fails($q$SELECT commission_percent FROM agenda_resources$q$, '42501', 'an agent cannot read the professional percent');
SELECT pg_temp.fails($q$SELECT * FROM agenda_resources$q$, '42501', 'select * on resources is refused');
SELECT pg_temp.fails($q$SELECT commission_percent FROM agenda_resource_services$q$, '42501', 'an agent cannot read the per-service percent');
SELECT pg_temp.fails($q$SELECT * FROM agenda_resource_services$q$, '42501', 'select * on the links is refused');
SELECT pg_temp.assert_true((SELECT count(*) > 0 FROM agenda_resources), 'count(*) still works');
SELECT pg_temp.assert_true((SELECT count(name) > 0 FROM agenda_resources), 'an agent still reads the professional name');
SELECT pg_temp.assert_true((SELECT count(service_id) > 0 FROM agenda_resource_services), 'and the links');
SELECT set_config('request.jwt.claim.sub', '11900000-0000-4000-8000-0000000000a2', true);
SELECT pg_temp.fails($q$SELECT commission_percent FROM agenda_resources$q$, '42501', 'not even an admin reads it with the user client (the server reads it)');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);

-- ================= deleting a whole account still works, closings and all =================
SET LOCAL ROLE service_role;
SELECT booking_close_appointment((SELECT acc_b FROM t), pg_temp.ev('b'), '11900000-0000-4000-8000-0000000000b1', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_closings WHERE account_id = (SELECT acc_b FROM t)), 1, 'B has a closing');
SELECT pg_temp.ok(format($q$DELETE FROM accounts WHERE id = %L$q$, (SELECT acc_b FROM t)), 'deleting the account removes its appointments and closings');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_closings WHERE account_id = (SELECT acc_b FROM t)), 0, 'the closing went with the account');
SELECT pg_temp.assert_eq((SELECT count(*) FROM calendar_events WHERE account_id = (SELECT acc_b FROM t)), 0, 'and the appointments');

ROLLBACK;
