-- ============================================================
-- Migration 121 (assinatura mensal): plan CHECKs, counter sale, Pix online rows, the monthly package (one per period,
-- idempotent webhook), a late payment (born expired), sessions that do not accumulate, cancel keeping the paid month,
-- the sweep list, the commission on the session value, isolation between companies, the cash register and AG019.
-- Nothing is committed (ends in ROLLBACK). Needs 117, 119, 120 and 121 applied (each has its own BEGIN/COMMIT):
--   docker exec -i supabase_db_semprecrm psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/migrations/121_booking_subscriptions.sql
--   docker exec -i supabase_db_semprecrm psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/booking_subscriptions.sql
-- Round trip: apply, test, supabase/rollback/121_rollback.sql, apply, test again. Never `supabase db reset`.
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
 ('13000000-0000-4000-8000-0000000000a1', 'owner-a@sub.test', '{"full_name":"Owner A"}'),
 ('13000000-0000-4000-8000-0000000000a2', 'admin-a@sub.test', '{"full_name":"Admin A"}'),
 ('13000000-0000-4000-8000-0000000000a3', 'agent-a@sub.test', '{"full_name":"Agent A"}'),
 ('13000000-0000-4000-8000-0000000000a4', 'viewer-a@sub.test', '{"full_name":"Viewer A"}'),
 ('13000000-0000-4000-8000-0000000000b1', 'owner-b@sub.test', '{"full_name":"Owner B"}');
CREATE TEMP TABLE t AS
SELECT (SELECT account_id FROM profiles WHERE user_id = '13000000-0000-4000-8000-0000000000a1') AS acc_a,
       (SELECT account_id FROM profiles WHERE user_id = '13000000-0000-4000-8000-0000000000b1') AS acc_b,
       NULL::uuid AS c1, NULL::uuid AS c2, NULL::uuid AS cb, NULL::uuid AS svc1, NULL::uuid AS svc2, NULL::uuid AS svc_b,
       NULL::uuid AS res1, NULL::uuid AS pl1, NULL::uuid AS pl_off, NULL::uuid AS pl_page, NULL::uuid AS s1, NULL::uuid AS s2, NULL::uuid AS s3;
GRANT SELECT ON t TO anon, authenticated, service_role;
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'admin'  WHERE user_id = '13000000-0000-4000-8000-0000000000a2';
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'agent'  WHERE user_id = '13000000-0000-4000-8000-0000000000a3';
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'viewer' WHERE user_id = '13000000-0000-4000-8000-0000000000a4';

DO $$
DECLARE v_c1 uuid; v_c2 uuid; v_cb uuid; v_s1 uuid; v_s2 uuid; v_sb uuid; v_r1 uuid;
BEGIN
  INSERT INTO contacts(user_id, account_id, phone, name) SELECT '13000000-0000-4000-8000-0000000000a1', acc_a, '+5511977950001', 'Cliente 1' FROM t RETURNING id INTO v_c1;
  INSERT INTO contacts(user_id, account_id, phone, name) SELECT '13000000-0000-4000-8000-0000000000a1', acc_a, '+5511977950002', 'Cliente 2' FROM t RETURNING id INTO v_c2;
  INSERT INTO contacts(user_id, account_id, phone, name) SELECT '13000000-0000-4000-8000-0000000000b1', acc_b, '+5511977960003', 'Cliente B' FROM t RETURNING id INTO v_cb;
  INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) SELECT acc_a, 'Corte', 30, 4000 FROM t RETURNING id INTO v_s1;
  INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) SELECT acc_a, 'Barba', 30, 2000 FROM t RETURNING id INTO v_s2;
  INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) SELECT acc_b, 'Corte B', 30, 5000 FROM t RETURNING id INTO v_sb;
  INSERT INTO agenda_resources(account_id, name, commission_percent) SELECT acc_a, 'Prof 1', 10 FROM t RETURNING id INTO v_r1;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id) SELECT v_r1, v_s1, acc_a FROM t;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id) SELECT v_r1, v_s2, acc_a FROM t;
  UPDATE t SET c1 = v_c1, c2 = v_c2, cb = v_cb, svc1 = v_s1, svc2 = v_s2, svc_b = v_sb, res1 = v_r1;
END $$;
-- A's Asaas is connected (version 0); B's is not.
INSERT INTO booking_payment_settings(account_id, asaas_env, asaas_key_enc, webhook_token_hash, webhook_path_id)
  SELECT acc_a, 'sandbox', 'enc', repeat('a', 64), repeat('1', 32) FROM t;

-- The test moves updated_at by hand (the sweep orders and throttles by it): the trigger that stamps it is off in this transaction.
ALTER TABLE booking_subscriptions DISABLE TRIGGER set_updated_at;
CREATE FUNCTION pg_temp.actor(s text) RETURNS uuid LANGUAGE sql AS $$ SELECT ('13000000-0000-4000-8000-0000000000' || s)::uuid $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;

-- ================= catalog: CHECKs and the item trigger =================
-- pl1 = Mensal 4 cortes R$ 120. pl_page = on the page, R$ 90, 2 cortes + 2 barbas. pl_off = inactive.
INSERT INTO booking_subscription_plans(account_id, name, price_cents, items, on_page)
  SELECT acc_a, 'Mensal 4 cortes', 12000, jsonb_build_array(jsonb_build_object('service_id', svc1, 'qty', 4)), false FROM t;
INSERT INTO booking_subscription_plans(account_id, name, price_cents, items, on_page)
  SELECT acc_a, 'Mensal na pagina', 9000, jsonb_build_array(jsonb_build_object('service_id', svc1, 'qty', 2), jsonb_build_object('service_id', svc2, 'qty', 2)), true FROM t;
INSERT INTO booking_subscription_plans(account_id, name, price_cents, items, on_page, active)
  SELECT acc_a, 'Antigo', 5000, jsonb_build_array(jsonb_build_object('service_id', svc1, 'qty', 1)), true, false FROM t;
UPDATE t SET pl1 = (SELECT id FROM booking_subscription_plans WHERE name = 'Mensal 4 cortes'),
             pl_page = (SELECT id FROM booking_subscription_plans WHERE name = 'Mensal na pagina'),
             pl_off = (SELECT id FROM booking_subscription_plans WHERE name = 'Antigo');

SELECT pg_temp.fails(format($q$INSERT INTO booking_subscription_plans(account_id, name, price_cents, items) VALUES (%L, 'x', 99, '[{"service_id":"%s","qty":1}]')$q$, (SELECT acc_a FROM t), (SELECT svc1 FROM t)), '23514', 'price under R$ 1,00');
SELECT pg_temp.fails(format($q$INSERT INTO booking_subscription_plans(account_id, name, price_cents, items) VALUES (%L, '  ', 1000, '[{"service_id":"%s","qty":1}]')$q$, (SELECT acc_a FROM t), (SELECT svc1 FROM t)), '23514', 'blank name');
SELECT pg_temp.fails(format($q$INSERT INTO booking_subscription_plans(account_id, name, price_cents, items) VALUES (%L, 'x', 1000, '[]')$q$, (SELECT acc_a FROM t)), '23514', 'no items');
SELECT pg_temp.fails(format($q$INSERT INTO booking_subscription_plans(account_id, name, price_cents, items) VALUES (%L, 'x', 1000, (SELECT jsonb_agg(jsonb_build_object('service_id', gen_random_uuid(), 'qty', 1)) FROM generate_series(1, 11)))$q$, (SELECT acc_a FROM t)), '23514', 'eleven items');
SELECT pg_temp.fails(format($q$INSERT INTO booking_subscription_plans(account_id, name, price_cents, items) VALUES (%L, 'x', 1000, '[{"service_id":"%s","qty":1},{"service_id":"%s","qty":2}]')$q$, (SELECT acc_a FROM t), (SELECT svc1 FROM t), (SELECT svc1 FROM t)), '23514', 'the same service twice');
SELECT pg_temp.fails(format($q$INSERT INTO booking_subscription_plans(account_id, name, price_cents, items) VALUES (%L, 'x', 1000, '[{"service_id":"%s","qty":1}]')$q$, (SELECT acc_a FROM t), (SELECT svc_b FROM t)), '23514', 'a service of another company');

-- ================= counter sale =================
-- p_row: {id, contact_id, plan_id, asaas_subscription_id, asaas_customer_id}
CREATE FUNCTION pg_temp.row_for(sub uuid, contact uuid, plan uuid, asaas_sub text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('id', sub, 'contact_id', contact, 'plan_id', plan, 'asaas_subscription_id', asaas_sub, 'asaas_customer_id', 'cus_1') $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;
UPDATE t SET s1 = gen_random_uuid(), s2 = gen_random_uuid(), s3 = gen_random_uuid();

SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('a3'), pg_temp.row_for(%L, %L, %L, 'sub_1'), '[{"method":"cash","cents":5000},{"method":"card","cents":7000}]', 0)$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t), (SELECT c1 FROM t), (SELECT pl1 FROM t)), 'an agent sells the first month, cash + card');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('a4'), pg_temp.row_for(gen_random_uuid(), %L, %L, 'sub_x'), '[{"method":"cash","cents":12000}]', 0)$q$, (SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT pl1 FROM t)), '42501', 'a viewer cannot sell');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('b1'), pg_temp.row_for(gen_random_uuid(), %L, %L, 'sub_x'), '[{"method":"cash","cents":12000}]', 0)$q$, (SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT pl1 FROM t)), '42501', 'B''s owner cannot sell in A');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('b1'), pg_temp.row_for(gen_random_uuid(), %L, %L, 'sub_x'), '[{"method":"cash","cents":12000}]', 0)$q$, (SELECT acc_b FROM t), (SELECT cb FROM t), (SELECT pl1 FROM t)), 'AG017', 'B has no Asaas connection');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('a3'), pg_temp.row_for(gen_random_uuid(), %L, %L, 'sub_x'), '[{"method":"cash","cents":12000}]', 7)$q$, (SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT pl1 FROM t)), 'AG017', 'the Asaas connection changed since the subscription was made');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('a3'), pg_temp.row_for(gen_random_uuid(), %L, %L, 'sub_x'), '[{"method":"cash","cents":12000}]', 0)$q$, (SELECT acc_a FROM t), (SELECT cb FROM t), (SELECT pl1 FROM t)), 'AG021', 'a contact of another company');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('a3'), pg_temp.row_for(gen_random_uuid(), %L, %L, 'sub_x'), '[{"method":"cash","cents":12000}]', 0)$q$, (SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT pl_off FROM t)), 'AG021', 'an inactive plan');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('a3'), pg_temp.row_for(gen_random_uuid(), %L, %L, 'sub_x'), '[{"method":"cash","cents":11999}]', 0)$q$, (SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT pl1 FROM t)), 'AG015', 'payments must add up to the price (short)');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('a3'), pg_temp.row_for(gen_random_uuid(), %L, %L, 'sub_x'), '[{"method":"gold","cents":12000}]', 0)$q$, (SELECT acc_a FROM t), (SELECT c2 FROM t), (SELECT pl1 FROM t)), 'AG015', 'a payment method that does not exist');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('a3'), pg_temp.row_for(gen_random_uuid(), %L, %L, 'sub_x'), '[{"method":"cash","cents":12000}]', 0)$q$, (SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT pl1 FROM t)), '23505', 'the same client cannot hold the same plan twice');
RESET ROLE;

SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscriptions WHERE account_id = (SELECT acc_a FROM t)), 1, 'one subscription, none from the refused attempts');
SELECT pg_temp.assert_true((SELECT status = 'active' AND source = 'counter' AND name = 'Mensal 4 cortes' AND price_cents = 12000 AND sold_by = pg_temp.actor('a3')
  AND current_period_end BETWEEN now() + interval '27 days' AND now() + interval '32 days'
  FROM booking_subscriptions WHERE id = (SELECT s1 FROM t)), 'active, frozen, the first period runs about one month');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages WHERE subscription_id = (SELECT s1 FROM t)), 1, 'the first month made one package');
SELECT pg_temp.assert_true((SELECT source = 'subscription' AND status = 'active' AND name = 'Mensal 4 cortes' AND expires_at = (SELECT current_period_end FROM booking_subscriptions WHERE id = (SELECT s1 FROM t))
  AND payments = '[]'::jsonb AND package_id IS NULL AND contact_id = (SELECT c1 FROM t) FROM booking_client_packages WHERE subscription_id = (SELECT s1 FROM t)), 'the monthly package is valid until the end of the period');
SELECT pg_temp.assert_true((SELECT qty = 4 AND used = 0 AND session_value_cents = 3000 FROM booking_client_package_items i JOIN booking_client_packages p ON p.id = i.client_package_id WHERE p.subscription_id = (SELECT s1 FROM t)), '4 sessions, each frozen at R$ 30 (the 4a split)');
SELECT pg_temp.assert_eq((SELECT count(*) FROM audit_log WHERE account_id = (SELECT acc_a FROM t) AND action = 'booking.subscription_sold'), 1, 'a sale is audited');
-- editing the plan later changes nothing that was signed
UPDATE booking_subscription_plans SET name = 'Renomeado', price_cents = 99900 WHERE id = (SELECT pl1 FROM t);
SELECT pg_temp.assert_true((SELECT name = 'Mensal 4 cortes' AND price_cents = 12000 FROM booking_subscriptions WHERE id = (SELECT s1 FROM t)), 'plan edits do not touch the contract');
UPDATE booking_subscription_plans SET name = 'Mensal 4 cortes', price_cents = 12000 WHERE id = (SELECT pl1 FROM t);
SELECT pg_temp.fails(format($q$UPDATE booking_subscriptions SET payments = '[{"method":"cash","cents":1}]' WHERE id = %L$q$, (SELECT s1 FROM t)), '23514', 'the first payment always adds up to the price');
SELECT pg_temp.fails(format($q$UPDATE booking_subscriptions SET status = 'cancelled' WHERE id = %L$q$, (SELECT s1 FROM t)), '23514', 'a cancelled contract needs its date and reason');

-- ================= the cash register: counter sale joins the methods =================
SELECT pg_temp.assert_true((SELECT (j->>'subscriptions_counter_count')::int = 1 AND (j->>'subscriptions_counter_cents')::int = 12000
  AND (j->>'cash_cents')::int = 5000 AND (j->>'card_cents')::int = 7000 AND (j->>'subscriptions_pix_count')::int = 0
  FROM (SELECT booking_cash_summary((SELECT acc_a FROM t), pg_temp.actor('a2'), (now() AT TIME ZONE booking_account_tz((SELECT acc_a FROM t)))::date) AS j) x), 'the first month is "Assinaturas vendidas" and sums into the methods');

-- ================= isolation and who reads what =================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '13000000-0000-4000-8000-0000000000a3', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscriptions), 1, 'an agent of A reads A''s subscriptions');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscription_plans), 3, 'and the plans');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscription_payments), 0, 'and the payments (none yet)');
SELECT pg_temp.fails($q$SELECT pix_payload FROM booking_subscriptions$q$, '42501', 'the Pix text is not readable by a user');
SELECT pg_temp.fails($q$SELECT asaas_subscription_id FROM booking_subscriptions$q$, '42501', 'nor the Asaas ids');
SELECT pg_temp.fails($q$SELECT * FROM booking_subscriptions$q$, '42501', 'select * is refused');
SELECT pg_temp.fails($q$SELECT asaas_payment_id FROM booking_subscription_payments$q$, '42501', 'nor the Asaas payment ids');
SELECT pg_temp.fails($q$UPDATE booking_subscriptions SET status = 'cancelled'$q$, '42501', 'a user cannot change a contract by hand');
SELECT pg_temp.fails($q$INSERT INTO booking_subscription_plans(account_id, name, price_cents, items) VALUES (gen_random_uuid(), 'x', 1000, '[]')$q$, '42501', 'a user cannot write the catalog');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_record_payment(%L, %L, 'pay_x', 12000)$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t)), '42501', 'the RPCs are for the service role only');
SELECT set_config('request.jwt.claim.sub', '13000000-0000-4000-8000-0000000000a4', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscriptions), 0, 'a viewer reads none');
SELECT set_config('request.jwt.claim.sub', '13000000-0000-4000-8000-0000000000b1', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscriptions), 0, 'B reads none of A''s subscriptions');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscription_plans), 0, 'nor the plans');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE anon;
SELECT pg_temp.fails($q$SELECT count(*) FROM booking_subscriptions$q$, '42501', 'anon reads nothing');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_contact_package_items((SELECT acc_b FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t))), 0, 'B cannot see A''s client sessions');
SELECT pg_temp.assert_eq((SELECT remaining FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t))), 4, 'client 1 has the 4 sessions of the month');

-- ================= month 2: the webhook, repeated =================
SELECT pg_temp.assert_true((SELECT j->>'outcome' = 'renewed' FROM (SELECT booking_subscription_record_payment((SELECT acc_a FROM t), (SELECT s1 FROM t), 'pay_m2', 12000) AS j) x), 'the second mensalidade renews');
SELECT pg_temp.assert_true((SELECT j->>'outcome' = 'duplicate' FROM (SELECT booking_subscription_record_payment((SELECT acc_a FROM t), (SELECT s1 FROM t), 'pay_m2', 12000) AS j) x), 'the same webhook again is a no-op');
SELECT pg_temp.assert_true((SELECT j->>'outcome' = 'duplicate' FROM (SELECT booking_subscription_record_payment((SELECT acc_a FROM t), (SELECT s1 FROM t), 'pay_m2', 12000) AS j) x), 'and again');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_record_payment(%L, %L, 'pay_wrong', 11999)$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t)), 'AG015', 'a payment of another value is refused');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_record_payment(%L, %L, 'pay_other', 12000)$q$, (SELECT acc_b FROM t), (SELECT s1 FROM t)), 'AG021', 'B cannot record a payment on A''s contract');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages WHERE subscription_id = (SELECT s1 FROM t)), 2, 'two months, two packages (the repeated webhook made none)');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscription_payments WHERE subscription_id = (SELECT s1 FROM t)), 1, 'one payment on record');
SELECT pg_temp.assert_true((SELECT p2.period_start = p1.expires_at AND p2.expires_at > p1.expires_at + interval '27 days'
  FROM booking_client_packages p1, booking_client_packages p2
 WHERE p1.subscription_id = (SELECT s1 FROM t) AND p2.subscription_id = (SELECT s1 FROM t) AND p1.sold_at < p2.period_start AND p2.period_start > p1.period_start), 'period 2 starts when period 1 ends');
SELECT pg_temp.assert_true((SELECT current_period_end = (SELECT max(expires_at) FROM booking_client_packages WHERE subscription_id = (SELECT s1 FROM t)) FROM booking_subscriptions WHERE id = (SELECT s1 FROM t)), 'the contract points at the end of the latest period');
SELECT pg_temp.assert_true((SELECT (j->>'subscriptions_pix_count')::int = 1 AND (j->>'subscriptions_pix_cents')::int = 12000 AND (j->>'cash_cents')::int = 5000
  FROM (SELECT booking_cash_summary((SELECT acc_a FROM t), pg_temp.actor('a2'), (now() AT TIME ZONE booking_account_tz((SELECT acc_a FROM t)))::date) AS j) x), 'a mensalidade paid through Asaas is "Pix pelo Asaas" and does not sum into the counter');

-- ================= changing the Asaas connection with a live subscription =================
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_payments_change(%L, '{"asaas_env":"sandbox"}'::jsonb, true)$q$, (SELECT acc_a FROM t)), 'AG017', 'swapping or disconnecting the Asaas is refused while a subscription is live');
RESET ROLE;

-- ================= a skipped month: the paid charge covers ITS month =================
SAVEPOINT skipped;
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_true((SELECT (j->>'period_start')::timestamptz >= (SELECT current_period_end + interval '27 days' FROM booking_subscriptions WHERE id = (SELECT s1 FROM t))
  FROM (SELECT booking_subscription_record_payment((SELECT acc_a FROM t), (SELECT s1 FROM t), 'pay_skip', 12000,
        ((SELECT current_period_end FROM booking_subscriptions WHERE id = (SELECT s1 FROM t)) + interval '2 months')::date) AS j) x), 'a charge paid after a skipped month starts at its own due date, not one period behind');
RESET ROLE;
ROLLBACK TO SAVEPOINT skipped;

-- ================= sessions do not accumulate =================
-- Month 1 ends (its package expires) with 4 sessions unused: only month 2's 4 sessions remain, not 8.
UPDATE booking_client_packages SET expires_at = now() - interval '1 minute' WHERE subscription_id = (SELECT s1 FROM t) AND period_start < now() + interval '1 day';
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t))), 1, 'only the package of the current month is usable');
RESET ROLE;
-- (the future-dated month 2 is usable: remaining is its own 4, never 8)
SELECT pg_temp.assert_eq((SELECT sum(remaining) FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t))), 4, 'the unused sessions of the expired month are gone');

-- ================= a late payment: the package is born expired =================
-- The contract's paid period ended 45 days ago; the next mensalidade is paid now: its period (45 .. 15 days ago) is over.
UPDATE booking_subscriptions SET current_period_end = now() - interval '45 days' WHERE id = (SELECT s1 FROM t);
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_subscription_record_payment(%L, %L, 'pay_late', 12000)$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t)), 'the late mensalidade is accepted');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT expires_at < now() AND status = 'active' FROM booking_client_packages WHERE subscription_id = (SELECT s1 FROM t) AND period_start < now() - interval '40 days'), 'the late package is born already expired');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages WHERE subscription_id = (SELECT s1 FROM t)), 3, 'three packages in all');
UPDATE booking_subscriptions SET current_period_end = (SELECT max(expires_at) FROM booking_client_packages WHERE subscription_id = (SELECT s1 FROM t) AND period_start > now()) WHERE id = (SELECT s1 FROM t);

-- ================= Pix online: pending, first payment activates =================
-- p_row for create_pix: {id, account_id, contact_id, plan_id, price_cents, asaas_*, asaas_payment_id, pix_*, first_pay_expires_at}
CREATE FUNCTION pg_temp.pix_row(sub uuid, contact uuid, plan uuid, price int, asaas_sub text, pay text, expires timestamptz) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('id', sub, 'account_id', (SELECT acc_a FROM t), 'contact_id', contact, 'plan_id', plan, 'price_cents', price,
    'asaas_subscription_id', asaas_sub, 'asaas_customer_id', 'cus_2', 'asaas_payment_id', pay, 'pix_payload', '000201pix', 'pix_qr', 'QUJD', 'first_pay_expires_at', expires) $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_subscription_create_pix(pg_temp.pix_row(%L, %L, %L, 9000, 'sub_2', 'pay_f2', now() + interval '30 minutes'), 0)$q$, (SELECT s2 FROM t), (SELECT c2 FROM t), (SELECT pl_page FROM t)), 'the page creates a pending subscription');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_create_pix(pg_temp.pix_row(gen_random_uuid(), %L, %L, 9000, 'sub_3', 'pay_f3', now() + interval '30 minutes'), 0)$q$, (SELECT c2 FROM t), (SELECT pl_page FROM t)), '23505', 'a second open Pix for the same client and plan');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_create_pix(pg_temp.pix_row(gen_random_uuid(), %L, %L, 9000, 'sub_3', 'pay_f3', now() + interval '30 minutes'), 0)$q$, (SELECT c1 FROM t), (SELECT pl1 FROM t)), 'AG021', 'a plan that is not on the page cannot be bought online');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_create_pix(pg_temp.pix_row(gen_random_uuid(), %L, %L, 9001, 'sub_3', 'pay_f3', now() + interval '30 minutes'), 0)$q$, (SELECT c1 FROM t), (SELECT pl_page FROM t)), 'AG017', 'the price of the plan changed since the charge');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_create_pix(pg_temp.pix_row(gen_random_uuid(), %L, %L, 9000, 'sub_3', 'pay_f3', now() + interval '30 minutes'), 3)$q$, (SELECT c1 FROM t), (SELECT pl_page FROM t)), 'AG017', 'the Asaas connection changed');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_create_pix(pg_temp.pix_row(gen_random_uuid(), %L, %L, 9000, 'sub_3', 'pay_f3', now() + interval '30 minutes'), 0)$q$, (SELECT cb FROM t), (SELECT pl_page FROM t)), 'AG021', 'a contact of another company');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT status = 'pending' AND source = 'pix' AND current_period_end IS NULL FROM booking_subscriptions WHERE id = (SELECT s2 FROM t)), 'pending, no period yet');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages WHERE subscription_id = (SELECT s2 FROM t)), 0, 'a pending subscription has no sessions');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscriptions_to_settle(50) WHERE id = (SELECT s2 FROM t)), 0, 'it is not in the sweep before the 30 minutes');
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_subscription_record_payment(%L, %L, 'pay_notfirst', 9000)$q$, (SELECT acc_a FROM t), (SELECT s2 FROM t)), 'AG023', 'a pending subscription only takes ITS first charge');
RESET ROLE;
UPDATE booking_subscriptions SET first_pay_expires_at = now() - interval '1 minute' WHERE id = (SELECT s2 FROM t);
SELECT pg_temp.assert_true((SELECT reason = 'expired' FROM booking_subscriptions_to_settle(50) WHERE id = (SELECT s2 FROM t)), 'after 30 minutes the sweep lists it as expired');
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_true((SELECT j->>'outcome' = 'activated' AND (j->>'period_end')::timestamptz > now() + interval '27 days'
  FROM (SELECT booking_subscription_record_payment((SELECT acc_a FROM t), (SELECT s2 FROM t), 'pay_f2', 9000) AS j) x), 'the first charge activates and opens period 1 now');
SELECT pg_temp.assert_true((SELECT j->>'outcome' = 'duplicate' FROM (SELECT booking_subscription_record_payment((SELECT acc_a FROM t), (SELECT s2 FROM t), 'pay_f2', 9000) AS j) x), 'the webhook again changes nothing');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT status = 'active' AND current_period_end IS NOT NULL FROM booking_subscriptions WHERE id = (SELECT s2 FROM t)), 'active');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages WHERE subscription_id = (SELECT s2 FROM t)), 1, 'one package');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_package_items i JOIN booking_client_packages p ON p.id = i.client_package_id WHERE p.subscription_id = (SELECT s2 FROM t)), 2, 'with its two services');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscriptions_to_settle(50) WHERE id = (SELECT s2 FROM t)), 0, 'an active contract in its paid period is not swept');
-- an unpaid pending one is voided by the sweep (no actor): "Pix não pago no prazo"; a paid one cannot be voided
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_true((SELECT NOT booking_subscription_void_pending((SELECT acc_a FROM t), (SELECT s2 FROM t))), 'an active contract is not voided');
SELECT pg_temp.ok(format($q$SELECT booking_subscription_create_pix(pg_temp.pix_row(%L, %L, %L, 9000, 'sub_4', 'pay_f4', now() + interval '30 minutes'), 0)$q$, (SELECT s3 FROM t), (SELECT c1 FROM t), (SELECT pl_page FROM t)), 'client 1 opens a Pix');
SELECT pg_temp.assert_true((SELECT booking_subscription_void_pending((SELECT acc_a FROM t), (SELECT s3 FROM t))), 'the sweep voids the unpaid one');
SELECT pg_temp.assert_true((SELECT NOT booking_subscription_void_pending((SELECT acc_a FROM t), (SELECT s3 FROM t))), 'only once');
SELECT pg_temp.assert_true((SELECT j->>'outcome' = 'ignored' FROM (SELECT booking_subscription_record_payment((SELECT acc_a FROM t), (SELECT s3 FROM t), 'pay_f4', 9000) AS j) x), 'a payment that lands after the cancel only gets recorded, no sessions');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT status = 'cancelled' AND cancel_reason = 'Pix não pago no prazo' FROM booking_subscriptions WHERE id = (SELECT s3 FROM t)), 'cancelled with the sweep reason');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages WHERE subscription_id = (SELECT s3 FROM t)), 0, 'no package for the ignored payment');
SELECT pg_temp.assert_eq((SELECT count(*) FROM audit_log WHERE entity_id = (SELECT s3::text FROM t) AND action = 'booking.subscription_payment_after_cancel'), 1, 'and it is audited so the money can go back');
SELECT pg_temp.assert_eq((SELECT (j->>'subscriptions_pix_count')::int FROM (SELECT booking_cash_summary((SELECT acc_a FROM t), pg_temp.actor('a2'), (now() AT TIME ZONE booking_account_tz((SELECT acc_a FROM t)))::date) AS j) x), 3, 'cash: the ignored payment is not a sale (s1 month 2, s1 late, s2 first)');

-- ================= cancel keeps the paid month =================
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_subscription_cancel(%L, %L, pg_temp.actor('a3'), NULL, 'x')$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t)), '42501', 'an agent cannot cancel for the company');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_cancel(%L, %L, pg_temp.actor('a2'), NULL, '  ')$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t)), 'AG015', 'the admin must give a reason');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_cancel(%L, %L, pg_temp.actor('a2'), %L, 'x')$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t), (SELECT c1 FROM t)), 'AG015', 'staff and client at once is refused');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_cancel(%L, %L, NULL, %L, NULL)$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t), (SELECT c2 FROM t)), 'AG021', 'a client cannot cancel another client''s subscription');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_cancel(%L, %L, pg_temp.actor('b1'), NULL, 'x')$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t)), '42501', 'B''s owner cannot cancel in A');
SELECT pg_temp.ok(format($q$SELECT booking_subscription_cancel(%L, %L, pg_temp.actor('a2'), NULL, 'Mudou de cidade')$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t)), 'the admin cancels s1');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_cancel(%L, %L, pg_temp.actor('a2'), NULL, 'again')$q$, (SELECT acc_a FROM t), (SELECT s1 FROM t)), 'AG023', 'cancelling twice is refused');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT status = 'cancel_pending' AND cancel_reason = 'Mudou de cidade' AND cancelled_by = pg_temp.actor('a2') AND cancel_attempts = 0 FROM booking_subscriptions WHERE id = (SELECT s1 FROM t)), 'cancel_pending with who and why');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_client_packages WHERE subscription_id = (SELECT s1 FROM t) AND status = 'active'), 3, 'the paid months are untouched by the cancel');
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_eq((SELECT sum(remaining) FROM booking_contact_package_items((SELECT acc_a FROM t), (SELECT c1 FROM t), (SELECT svc1 FROM t))), 4, 'and the month already paid still has its sessions');
RESET ROLE;
-- the sweep retries the Asaas cancel (not before a minute) up to 24 attempts
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscriptions_to_settle(50) WHERE id = (SELECT s1 FROM t)), 0, 'a fresh cancel waits a minute before the retry');
UPDATE booking_subscriptions SET updated_at = now() - interval '2 minutes' WHERE id = (SELECT s1 FROM t);
SELECT pg_temp.assert_true((SELECT reason = 'cancel_retry' FROM booking_subscriptions_to_settle(50) WHERE id = (SELECT s1 FROM t)), 'then it is listed for retry');
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_eq((SELECT booking_subscription_cancel_failed((SELECT acc_a FROM t), (SELECT s1 FROM t))), 1, 'a failed attempt is counted');
RESET ROLE;
UPDATE booking_subscriptions SET cancel_attempts = 24, updated_at = now() - interval '2 minutes' WHERE id = (SELECT s1 FROM t);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscriptions_to_settle(50) WHERE id = (SELECT s1 FROM t)), 0, 'after 24 attempts the sweep stops (the log warns)');
SET LOCAL ROLE service_role;
SELECT pg_temp.assert_true((SELECT booking_subscription_mark_cancelled((SELECT acc_a FROM t), (SELECT s1 FROM t))), 'the Asaas confirms: cancelled');
SELECT pg_temp.assert_true((SELECT NOT booking_subscription_mark_cancelled((SELECT acc_a FROM t), (SELECT s1 FROM t))), 'only once');
SELECT pg_temp.assert_true((SELECT j->>'outcome' = 'ignored' FROM (SELECT booking_subscription_record_payment((SELECT acc_a FROM t), (SELECT s1 FROM t), 'pay_after', 12000) AS j) x), 'a charge paid after the cancel gets no sessions');
-- the client cancels his own (s2)
SELECT pg_temp.ok(format($q$SELECT booking_subscription_cancel(%L, %L, NULL, %L, NULL)$q$, (SELECT acc_a FROM t), (SELECT s2 FROM t), (SELECT c2 FROM t)), 'the client cancels his own subscription');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT status = 'cancel_pending' AND cancelled_by IS NULL AND cancel_reason = 'Cancelada pelo cliente' FROM booking_subscriptions WHERE id = (SELECT s2 FROM t)), 'client cancel: no staff actor, fixed reason');
SELECT pg_temp.assert_eq((SELECT count(*) FROM audit_log WHERE entity_id = (SELECT s2::text FROM t) AND action = 'booking.subscription_cancelled' AND actor_name = 'Cliente'), 1, 'and it is audited as the client');

-- ================= reconcile list: active, period over, no newer package =================
UPDATE booking_subscriptions SET status = 'active', cancelled_at = NULL, cancel_reason = NULL, cancelled_by = NULL, current_period_end = now() - interval '2 days' WHERE id = (SELECT s2 FROM t);
SELECT pg_temp.assert_true((SELECT reason = 'reconcile' FROM booking_subscriptions_to_settle(50) WHERE id = (SELECT s2 FROM t)), 'an active contract whose paid month is over is reconciled with Asaas');
UPDATE booking_subscriptions SET last_checked_at = now() WHERE id = (SELECT s2 FROM t);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscriptions_to_settle(50) WHERE id = (SELECT s2 FROM t)), 0, 'at most once an hour');
UPDATE booking_subscriptions SET last_checked_at = NULL, current_period_end = now() - interval '61 days' WHERE id = (SELECT s2 FROM t);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_subscriptions_to_settle(50) WHERE id = (SELECT s2 FROM t)), 0, 'an abandoned contract (60+ days) is no longer asked about');

-- ================= commission: the session value, closing and reopening =================
-- A fresh subscription for client 2 sold at the counter, then one cut closed using its session.
UPDATE t SET s3 = gen_random_uuid();
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('a2'), pg_temp.row_for(%L, %L, %L, 'sub_5'), '[{"method":"pix","cents":12000}]', 0)$q$, (SELECT acc_a FROM t), (SELECT s3 FROM t), (SELECT c1 FROM t), (SELECT pl1 FROM t)), 'client 1 signs again (the old contract is cancelled)');
RESET ROLE;
CREATE TEMP TABLE ev AS
SELECT (agenda_book_appointment(t.acc_a, t.svc1, t.res1, t.c1, '2030-02-04 12:00+00'::timestamptz)).id AS id FROM t;
GRANT SELECT ON ev TO service_role;
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_close_appointment(%L, (SELECT id FROM ev), pg_temp.actor('a3'), '[{"label":"Corte (assinatura)","cents":0,"package":true}]', 0, '[]',
  ARRAY[(SELECT i.id FROM booking_client_package_items i JOIN booking_client_packages p ON p.id = i.client_package_id WHERE p.subscription_id = %L)]::uuid[])$q$, (SELECT acc_a FROM t), (SELECT s3 FROM t)), 'an agent closes a cut with a session of the subscription');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT total_cents = 0 AND package_cents = 3000 AND commission_cents = 300 FROM booking_closings WHERE event_id = (SELECT id FROM ev)), 'the commission is 10% of the frozen session value (3000), same split as a package');
SELECT pg_temp.assert_eq((SELECT used FROM booking_client_package_items i JOIN booking_client_packages p ON p.id = i.client_package_id WHERE p.subscription_id = (SELECT s3 FROM t)), 1, 'one session used');
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_reopen_closing(%L, (SELECT id FROM ev), pg_temp.actor('a2'))$q$, (SELECT acc_a FROM t)), 'an admin reopens it');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT used FROM booking_client_package_items i JOIN booking_client_packages p ON p.id = i.client_package_id WHERE p.subscription_id = (SELECT s3 FROM t)), 0, 'the session came back');

-- ================= AG019: a checked cash day blocks the counter sale =================
UPDATE t SET s2 = gen_random_uuid();
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_cash_close_day(%L, pg_temp.actor('a2'), (now() AT TIME ZONE booking_account_tz(%L))::date, 0, 10000, NULL)$q$, (SELECT acc_a FROM t), (SELECT acc_a FROM t)), 'the admin checks the drawer (cash: 5000 + 12000... of the cash sales)');
SELECT pg_temp.fails(format($q$SELECT booking_subscription_sell_counter(%L, pg_temp.actor('a3'), pg_temp.row_for(%L, %L, %L, 'sub_6'), '[{"method":"cash","cents":9000}]', 0)$q$, (SELECT acc_a FROM t), (SELECT s2 FROM t), (SELECT c2 FROM t), (SELECT pl_page FROM t)), 'AG019', 'a checked day takes no new sale');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT cash_cents FROM booking_cash_days WHERE account_id = (SELECT acc_a FROM t) AND reopened_at IS NULL), 5000, 'the drawer counted the cash of the first month sold at the counter (the cancelled contract s1 included)');

ROLLBACK;
\echo 'booking_subscriptions.sql: all assertions passed'
