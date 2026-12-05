-- ============================================================
-- Migration 120 (pacotes de sessões): catalog CHECKs, the session value split, counter sale, Pix online rows,
-- using a session when closing a bill, reopen returns it, the commission on the session value, cancel,
-- expiry, never negative, isolation between companies, the cash register (counter vs Pix) and AG019.
-- Nothing is committed (ends in ROLLBACK). Needs 117, 119 and 120 applied (each has its own BEGIN/COMMIT):
--   docker exec -i supabase_db_semprecrm psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/migrations/120_booking_packages.sql
--   docker exec -i supabase_db_semprecrm psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/booking_packages.sql
-- The real race (two sessions at once for the last session) is supabase/tests/booking_packages_race.sql.
-- Round trip: apply, test, supabase/rollback/120_rollback.sql, apply, test again. Never `supabase db reset`.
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

-- ---------- fixtures: A has owner, admin, agent, viewer; B has an owner ----------
INSERT INTO auth.users(id, email, raw_user_meta_data) VALUES
 ('12000000-0000-4000-8000-0000000000a1', 'owner-a@pkg.test', '{"full_name":"Owner A"}'),
 ('12000000-0000-4000-8000-0000000000a2', 'admin-a@pkg.test', '{"full_name":"Admin A"}'),
 ('12000000-0000-4000-8000-0000000000a3', 'agent-a@pkg.test', '{"full_name":"Agent A"}'),
 ('12000000-0000-4000-8000-0000000000a4', 'viewer-a@pkg.test', '{"full_name":"Viewer A"}'),
 ('12000000-0000-4000-8000-0000000000b1', 'owner-b@pkg.test', '{"full_name":"Owner B"}');
CREATE TEMP TABLE t AS
SELECT (SELECT account_id FROM profiles WHERE user_id = '12000000-0000-4000-8000-0000000000a1') AS acc_a,
       (SELECT account_id FROM profiles WHERE user_id = '12000000-0000-4000-8000-0000000000b1') AS acc_b,
       NULL::uuid AS c1, NULL::uuid AS c2, NULL::uuid AS cb, NULL::uuid AS svc1, NULL::uuid AS svc2, NULL::uuid AS svc3, NULL::uuid AS svc_b,
       NULL::uuid AS res1, NULL::uuid AS res_b, NULL::uuid AS p1, NULL::uuid AS p2, NULL::uuid AS p_off, NULL::uuid AS p_page;
GRANT SELECT ON t TO anon, authenticated, service_role;
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'admin'  WHERE user_id = '12000000-0000-4000-8000-0000000000a2';
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'agent'  WHERE user_id = '12000000-0000-4000-8000-0000000000a3';
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'viewer' WHERE user_id = '12000000-0000-4000-8000-0000000000a4';

DO $$
DECLARE v_c1 uuid; v_c2 uuid; v_cb uuid; v_s1 uuid; v_s2 uuid; v_s3 uuid; v_sb uuid; v_r1 uuid; v_rb uuid;
BEGIN
  INSERT INTO contacts(user_id, account_id, phone, name) SELECT '12000000-0000-4000-8000-0000000000a1', acc_a, '+5511977930001', 'Cliente 1' FROM t RETURNING id INTO v_c1;
  INSERT INTO contacts(user_id, account_id, phone, name) SELECT '12000000-0000-4000-8000-0000000000a1', acc_a, '+5511977930002', 'Cliente 2' FROM t RETURNING id INTO v_c2;
  INSERT INTO contacts(user_id, account_id, phone, name) SELECT '12000000-0000-4000-8000-0000000000b1', acc_b, '+5511977940003', 'Cliente B' FROM t RETURNING id INTO v_cb;
  INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) SELECT acc_a, 'Corte', 30, 4000 FROM t RETURNING id INTO v_s1;
  INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) SELECT acc_a, 'Barba', 30, 2000 FROM t RETURNING id INTO v_s2;
  INSERT INTO agenda_services(account_id, name, duration_minutes) SELECT acc_a, 'Sem preco', 30 FROM t RETURNING id INTO v_s3;
  INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) SELECT acc_b, 'Corte B', 30, 5000 FROM t RETURNING id INTO v_sb;
  INSERT INTO agenda_resources(account_id, name, commission_percent) SELECT acc_a, 'Prof 1', 10 FROM t RETURNING id INTO v_r1;
  INSERT INTO agenda_resources(account_id, name) SELECT acc_b, 'Prof B' FROM t RETURNING id INTO v_rb;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id) SELECT v_r1, v_s1, acc_a FROM t;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id) SELECT v_r1, v_s2, acc_a FROM t;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id) SELECT v_rb, v_sb, acc_b FROM t;
  UPDATE t SET c1 = v_c1, c2 = v_c2, cb = v_cb, svc1 = v_s1, svc2 = v_s2, svc3 = v_s3, svc_b = v_sb, res1 = v_r1, res_b = v_rb;
END $$;

CREATE FUNCTION pg_temp.actor(s text) RETURNS uuid LANGUAGE sql AS $$ SELECT ('12000000-0000-4000-8000-0000000000' || s)::uuid $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;

-- ================= catalog: CHECKs and the item trigger =================
-- P1 = 10 cortes R$ 300 (90 days). P2 = 4 cortes + 4 barbas R$ 250 (no expiry). p_page = on the page. p_off = inactive.
INSERT INTO booking_packages(account_id, name, price_cents, validity_days, items, on_page)
  SELECT acc_a, '10 cortes', 30000, 90, jsonb_build_array(jsonb_build_object('service_id', svc1, 'qty', 10)), false FROM t;
INSERT INTO booking_packages(account_id, name, price_cents, validity_days, items, on_page)
  SELECT acc_a, '4 cortes + 4 barbas', 25000, NULL, jsonb_build_array(jsonb_build_object('service_id', svc1, 'qty', 4), jsonb_build_object('service_id', svc2, 'qty', 4)), false FROM t;
INSERT INTO booking_packages(account_id, name, price_cents, items, on_page, active)
  SELECT acc_a, 'Antigo', 10000, jsonb_build_array(jsonb_build_object('service_id', svc1, 'qty', 2)), true, false FROM t;
INSERT INTO booking_packages(account_id, name, price_cents, items, on_page)
  SELECT acc_a, 'Na pagina', 9000, jsonb_build_array(jsonb_build_object('service_id', svc1, 'qty', 3)), true FROM t;
UPDATE t SET p1 = (SELECT id FROM booking_packages WHERE name = '10 cortes'),
             p2 = (SELECT id FROM booking_packages WHERE name = '4 cortes + 4 barbas'),
             p_off = (SELECT id FROM booking_packages WHERE name = 'Antigo'),
             p_page = (SELECT id FROM booking_packages WHERE name = 'Na pagina');

SELECT pg_temp.fails(format($q$INSERT INTO booking_packages(account_id, name, price_cents, items) VALUES (%L, 'x', 99, '[{"service_id":"%s","qty":1}]')$q$, (SELECT acc_a FROM t), (SELECT svc1 FROM t)), '23514', 'price under R$ 1,00');
SELECT pg_temp.fails(format($q$INSERT INTO booking_packages(account_id, name, price_cents, items) VALUES (%L, '  ', 1000, '[{"service_id":"%s","qty":1}]')$q$, (SELECT acc_a FROM t), (SELECT svc1 FROM t)), '23514', 'blank name');
SELECT pg_temp.fails(format($q$INSERT INTO booking_packages(account_id, name, price_cents, validity_days, items) VALUES (%L, 'x', 1000, 0, '[{"service_id":"%s","qty":1}]')$q$, (SELECT acc_a FROM t), (SELECT svc1 FROM t)), '23514', 'validity 0 days');
SELECT pg_temp.fails(format($q$INSERT INTO booking_packages(account_id, name, price_cents, items) VALUES (%L, 'x', 1000, '[]')$q$, (SELECT acc_a FROM t)), '23514', 'no items');
SELECT pg_temp.fails(format($q$INSERT INTO booking_packages(account_id, name, price_cents, items) VALUES (%L, 'x', 1000, (SELECT jsonb_agg(jsonb_build_object('service_id', gen_random_uuid(), 'qty', 1)) FROM generate_series(1, 11)))$q$, (SELECT acc_a FROM t)), '23514', 'eleven items');
SELECT pg_temp.fails(format($q$INSERT INTO booking_packages(account_id, name, price_cents, items) VALUES (%L, 'x', 1000, '[{"service_id":"%s","qty":0}]')$q$, (SELECT acc_a FROM t), (SELECT svc1 FROM t)), '23514', 'quantity 0');
SELECT pg_temp.fails(format($q$INSERT INTO booking_packages(account_id, name, price_cents, items) VALUES (%L, 'x', 1000, '[{"service_id":"%s","qty":1},{"service_id":"%s","qty":2}]')$q$, (SELECT acc_a FROM t), (SELECT svc1 FROM t), (SELECT svc1 FROM t)), '23514', 'the same service twice');
SELECT pg_temp.fails(format($q$INSERT INTO booking_packages(account_id, name, price_cents, items) VALUES (%L, 'x', 1000, '[{"service_id":"%s","qty":1}]')$q$, (SELECT acc_a FROM t), (SELECT svc_b FROM t)), '23514', 'a service of another company');
SELECT pg_temp.fails(format($q$INSERT INTO booking_packages(account_id, name, price_cents, items) VALUES (%L, 'x', 1000, '[{"service_id":"nope","qty":1}]')$q$, (SELECT acc_a FROM t)), '23514', 'a bad service id');

-- ================= session value: price split by (service price x quantity), cents rounded down =================
SELECT pg_temp.assert_eq((SELECT session_value_cents FROM booking_package_session_values((SELECT acc_a FROM t), 30000, (SELECT items FROM booking_packages WHERE id = (SELECT p1 FROM t)))), 3000, '10 cortes R$ 300 -> R$ 30 per session');
SELECT pg_temp.assert_eq((SELECT session_value_cents FROM booking_package_session_values((SELECT acc_a FROM t), 25000, (SELECT items FROM booking_packages WHERE id = (SELECT p2 FROM t))) WHERE service_id = (SELECT svc1 FROM t)), 4166, '4+4 R$ 250: a cut is 41,66 (rounded down)');
SELECT pg_temp.assert_eq((SELECT session_value_cents FROM booking_package_session_values((SELECT acc_a FROM t), 25000, (SELECT items FROM booking_packages WHERE id = (SELECT p2 FROM t))) WHERE service_id = (SELECT svc2 FROM t)), 2083, '4+4 R$ 250: a beard is 20,83 (rounded down)');
SELECT pg_temp.assert_true((SELECT sum(qty * session_value_cents) <= 25000 FROM booking_package_session_values((SELECT acc_a FROM t), 25000, (SELECT items FROM booking_packages WHERE id = (SELECT p2 FROM t)))), 'the sessions never add up to more than the price');
-- no service has a price: equal split per session (R$ 100,00 over 3 + 1 sessions = 25,00)
SELECT pg_temp.assert_eq((SELECT min(session_value_cents) FROM booking_package_session_values((SELECT acc_a FROM t), 10000, jsonb_build_array(jsonb_build_object('service_id', (SELECT svc3 FROM t), 'qty', 4)))), 2500, 'no prices: equal split');
-- 1 cent over 3 sessions is 0 (rounded down)
SELECT pg_temp.assert_eq((SELECT session_value_cents FROM booking_package_session_values((SELECT acc_a FROM t), 100, jsonb_build_array(jsonb_build_object('service_id', (SELECT svc3 FROM t), 'qty', 3)))), 33, 'R$ 1,00 over 3 sessions is 33 cents');

-- ================= counter sale =================
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[{"method":"cash","cents":10000},{"method":"card","cents":20000}]')$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT p1 FROM t)), 'an agent sells 10 cortes in cash + card');
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a4'), %L, %L, '[{"method":"cash","cents":30000}]')$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT p1 FROM t)), '42501', 'a viewer cannot sell');
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('b1'), %L, %L, '[{"method":"cash","cents":30000}]')$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT p1 FROM t)), '42501', 'B''s owner cannot sell in A');
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('b1'), %L, %L, '[{"method":"cash","cents":30000}]')$q$, (SELECT acc_b FROM t), (SELECT cb FROM t), (SELECT p1 FROM t)), 'AG021', 'A''s package cannot be sold in B');
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[{"method":"cash","cents":30000}]')$q$, (SELECT acc_a FROM t), (SELECT cb FROM t), (SELECT p1 FROM t)), 'AG021', 'a contact of another company');
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[{"method":"cash","cents":30000}]')$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT p_off FROM t)), 'AG021', 'an inactive package');
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[{"method":"cash","cents":29999}]')$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT p1 FROM t)), 'AG015', 'payments must add up to the price (short)');
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[{"method":"cash","cents":30001}]')$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT p1 FROM t)), 'AG015', 'payments must add up to the price (over)');
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[{"method":"gold","cents":30000}]')$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT p1 FROM t)), 'AG015', 'a payment method that does not exist');
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[]')$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT p1 FROM t)), 'AG015', 'no payment at all');
SELECT pg_temp.ok(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a2'), %L, %L, '[{"method":"pix","cents":25000}]')$q$, (SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT p2 FROM t)), 'an admin sells 4+4 to the second client');
RESET ROLE;

SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages WHERE account_id = (SELECT acc_a FROM t)), 2, 'two packages sold, none from the refused attempts');
SELECT pg_temp.assert_true((SELECT status = 'active' AND source = 'counter' AND name = '10 cortes' AND price_cents = 30000
  AND expires_at BETWEEN now() + interval '89 days' AND now() + interval '91 days' AND paid_at IS NOT NULL AND sold_by = pg_temp.actor('a3')
  FROM booking_client_packages WHERE contact_id = (SELECT c1 FROM t)), 'the 10 cortes is active, frozen, valid ~90 days, sold by the agent');
SELECT pg_temp.assert_true((SELECT expires_at IS NULL FROM booking_client_packages WHERE contact_id = (SELECT c2 FROM t)), 'no validity means no expiry');
SELECT pg_temp.assert_true((SELECT qty = 10 AND used = 0 AND session_value_cents = 3000 FROM booking_client_package_items i JOIN booking_client_packages p ON p.id = i.client_package_id WHERE p.contact_id = (SELECT c1 FROM t)), 'the session value is frozen on the item');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_package_items i JOIN booking_client_packages p ON p.id = i.client_package_id WHERE p.contact_id = (SELECT c2 FROM t)), 2, 'the 4+4 has two items');
SELECT pg_temp.assert_eq((SELECT count(*) FROM audit_log WHERE account_id = (SELECT acc_a FROM t) AND action = 'booking.package_sold'), 2, 'a sale is audited');
-- the price and name are frozen: editing the catalog later changes nothing that was sold
UPDATE booking_packages SET name = 'Renomeado', price_cents = 99900 WHERE id = (SELECT p1 FROM t);
SELECT pg_temp.assert_true((SELECT name = '10 cortes' AND price_cents = 30000 FROM booking_client_packages WHERE contact_id = (SELECT c1 FROM t)), 'catalog edits do not touch the sold package');
UPDATE booking_packages SET name = '10 cortes', price_cents = 30000 WHERE id = (SELECT p1 FROM t);

-- constraints of the sold package
SELECT pg_temp.fails(format($q$UPDATE booking_client_package_items SET used = -1 WHERE client_package_id = (SELECT id FROM booking_client_packages WHERE contact_id = %L)$q$, (SELECT c1 FROM t)), '23514', 'used can never be negative');
SELECT pg_temp.fails(format($q$UPDATE booking_client_package_items SET used = 11 WHERE client_package_id = (SELECT id FROM booking_client_packages WHERE contact_id = %L)$q$, (SELECT c1 FROM t)), '23514', 'used can never pass qty');
SELECT pg_temp.fails(format($q$UPDATE booking_client_packages SET payments = '[{"method":"cash","cents":1}]' WHERE contact_id = %L$q$, (SELECT c1 FROM t)), '23514', 'the payments always add up to the price');
SELECT pg_temp.fails(format($q$UPDATE booking_client_packages SET status = 'cancelled' WHERE contact_id = %L$q$, (SELECT c1 FROM t)), '23514', 'a cancelled package needs its date and reason');

-- ================= isolation between companies and who reads what =================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '12000000-0000-4000-8000-0000000000a3', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages), 2, 'an agent of A reads A''s packages');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_package_items), 3, 'and their sessions');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_packages), 4, 'and the catalog');
SELECT pg_temp.fails($q$SELECT pix_payload FROM booking_client_packages$q$, '42501', 'the Pix text is not readable by a user');
SELECT pg_temp.fails($q$SELECT asaas_payment_id FROM booking_client_packages$q$, '42501', 'nor the Asaas ids');
SELECT pg_temp.fails($q$SELECT * FROM booking_client_packages$q$, '42501', 'select * is refused (it would include the Pix text)');
SELECT pg_temp.fails($q$UPDATE booking_client_package_items SET used = 1$q$, '42501', 'a user cannot spend a session by hand');
SELECT pg_temp.fails($q$INSERT INTO booking_packages(account_id, name, price_cents, items) VALUES (gen_random_uuid(), 'x', 1000, '[]')$q$, '42501', 'a user cannot write the catalog (the route does, after the role check)');
SELECT pg_temp.fails($q$DELETE FROM booking_client_packages$q$, '42501', 'a user cannot delete a sold package');
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[{"method":"cash","cents":30000}]')$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT p1 FROM t)), '42501', 'the RPCs are for the service role only');
SELECT set_config('request.jwt.claim.sub', '12000000-0000-4000-8000-0000000000a4', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages), 0, 'a viewer reads none');
SELECT set_config('request.jwt.claim.sub', '12000000-0000-4000-8000-0000000000b1', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages), 0, 'B reads none of A''s packages');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_packages), 0, 'B reads none of A''s catalog');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_package_items), 0, 'nor their sessions');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_package_uses), 0, 'nor their uses');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE anon;
SELECT pg_temp.fails($q$SELECT count(*) FROM booking_client_packages$q$, '42501', 'anon reads nothing');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_contact_package_items((SELECT acc_b FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t))), 0, 'B cannot see A''s client sessions');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t))), 1, 'A sees the 10 cortes of client 1');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc2 FROM t))), 0, 'client 1 has nothing for beard');
SELECT pg_temp.assert_eq((SELECT remaining FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT svc2 FROM t))), 4, 'client 2 has 4 beards left');
RESET ROLE;

-- ================= using a session when closing a bill =================
-- Appointments (2030-01-07 is a Monday; each on its own hour). c1 = client 1 (Corte), c2 = client 2.
CREATE TEMP TABLE ev AS
SELECT l.label, (agenda_book_appointment(t.acc_a, l.svc, t.res1, l.ct, l.ts::timestamptz)).id AS id
  FROM t, LATERAL (VALUES
    ('u1', t.svc1, t.c1, '2030-01-07 12:00+00'), ('u2', t.svc1, t.c1, '2030-01-07 14:00+00'), ('u3', t.svc1, t.c1, '2030-01-07 16:00+00'),
    ('u4', t.svc1, t.c1, '2030-01-07 18:00+00'), ('u5', t.svc1, t.c1, '2030-01-07 20:00+00'), ('u6', t.svc1, t.c1, '2030-01-08 12:00+00'),
    ('o1', t.svc1, t.c2, '2030-01-08 14:00+00'), ('b1', t.svc2, t.c1, '2030-01-08 16:00+00'),
    ('r1', t.svc1, t.c1, '2030-01-09 12:00+00'), ('r2', t.svc1, t.c1, '2030-01-09 14:00+00'), ('r3', t.svc1, t.c1, '2030-01-09 16:00+00'),
    ('s1', t.svc1, t.c2, '2030-01-10 12:00+00'), ('s2', t.svc1, t.c2, '2030-01-10 14:00+00'), ('s3', t.svc1, t.c2, '2030-01-10 16:00+00')) AS l(label, svc, ct, ts);
GRANT SELECT ON ev TO anon, authenticated, service_role;
CREATE FUNCTION pg_temp.ev(l text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ev WHERE label = l $$;
CREATE FUNCTION pg_temp.item(contact uuid, svc uuid) RETURNS uuid LANGUAGE sql AS $$
  SELECT i.id FROM booking_client_package_items i JOIN booking_client_packages p ON p.id = i.client_package_id
   WHERE p.contact_id = contact AND i.service_id = svc ORDER BY p.sold_at LIMIT 1 $$;
CREATE FUNCTION pg_temp.close_with(lbl text, actor text, item uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.booking_close_appointment((SELECT acc_a FROM t), pg_temp.ev(lbl), pg_temp.actor(actor),
    '[{"label":"Corte (pacote)","cents":0,"package":true}]', 0, '[]', CASE WHEN item IS NULL THEN '{}'::uuid[] ELSE ARRAY[item] END);
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;

SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT pg_temp.close_with('u1', 'a3', %L)$q$, pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'an agent closes u1 using a session');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT total_cents = 0 AND package_cents = 3000 AND payments = '[]'::jsonb FROM booking_closings WHERE event_id = pg_temp.ev('u1')), 'the closing is R$ 0 with the session value 3000 on record');
SELECT pg_temp.assert_eq((SELECT used FROM booking_client_package_items WHERE id = pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 1, 'one session used');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_package_uses WHERE closing_id = (SELECT id FROM booking_closings WHERE event_id = pg_temp.ev('u1'))), 1, 'one use recorded');
-- the commission is 10% of the SESSION value (3000), not of the R$ 0 line
SELECT pg_temp.assert_eq((SELECT commission_cents FROM booking_closings WHERE event_id = pg_temp.ev('u1')), 300, 'commission 10% of the session value');
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_true((SELECT base_cents = 3000 AND commission_cents = 300 AND appointments = 1 FROM booking_commission_summary((SELECT acc_a FROM t), pg_temp.actor('a2'), current_date - 1, current_date + 1)), 'the commission summary base is the session value');
SELECT pg_temp.assert_true((SELECT base_cents = 3000 FROM booking_commission_lines((SELECT acc_a FROM t), pg_temp.actor('a2'), current_date - 1, current_date + 1, (SELECT res1 FROM t))), 'and so are the lines');
RESET ROLE;
-- a paid line next to a session (a free extra at R$ 10): the base adds up (1000 + 3000)
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_close_appointment(%L, %L, pg_temp.actor('a3'), '[{"label":"Corte (pacote)","cents":0,"package":true},{"label":"Gel","cents":1000}]', 0, '[{"method":"cash","cents":1000}]', ARRAY[%L]::uuid[])$q$, (SELECT acc_a FROM t), pg_temp.ev('u2'), pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'session plus a paid extra');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT commission_cents FROM booking_closings WHERE event_id = pg_temp.ev('u2')), 400, 'commission on 1000 + 3000');
SELECT pg_temp.assert_eq((SELECT used FROM booking_client_package_items WHERE id = pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 2, 'two sessions used');
-- a closing without a session is unchanged (the 119 behaviour)
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_close_appointment(%L, %L, pg_temp.actor('a3'), '[{"label":"Corte","cents":4000}]', 0, '[{"method":"pix","cents":4000}]')$q$, (SELECT acc_a FROM t), pg_temp.ev('u3')), 'the 6-argument call still works');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT package_cents = 0 AND commission_cents = 400 FROM booking_closings WHERE event_id = pg_temp.ev('u3')), 'no session: package_cents 0, commission on the price');
SELECT pg_temp.assert_eq((SELECT used FROM booking_client_package_items WHERE id = pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 2, 'a closing without a session spends none');

-- refusals: another client's session, a service the package does not cover, two sessions, an unknown item
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT pg_temp.close_with('o1', 'a3', %L)$q$, pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'AG021', 'client 2''s appointment cannot use client 1''s session');
SELECT pg_temp.fails(format($q$SELECT pg_temp.close_with('b1', 'a3', %L)$q$, pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'AG021', 'a beard appointment cannot use a cut session');
SELECT pg_temp.fails(format($q$SELECT pg_temp.close_with('u4', 'a3', %L)$q$, gen_random_uuid()), 'AG021', 'an unknown item');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, pg_temp.actor('a3'), '[{"label":"x","cents":0}]', 0, '[]', ARRAY[%L, %L]::uuid[])$q$, (SELECT acc_a FROM t), pg_temp.ev('u4'), pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t)), pg_temp.item((SELECT c2 FROM t), (SELECT svc1 FROM t))), 'AG015', 'two sessions in one bill');
SELECT pg_temp.fails(format($q$SELECT pg_temp.close_with('u4', 'a4', %L)$q$, pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), '42501', 'a viewer cannot close');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT used FROM booking_client_package_items WHERE id = pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 2, 'the refusals spent nothing');

-- the session must pay the service: the covered service is never charged on the same bill
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, pg_temp.actor('a3'), '[{"label":"Corte","cents":4000,"package":true}]', 0, '[{"method":"cash","cents":4000}]', ARRAY[%L]::uuid[])$q$, (SELECT acc_a FROM t), pg_temp.ev('u4'), pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'AG024', 'the marked session line must cost R$ 0');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, pg_temp.actor('a3'), '[{"label":"Corte (pacote)","cents":0,"package":true},{"label":" corte ","cents":4000}]', 0, '[{"method":"cash","cents":4000}]', ARRAY[%L]::uuid[])$q$, (SELECT acc_a FROM t), pg_temp.ev('u4'), pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'AG024', 'a session plus the service charged by name is refused (full price)');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, pg_temp.actor('a3'), '[{"label":"Outro nome","cents":0}]', 0, '[]', ARRAY[%L]::uuid[])$q$, (SELECT acc_a FROM t), pg_temp.ev('u4'), pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'AG024', 'a session without the marked line is refused');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, pg_temp.actor('a3'), '[{"label":"Corte","cents":0,"package":true}]', 0, '[]')$q$, (SELECT acc_a FROM t), pg_temp.ev('u4')), 'AG024', 'a marked line without a session is refused');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT used FROM booking_client_package_items WHERE id = pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 2, 'the refused bills spent nothing');

-- a PAID deposit and a session do not mix (the deposit wins): the bill cannot use the session
INSERT INTO booking_deposits(account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, expires_at, paid_at)
  SELECT acc_a, pg_temp.ev('u5'), c1, 'pay_u5', 'cus_a', 1000, 'paid', now(), now() FROM t;
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT pg_temp.close_with('u5', 'a3', %L)$q$, pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'AG025', 'a paid deposit refuses the session');
RESET ROLE;
DELETE FROM booking_deposits WHERE asaas_payment_id = 'pay_u5';

-- B's owner cannot use A's session (his role is checked in HIS account)
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, pg_temp.actor('b1'), '[{"label":"x","cents":0}]', 0, '[]', ARRAY[%L]::uuid[])$q$, (SELECT acc_b FROM t), pg_temp.ev('u4'), pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'AG009', 'B cannot reach A''s appointment');
RESET ROLE;

-- ================= reopen returns the session =================
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_reopen_closing(%L, %L, pg_temp.actor('a3'))$q$, (SELECT acc_a FROM t), pg_temp.ev('u1')), '42501', 'an agent cannot reopen');
SELECT pg_temp.ok(format($q$SELECT booking_reopen_closing(%L, %L, pg_temp.actor('a2'))$q$, (SELECT acc_a FROM t), pg_temp.ev('u1')), 'an admin reopens u1');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT used FROM booking_client_package_items WHERE id = pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 1, 'the session came back');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_package_uses WHERE closing_id = (SELECT id FROM booking_closings WHERE event_id = pg_temp.ev('u1'))), 0, 'the use is gone');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_package_uses), 1, 'the other use (u2) stays');
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_eq((SELECT appointments FROM booking_commission_summary((SELECT acc_a FROM t), pg_temp.actor('a2'), current_date - 1, current_date + 1)), 2, 'the reopened closing leaves the commission (u2 and u3 remain)');
-- and the same appointment can use a session again
SELECT pg_temp.ok(format($q$SELECT pg_temp.close_with('u1', 'a3', %L)$q$, pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'u1 closes again with a session');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT used FROM booking_client_package_items WHERE id = pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 2, 'used is 2 again');

-- ================= exhausted: never negative, never over =================
UPDATE booking_client_package_items SET used = qty WHERE id = pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t));
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT pg_temp.close_with('u4', 'a3', %L)$q$, pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'AG022', 'a package with no session left refuses');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t))), 0, 'an exhausted package is not offered');
RESET ROLE;
UPDATE booking_client_package_items SET used = 2 WHERE id = pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t));

-- ================= expired =================
UPDATE booking_client_packages SET expires_at = now() - interval '1 minute' WHERE contact_id = (SELECT c1 FROM t);
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT pg_temp.close_with('u4', 'a3', %L)$q$, pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'AG021', 'an expired package is refused');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t))), 0, 'an expired package is not offered');
RESET ROLE;
UPDATE booking_client_packages SET expires_at = now() + interval '30 days' WHERE contact_id = (SELECT c1 FROM t);

-- ================= the one that expires first is offered first =================
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[{"method":"cash","cents":30000}]')$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT p1 FROM t)), 'client 1 buys a second 10 cortes (expires in 90 days)');
SELECT pg_temp.assert_true((SELECT expires_at < now() + interval '40 days' FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t)) LIMIT 1), 'the first offered is the one that expires in 30 days');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t))), 2, 'both are offered');
RESET ROLE;

-- ================= cancel =================
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_package_cancel(%L, pg_temp.actor('a3'), %L, 'x')$q$, (SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE contact_id = (SELECT c2 FROM t))), '42501', 'an agent cannot cancel');
SELECT pg_temp.fails(format($q$SELECT booking_package_cancel(%L, pg_temp.actor('b1'), %L, 'x')$q$, (SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE contact_id = (SELECT c2 FROM t))), '42501', 'B''s owner cannot cancel A''s package');
SELECT pg_temp.fails(format($q$SELECT booking_package_cancel(%L, pg_temp.actor('b1'), %L, 'x')$q$, (SELECT acc_b FROM t), (SELECT id FROM booking_client_packages WHERE contact_id = (SELECT c2 FROM t))), 'AG021', 'nor through his own account');
SELECT pg_temp.fails(format($q$SELECT booking_package_cancel(%L, pg_temp.actor('a2'), %L, '   ')$q$, (SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE contact_id = (SELECT c2 FROM t))), 'AG015', 'a reason is required');
SELECT pg_temp.ok(format($q$SELECT booking_package_cancel(%L, pg_temp.actor('a2'), %L, 'Cliente desistiu, devolvido no balcao')$q$, (SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE contact_id = (SELECT c2 FROM t))), 'an admin cancels the 4+4');
SELECT pg_temp.fails(format($q$SELECT booking_package_cancel(%L, pg_temp.actor('a2'), %L, 'de novo')$q$, (SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE contact_id = (SELECT c2 FROM t))), 'AG023', 'cancelling twice');
SELECT pg_temp.fails(format($q$SELECT pg_temp.close_with('s1', 'a3', %L)$q$, pg_temp.item((SELECT c2 FROM t), (SELECT svc1 FROM t))), 'AG021', 'a cancelled package is refused');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT svc1 FROM t))), 0, 'a cancelled package is not offered');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT status = 'cancelled' AND cancelled_by = pg_temp.actor('a2') AND cancel_reason LIKE 'Cliente desistiu%' AND cancelled_at IS NOT NULL FROM booking_client_packages WHERE contact_id = (SELECT c2 FROM t)), 'the cancel is recorded with who and why');
SELECT pg_temp.assert_eq((SELECT count(*) FROM audit_log WHERE account_id = (SELECT acc_a FROM t) AND action = 'booking.package_cancelled'), 1, 'the cancel is audited');
-- a session already used stays used; a closed bill that used a session can still be reopened after the cancel
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_reopen_closing(%L, %L, pg_temp.actor('a2'))$q$, (SELECT acc_a FROM t), pg_temp.ev('u2')), 'reopening u2 still works');
RESET ROLE;

-- ================= cash register: counter sales and Pix online =================
-- Everything above was sold today. Today in the account time zone:
CREATE TEMP TABLE today AS SELECT (now() AT TIME ZONE booking_account_tz((SELECT acc_a FROM t)))::date AS d;
GRANT SELECT ON today TO service_role;
SET LOCAL ROLE service_role;
CREATE TEMP TABLE sum1 AS SELECT booking_cash_summary((SELECT acc_a FROM t), pg_temp.actor('a2'), (SELECT d FROM today)) AS j;
RESET ROLE;
-- sold today, not cancelled: 10 cortes (cash 10000 + card 20000), the cancelled 4+4 (pix) is out, the second 10 cortes (cash 30000)
SELECT pg_temp.assert_true((SELECT (j->>'packages_counter_count')::int = 2 AND (j->>'packages_counter_cents')::int = 60000 FROM sum1), 'the cash register lists the counter sales (2, R$ 600) and skips the cancelled one');
SELECT pg_temp.assert_true((SELECT (j->>'cash_cents')::int = 40000 AND (j->>'card_cents')::int = 20000 AND (j->>'pix_cents')::int = 4000 FROM sum1), 'counter sales join the payment methods (cash 400, card 200; pix 40 is the bill u3; the reopened u2 is out)');
SELECT pg_temp.assert_true((SELECT (j->>'packages_pix_count')::int = 0 FROM sum1), 'no Pix online package yet');
-- the methods add up to total_cents PLUS the counter package sales (total_cents is the bills only)
SELECT pg_temp.assert_true((SELECT (j->>'cash_cents')::int + (j->>'card_cents')::int + (j->>'pix_cents')::int + (j->>'other_cents')::int = (j->>'total_cents')::int + (j->>'packages_counter_cents')::int FROM sum1), 'sum of methods = total_cents + packages_counter_cents');

-- a Pix online package: needs the company's Asaas connection (version 0 in these fixtures)
INSERT INTO booking_payment_settings(account_id, asaas_env, asaas_key_enc, webhook_token_hash, webhook_path_id)
  SELECT acc_a, 'sandbox', 'enc', repeat('a', 64), repeat('b', 32) FROM t;
CREATE FUNCTION pg_temp.pix_row(contact uuid, pkg uuid, price int, pay_id text, exp interval) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('id', gen_random_uuid(), 'account_id', (SELECT acc_a FROM t), 'contact_id', contact, 'package_id', pkg, 'price_cents', price,
    'asaas_payment_id', pay_id, 'asaas_customer_id', 'cus_1', 'pix_payload', '000201...', 'pix_qr', 'iVBOR', 'pay_expires_at', now() + exp) $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 9000, 'pay_1', '30 minutes'), 0)$q$, (SELECT c1 FROM t), (SELECT p1 FROM t)), 'AG021', 'a package that is not on the page cannot be bought online');
SELECT pg_temp.fails(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 8999, 'pay_1', '30 minutes'), 0)$q$, (SELECT c1 FROM t), (SELECT p_page FROM t)), 'AG017', 'the charge price must be the catalog price');
SELECT pg_temp.fails(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 9000, 'pay_1', '30 minutes'), 7)$q$, (SELECT c1 FROM t), (SELECT p_page FROM t)), 'AG017', 'the Asaas connection changed');
SELECT pg_temp.fails(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 9000, 'pay_1', '30 minutes'), 0)$q$, (SELECT cb FROM t), (SELECT p_page FROM t)), 'AG021', 'a contact of another company');
SELECT pg_temp.fails(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 10000, 'pay_1', '30 minutes'), 0)$q$, (SELECT c1 FROM t), (SELECT p_off FROM t)), 'AG021', 'an inactive package');
SELECT pg_temp.ok(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 9000, 'pay_1', '30 minutes'), 0)$q$, (SELECT c1 FROM t), (SELECT p_page FROM t)), 'a Pix package is created pending');
SELECT pg_temp.fails(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 9000, 'pay_2', '30 minutes'), 0)$q$, (SELECT c1 FROM t), (SELECT p_page FROM t)), '23505', 'one open Pix per client and package');
SELECT pg_temp.fails(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 9000, 'pay_1', '30 minutes'), 0)$q$, (SELECT c2 FROM t), (SELECT p_page FROM t)), '23505', 'the same Asaas charge cannot back two packages');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT status = 'pending' AND source = 'pix' AND paid_at IS NULL AND expires_at IS NULL AND price_cents = 9000 FROM booking_client_packages WHERE asaas_payment_id = 'pay_1'), 'pending: no expiry, not paid');
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t)) WHERE package_name = 'Na pagina'), 0, 'a pending package gives no session');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_packages_to_settle(10)), 0, 'not expired yet: nothing to sweep');
SELECT pg_temp.assert_true((SELECT booking_package_mark_paid((SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE asaas_payment_id = 'pay_1'))), 'paying activates it');
SELECT pg_temp.assert_true((SELECT NOT booking_package_mark_paid((SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE asaas_payment_id = 'pay_1'))), 'a second payment notice changes nothing');
SELECT pg_temp.assert_true((SELECT NOT booking_package_mark_paid((SELECT acc_b FROM t), (SELECT id FROM booking_client_packages WHERE asaas_payment_id = 'pay_1'))), 'B cannot mark A''s package paid');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT status = 'active' AND paid_at IS NOT NULL AND expires_at IS NULL FROM booking_client_packages WHERE asaas_payment_id = 'pay_1'), 'active after the payment (this one never expires)');
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_eq((SELECT remaining FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t)) WHERE package_name = 'Na pagina'), 3, 'now it gives its 3 sessions');
-- a Pix that is not paid in time
SELECT pg_temp.ok(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 9000, 'pay_3', '30 minutes'), 0)$q$, (SELECT c2 FROM t), (SELECT p_page FROM t)), 'client 2 starts a Pix');
RESET ROLE;
UPDATE booking_client_packages SET pay_expires_at = now() - interval '1 second' WHERE asaas_payment_id = 'pay_3';
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_true((SELECT count(*) = 1 AND min(reason) = 'expired' FROM booking_packages_to_settle(10)), 'the sweep finds the Pix that expired');
SELECT pg_temp.assert_true((SELECT booking_package_void_pending((SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE asaas_payment_id = 'pay_3'))), 'the unpaid Pix is cancelled');
SELECT pg_temp.assert_true((SELECT NOT booking_package_void_pending((SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE asaas_payment_id = 'pay_1'))), 'a paid one is never voided');
SELECT pg_temp.assert_true((SELECT NOT booking_package_mark_paid((SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE asaas_payment_id = 'pay_3'))), 'a cancelled Pix cannot be activated afterwards');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_packages_to_settle(10)), 0, 'nothing left to sweep');
-- an admin cancelling a Pix that is still pending: who and why stay on record, and it is audited
SELECT pg_temp.ok(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 9000, 'pay_5', '30 minutes'), 0)$q$, (SELECT c1 FROM t), (SELECT p_page FROM t)), 'client 1 starts another Pix');
SELECT pg_temp.fails(format($q$SELECT booking_package_void_pending(%L, (SELECT id FROM booking_client_packages WHERE asaas_payment_id = 'pay_5'), pg_temp.actor('a3'), 'x')$q$, (SELECT acc_a FROM t)), '42501', 'an agent cannot cancel a pending Pix with an actor');
SELECT pg_temp.fails(format($q$SELECT booking_package_void_pending(%L, (SELECT id FROM booking_client_packages WHERE asaas_payment_id = 'pay_5'), pg_temp.actor('a2'), '  ')$q$, (SELECT acc_a FROM t)), 'AG015', 'the admin must give a reason');
SELECT pg_temp.assert_true((SELECT booking_package_void_pending((SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE asaas_payment_id = 'pay_5'), pg_temp.actor('a2'), 'Cliente pediu')), 'the admin cancels the pending Pix');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT status = 'cancelled' AND cancelled_by = pg_temp.actor('a2') AND cancel_reason = 'Cliente pediu' FROM booking_client_packages WHERE asaas_payment_id = 'pay_5'), 'the admin and the admin''s reason are kept (not "Pix não pago no prazo")');
SELECT pg_temp.assert_eq((SELECT count(*) FROM audit_log WHERE account_id = (SELECT acc_a FROM t) AND action = 'booking.package_cancelled' AND metadata->>'was' = 'pending'), 1, 'and it is audited');
SET LOCAL ROLE service_role;
CREATE TEMP TABLE sum2 AS SELECT booking_cash_summary((SELECT acc_a FROM t), pg_temp.actor('a1'), (SELECT d FROM today)) AS j;
RESET ROLE;
SELECT pg_temp.assert_true((SELECT (j->>'packages_pix_count')::int = 1 AND (j->>'packages_pix_cents')::int = 9000 FROM sum2), 'the Pix online package shows in the cash register next to the deposits');
SELECT pg_temp.assert_true((SELECT (j->>'packages_counter_cents')::int = 60000 AND (j->>'cash_cents')::int = 40000 AND (j->>'pix_cents')::int = 4000 FROM sum2), 'and does not add to the counter or to the drawer');
-- who reads the cash
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_cash_summary(%L, pg_temp.actor('a3'), (SELECT d FROM today))$q$, (SELECT acc_a FROM t)), '42501', 'an agent cannot read the cash');
SELECT pg_temp.assert_eq((booking_cash_summary((SELECT acc_b FROM t), pg_temp.actor('b1'), (SELECT d FROM today))->>'packages_counter_count')::int, 0, 'B''s cash has none of A''s sales');
RESET ROLE;

-- ================= a checked day: AG019 =================
-- The drawer: opening 1000 + cash received today 40000 (two package sales in cash) => expected 41000.
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_cash_close_day(%L, pg_temp.actor('a2'), (SELECT d FROM today), 1000, 41000, NULL)$q$, (SELECT acc_a FROM t)), 'the admin checks the drawer');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT cash_cents = 40000 AND difference_cents = 0 FROM booking_cash_days WHERE account_id = (SELECT acc_a FROM t) AND reopened_at IS NULL), 'the package cash is in the drawer: difference 0');
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[{"method":"cash","cents":30000}]')$q$, (SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT p1 FROM t)), 'AG019', 'no counter sale on a checked day');
SELECT pg_temp.fails(format($q$SELECT booking_package_cancel(%L, pg_temp.actor('a2'), %L, 'tarde demais')$q$, (SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE contact_id = (SELECT c1 FROM t) AND source = 'counter' AND status = 'active' LIMIT 1)), 'AG019', 'a counter sale of a checked day cannot be cancelled');
SELECT pg_temp.fails(format($q$SELECT pg_temp.close_with('s2', 'a3', %L)$q$, pg_temp.item((SELECT c1 FROM t), (SELECT svc1 FROM t))), 'AG019', 'no closing on a checked day');
-- a Pix online package still comes in (the money already arrived at the company's Asaas)
SELECT pg_temp.ok(format($q$SELECT booking_package_create_pix(pg_temp.pix_row(%L, %L, 9000, 'pay_4', '30 minutes'), 0)$q$, (SELECT c2 FROM t), (SELECT p_page FROM t)), 'a Pix can still be created on a checked day');
SELECT pg_temp.assert_true((SELECT booking_package_mark_paid((SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE asaas_payment_id = 'pay_4'))), 'and paid: it never touches the drawer');
SELECT pg_temp.ok(format($q$SELECT booking_cash_reopen_day(%L, pg_temp.actor('a2'), (SELECT d FROM today))$q$, (SELECT acc_a FROM t)), 'the day is reopened');
SELECT pg_temp.ok(format($q$SELECT booking_package_cancel(%L, pg_temp.actor('a2'), %L, 'agora pode')$q$, (SELECT acc_a FROM t), (SELECT id FROM booking_client_packages WHERE contact_id = (SELECT c1 FROM t) AND source = 'counter' AND status = 'active' LIMIT 1)), 'now it can be cancelled');
RESET ROLE;

-- ================= the "no deposit" sweep leaves a covered booking alone =================
UPDATE booking_payment_settings SET deposit_mode = 'fixed', deposit_fixed_cents = 1000, hold_minutes = 30 WHERE account_id = (SELECT acc_a FROM t);
UPDATE booking_payment_settings SET deposit_on_since = now() - interval '5 hours' WHERE account_id = (SELECT acc_a FROM t);
-- s2 belongs to client 2 (all of client 2's packages are cancelled once pay_4 is) and r1 to client 1 (the "Na pagina" has 3 cuts).
UPDATE booking_client_packages SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'teste' WHERE asaas_payment_id = 'pay_4';
UPDATE calendar_events SET booking_source = 'client', status = 'scheduled', created_at = now() - interval '2 hours'
 WHERE id IN (pg_temp.ev('s2'), pg_temp.ev('r1'));
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_true((SELECT count(*) = 1 AND bool_and(reason = 'no_deposit' AND id = pg_temp.ev('s2')) FROM booking_deposits_to_settle(200) WHERE account_id = (SELECT acc_a FROM t)),
  'only the booking WITHOUT cover is swept as no_deposit (client 2 has no session; client 1 is covered by the Na pagina package)');
RESET ROLE;

-- a session is reserved by the booking that came first: 1 session left + 2 bookings => the second one is swept (needs a deposit)
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_package_sell_counter(%L, pg_temp.actor('a3'), %L, %L, '[{"method":"cash","cents":30000}]')$q$, (SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT p1 FROM t)), 'client 2 buys 10 cortes');
RESET ROLE;
UPDATE booking_client_package_items SET used = 9 WHERE client_package_id = (SELECT id FROM booking_client_packages WHERE contact_id = (SELECT c2 FROM t) AND status = 'active');
UPDATE calendar_events SET booking_source = 'client', status = 'scheduled', created_at = now() - interval '110 minutes' WHERE id = pg_temp.ev('s3');
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_true((SELECT count(*) = 1 AND bool_and(reason = 'no_deposit' AND id = pg_temp.ev('s3')) FROM booking_deposits_to_settle(200) WHERE account_id = (SELECT acc_a FROM t)),
  'one session left, two bookings (s2 first, s3 second): only the second is swept as no_deposit');
RESET ROLE;

-- ================= nothing of 117 / 119 was lost =================
SELECT pg_temp.assert_true((SELECT count(*) = 1 FROM pg_proc WHERE proname = 'booking_close_appointment'), 'a single booking_close_appointment (no ambiguous overload)');
SELECT pg_temp.assert_true((SELECT count(*) = 1 FROM pg_proc WHERE proname = 'booking_reopen_closing'), 'a single booking_reopen_closing');
SELECT pg_temp.assert_true(has_function_privilege('service_role', 'booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb, uuid[])', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb, uuid[])', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb, uuid[])', 'EXECUTE'), 'the 076 rule on the closing function');
SELECT pg_temp.assert_true(NOT has_function_privilege('service_role', 'booking_package_add_items(uuid, uuid, integer, jsonb)', 'EXECUTE'), 'the internal helper is not callable');

ROLLBACK;
\echo 'booking_packages.sql: all assertions passed'
