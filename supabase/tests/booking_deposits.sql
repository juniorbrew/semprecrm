-- ============================================================
-- Migration 117 (sinal por Pix + fechamento da conta): grants, CHECKs, the closing
-- functions (permission and sums) and the sweep list. Nothing is committed (ends in
-- ROLLBACK). Needs 117 applied (it has its own BEGIN/COMMIT, so apply it first):
--   docker exec -i supabase_db_semprecrm psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/migrations/117_booking_deposits.sql
--   docker exec -i supabase_db_semprecrm psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/booking_deposits.sql
-- Round trip: apply, test, supabase/rollback/117_rollback.sql, apply, test again.
-- Never `supabase db reset`.
-- ============================================================
\set ON_ERROR_STOP on
BEGIN;
CREATE FUNCTION pg_temp.assert_true(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %', label; END IF; END $$;
CREATE FUNCTION pg_temp.assert_eq(actual numeric, expected numeric, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF actual IS DISTINCT FROM expected THEN RAISE EXCEPTION 'FAIL: % (got %, want %)', label, actual, expected; END IF; END $$;
-- The statement must fail with exactly this SQLSTATE.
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
 ('11700000-0000-4000-8000-0000000000a1', 'owner-a@dep.test', '{"full_name":"Owner A"}'),
 ('11700000-0000-4000-8000-0000000000a2', 'admin-a@dep.test', '{"full_name":"Admin A"}'),
 ('11700000-0000-4000-8000-0000000000a3', 'agent-a@dep.test', '{"full_name":"Agent A"}'),
 ('11700000-0000-4000-8000-0000000000a4', 'viewer-a@dep.test', '{"full_name":"Viewer A"}'),
 ('11700000-0000-4000-8000-0000000000b1', 'owner-b@dep.test', '{"full_name":"Owner B"}');
CREATE TEMP TABLE t AS
SELECT (SELECT account_id FROM profiles WHERE user_id = '11700000-0000-4000-8000-0000000000a1') AS acc_a,
       (SELECT account_id FROM profiles WHERE user_id = '11700000-0000-4000-8000-0000000000b1') AS acc_b,
       NULL::uuid AS contact_a, NULL::uuid AS contact_b, NULL::uuid AS svc_a, NULL::uuid AS res_a, NULL::uuid AS svc_b, NULL::uuid AS res_b;
GRANT SELECT ON t TO anon, authenticated, service_role;
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'admin'  WHERE user_id = '11700000-0000-4000-8000-0000000000a2';
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'agent'  WHERE user_id = '11700000-0000-4000-8000-0000000000a3';
UPDATE profiles SET account_id = (SELECT acc_a FROM t), account_role = 'viewer' WHERE user_id = '11700000-0000-4000-8000-0000000000a4';

DO $$
DECLARE r record; v_contact uuid; v_svc uuid; v_res uuid;
BEGIN
  FOR r IN SELECT 'a' AS l, '11700000-0000-4000-8000-0000000000a1'::uuid AS uid, acc_a AS acc FROM t
           UNION ALL SELECT 'b', '11700000-0000-4000-8000-0000000000b1'::uuid, acc_b FROM t LOOP
    INSERT INTO contacts(user_id, account_id, phone, name) VALUES (r.uid, r.acc, '+5511977' || (CASE WHEN r.l = 'a' THEN '710001' ELSE '720002' END), 'Cliente ' || r.l) RETURNING id INTO v_contact;
    INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) VALUES (r.acc, 'Corte ' || r.l, 60, 5000) RETURNING id INTO v_svc;
    INSERT INTO agenda_resources(account_id, name, user_id) VALUES (r.acc, 'Prof ' || r.l, r.uid) RETURNING id INTO v_res;
    INSERT INTO agenda_resource_services(resource_id, service_id, account_id) VALUES (v_res, v_svc, r.acc);
    IF r.l = 'a' THEN UPDATE t SET contact_a = v_contact, svc_a = v_svc, res_a = v_res;
    ELSE UPDATE t SET contact_b = v_contact, svc_b = v_svc, res_b = v_res; END IF;
  END LOOP;
END $$;

-- Appointments of A (through the booking RPC; 2030-01-07 is a Monday) and one of B.
CREATE TEMP TABLE ev AS
SELECT l.label, (agenda_book_appointment(t.acc_a, t.svc_a, t.res_a, t.contact_a, l.ts::timestamptz)).id AS id
  FROM t, (VALUES ('close',   '2030-01-07 12:00+00'), ('pending', '2030-01-07 14:00+00'), ('paid', '2030-01-07 16:00+00'),
                  ('refund',  '2030-01-07 18:00+00'), ('keep',    '2030-01-07 20:00+00'), ('expired', '2030-01-08 12:00+00'),
                  ('orphan',  '2030-01-08 14:00+00'), ('refcheck','2030-01-08 16:00+00'), ('full',    '2030-01-08 18:00+00'),
                  ('late',    '2030-01-09 12:00+00'), ('cap',     '2030-01-09 14:00+00'), ('cap2',    '2030-01-09 16:00+00'),
                  ('nodep',   '2030-01-10 12:00+00'), ('rf',      '2030-01-10 14:00+00'), ('dk',      '2030-01-10 16:00+00')) AS l(label, ts)
UNION ALL
SELECT 'b', (agenda_book_appointment(t.acc_b, t.svc_b, t.res_b, t.contact_b, '2030-01-07 12:00+00')).id FROM t;
GRANT SELECT ON ev TO anon, authenticated, service_role;
CREATE FUNCTION pg_temp.ev(l text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ev WHERE label = l $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;

-- ================= booking_payment_settings: CHECKs =================
SELECT pg_temp.ok(format($q$INSERT INTO booking_payment_settings(account_id) VALUES (%L)$q$, (SELECT acc_a FROM t)), 'defaults: no deposit, 30 min hold');
SELECT pg_temp.assert_true((SELECT deposit_mode = 'none' AND hold_minutes = 30 AND asaas_key_enc IS NULL FROM booking_payment_settings WHERE account_id = (SELECT acc_a FROM t)), 'default row');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET deposit_mode = 'fixed' WHERE account_id = %L$q$, (SELECT acc_a FROM t)), '23514', 'fixed needs a value (and a key)');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET asaas_key_enc = 'x' WHERE account_id = %L$q$, (SELECT acc_a FROM t)), '23514', 'key without env and token');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET hold_minutes = 9 WHERE account_id = %L$q$, (SELECT acc_a FROM t)), '23514', 'hold under 10');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET hold_minutes = 121 WHERE account_id = %L$q$, (SELECT acc_a FROM t)), '23514', 'hold over 120');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET deposit_percent = 0 WHERE account_id = %L$q$, (SELECT acc_a FROM t)), '23514', 'percent 0');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET deposit_percent = 101 WHERE account_id = %L$q$, (SELECT acc_a FROM t)), '23514', 'percent over 100');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET deposit_fixed_cents = 99 WHERE account_id = %L$q$, (SELECT acc_a FROM t)), '23514', 'fixed under R$ 1');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET asaas_env = 'prod', asaas_key_enc = 'x', webhook_token_hash = repeat('a', 64) WHERE account_id = %L$q$, (SELECT acc_a FROM t)), '23514', 'unknown environment');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET asaas_env = 'sandbox', asaas_key_enc = 'x', webhook_token_hash = 'not-a-hash' WHERE account_id = %L$q$, (SELECT acc_a FROM t)), '23514', 'token hash must be sha-256 hex');
SELECT pg_temp.ok(format($q$UPDATE booking_payment_settings SET asaas_env = 'sandbox', asaas_key_enc = 'enc-a', webhook_token_hash = repeat('a', 64), webhook_path_id = repeat('a', 32), asaas_webhook_id = 'wh_a',
  deposit_mode = 'percent', deposit_percent = 30, hold_minutes = 45 WHERE account_id = %L$q$, (SELECT acc_a FROM t)), 'a connected account with a percent deposit');
SELECT pg_temp.ok(format($q$INSERT INTO booking_payment_settings(account_id, asaas_env, asaas_key_enc, webhook_token_hash, webhook_path_id) VALUES (%L, 'production', 'enc-b', repeat('b', 64), repeat('b', 32))$q$, (SELECT acc_b FROM t)), 'B connected');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET webhook_token_hash = repeat('a', 64) WHERE account_id = %L$q$, (SELECT acc_b FROM t)), '23505', 'one token belongs to one account');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET webhook_path_id = repeat('a', 32) WHERE account_id = %L$q$, (SELECT acc_b FROM t)), '23505', 'one path id belongs to one account');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET webhook_path_id = 'short' WHERE account_id = %L$q$, (SELECT acc_b FROM t)), '23514', 'path id is 32 hex chars');
SELECT pg_temp.fails(format($q$UPDATE booking_payment_settings SET webhook_path_id = NULL WHERE account_id = %L$q$, (SELECT acc_b FROM t)), '23514', 'key, token and path id come together');
SELECT pg_temp.assert_true((SELECT deposit_on_since IS NOT NULL FROM booking_payment_settings WHERE account_id = (SELECT acc_a FROM t)), 'turning the deposit on records since when');

-- ================= booking_payment_settings: who reads what =================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11700000-0000-4000-8000-0000000000a3', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_payment_settings), 1, 'an agent of A sees only A''s row (columns without secrets)');
SELECT pg_temp.assert_true((SELECT deposit_mode = 'percent' AND deposit_percent = 30 AND asaas_env = 'sandbox' FROM booking_payment_settings), 'the public columns are readable');
SELECT pg_temp.fails($q$SELECT asaas_key_enc FROM booking_payment_settings$q$, '42501', 'the encrypted key is not readable by a user');
SELECT pg_temp.fails($q$SELECT webhook_token_hash FROM booking_payment_settings$q$, '42501', 'the token hash is not readable by a user');
SELECT pg_temp.fails($q$SELECT webhook_path_id FROM booking_payment_settings$q$, '42501', 'the path id is not readable by a user');
SELECT pg_temp.fails($q$SELECT asaas_webhook_id FROM booking_payment_settings$q$, '42501', 'the webhook id is not readable by a user');
SELECT pg_temp.fails($q$SELECT * FROM booking_payment_settings$q$, '42501', 'select * is refused (it would include the key)');
SELECT pg_temp.fails($q$UPDATE booking_payment_settings SET deposit_mode = 'none'$q$, '42501', 'no user write (settings go through the server)');
SELECT pg_temp.fails(format($q$INSERT INTO booking_payment_settings(account_id) VALUES (%L)$q$, (SELECT acc_b FROM t)), '42501', 'no user insert');
SELECT set_config('request.jwt.claim.sub', '11700000-0000-4000-8000-0000000000b1', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_payment_settings WHERE account_id = (SELECT acc_a FROM t)), 0, 'B cannot see A''s settings');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT pg_temp.fails($q$SELECT account_id FROM booking_payment_settings$q$, '42501', 'anon reads nothing');
RESET ROLE;

-- ================= booking_deposits =================
INSERT INTO booking_deposits(account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, pix_payload, pix_qr, expires_at)
  SELECT acc_a, pg_temp.ev('pending'), contact_a, 'pay_pending', 'cus_a', 1500, 'pending', '000201...', 'QUJD', now() + interval '30 minutes' FROM t;
SELECT pg_temp.fails(format($q$INSERT INTO booking_deposits(account_id, event_id, asaas_payment_id, asaas_customer_id, cents, expires_at) VALUES (%L, %L, 'pay_dup_event', 'cus_a', 100, now())$q$,
  (SELECT acc_a FROM t), pg_temp.ev('pending')), '23505', 'one deposit per appointment');
SELECT pg_temp.fails(format($q$INSERT INTO booking_deposits(account_id, event_id, asaas_payment_id, asaas_customer_id, cents, expires_at) VALUES (%L, %L, 'pay_pending', 'cus_a', 100, now())$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), '23505', 'one Asaas charge belongs to one deposit');
SELECT pg_temp.fails(format($q$INSERT INTO booking_deposits(account_id, event_id, asaas_payment_id, asaas_customer_id, cents, expires_at) VALUES (%L, %L, 'pay_cross', 'cus_a', 100, now())$q$,
  (SELECT acc_b FROM t), pg_temp.ev('close')), '23514', 'the appointment must belong to the same account');
SELECT pg_temp.fails(format($q$INSERT INTO booking_deposits(account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, expires_at) VALUES (%L, %L, %L, 'pay_cross2', 'cus_a', 100, now())$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close'), (SELECT contact_b FROM t)), '23514', 'the contact must belong to the same account');
SELECT pg_temp.fails(format($q$INSERT INTO booking_deposits(account_id, event_id, asaas_payment_id, asaas_customer_id, cents, expires_at) VALUES (%L, %L, 'pay_zero', 'cus_a', 0, now())$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), '23514', 'a deposit has at least 1 cent');
SELECT pg_temp.fails(format($q$INSERT INTO booking_deposits(account_id, event_id, asaas_payment_id, asaas_customer_id, cents, status, expires_at) VALUES (%L, %L, 'pay_nopaid', 'cus_a', 100, 'paid', now())$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), '23514', 'paid needs paid_at');
SELECT pg_temp.fails(format($q$UPDATE booking_deposits SET status = 'refunded' WHERE event_id = %L$q$, pg_temp.ev('pending')), '23514', 'refunded needs refunded_at (and paid_at)');
SELECT pg_temp.fails(format($q$UPDATE booking_deposits SET status = 'weird' WHERE event_id = %L$q$, pg_temp.ev('pending')), '23514', 'unknown status');
SELECT pg_temp.fails(format($q$UPDATE booking_deposits SET cancel_decision = 'maybe' WHERE event_id = %L$q$, pg_temp.ev('pending')), '23514', 'cancel_decision is refund or keep');
SELECT pg_temp.fails(format($q$UPDATE booking_deposits SET status = 'refund_failed' WHERE event_id = %L$q$, pg_temp.ev('pending')), '23514', 'refund_failed needs paid_at');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11700000-0000-4000-8000-0000000000a4', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_deposits), 1, 'a member of A reads A''s deposit');
SELECT pg_temp.assert_eq((SELECT cents FROM booking_deposits), 1500, 'with its value');
SELECT pg_temp.fails($q$SELECT pix_payload FROM booking_deposits$q$, '42501', 'the Pix copy-and-paste is not readable by staff users');
SELECT pg_temp.fails($q$SELECT pix_qr FROM booking_deposits$q$, '42501', 'the QR is not readable');
SELECT pg_temp.fails($q$SELECT asaas_payment_id FROM booking_deposits$q$, '42501', 'the Asaas ids are not readable');
SELECT pg_temp.fails($q$UPDATE booking_deposits SET status = 'paid'$q$, '42501', 'no user write to deposits');
SELECT pg_temp.fails($q$DELETE FROM booking_deposits$q$, '42501', 'no user delete');
SELECT set_config('request.jwt.claim.sub', '11700000-0000-4000-8000-0000000000b1', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_deposits), 0, 'B sees none of A''s deposits');
RESET ROLE;

SET LOCAL ROLE service_role;
INSERT INTO booking_asaas_customers(account_id, contact_id, asaas_customer_id) SELECT acc_a, contact_a, 'cus_a' FROM t;
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_asaas_customers), 1, 'service role writes and reads the customer map');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11700000-0000-4000-8000-0000000000a1', true);
SELECT pg_temp.fails($q$SELECT * FROM booking_asaas_customers$q$, '42501', 'users never read the customer map');
RESET ROLE;

-- ================= booking_closings: CHECKs =================
SELECT pg_temp.ok(format($q$INSERT INTO booking_closings(account_id, event_id, items, discount_cents, deposit_cents, total_cents, payments)
  VALUES (%L, %L, '[{"label":"Corte","cents":5000},{"label":"Gel","cents":1500}]', 500, 1000, 5000, '[{"method":"cash","cents":2000},{"method":"pix","cents":3000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), 'a closing whose sums add up');
DELETE FROM booking_closings;
SELECT pg_temp.fails(format($q$INSERT INTO booking_closings(account_id, event_id, items, discount_cents, deposit_cents, total_cents, payments)
  VALUES (%L, %L, '[{"label":"Corte","cents":5000}]', 0, 0, 4999, '[{"method":"cash","cents":4999}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), '23514', 'total must be items - discount - deposit');
SELECT pg_temp.fails(format($q$INSERT INTO booking_closings(account_id, event_id, items, discount_cents, deposit_cents, total_cents, payments)
  VALUES (%L, %L, '[{"label":"Corte","cents":5000}]', 0, 0, 5000, '[{"method":"cash","cents":4000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), '23514', 'payments must add up to the total');
SELECT pg_temp.fails(format($q$INSERT INTO booking_closings(account_id, event_id, items, discount_cents, deposit_cents, total_cents, payments)
  VALUES (%L, %L, '[]', 0, 0, 0, '[]')$q$, (SELECT acc_a FROM t), pg_temp.ev('close')), '23514', 'at least one item');
SELECT pg_temp.fails(format($q$INSERT INTO booking_closings(account_id, event_id, items, discount_cents, deposit_cents, total_cents, payments)
  VALUES (%L, %L, '[{"label":"Corte","cents":5000}]', 6000, 0, -1000, '[]')$q$, (SELECT acc_a FROM t), pg_temp.ev('close')), '23514', 'a negative total');
SELECT pg_temp.fails(format($q$INSERT INTO booking_closings(account_id, event_id, items, discount_cents, deposit_cents, total_cents, payments)
  VALUES (%L, %L, '{"label":"Corte"}', 0, 0, 0, '[]')$q$, (SELECT acc_a FROM t), pg_temp.ev('close')), '23514', 'items must be a list');

-- ================= booking_close_appointment: who may close =================
SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a4', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), '42501', 'a viewer cannot close');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000b1', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), '42501', 'a member of another account cannot close here');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('b')), 'AG009', 'an appointment of another account is not found');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000b1', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_b FROM t), pg_temp.ev('close')), 'AG009', 'B''s owner cannot reach A''s appointment even naming B''s account');
-- sums and shapes
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":4000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), 'AG015', 'payments that do not add up to the total');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 6000, '[]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), 'AG015', 'a discount bigger than the items');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":-5}]', 0, '[]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), 'AG015', 'a negative item');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), 'AG015', 'an item without a name');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cheque","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), 'AG015', 'an unknown payment method');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":0},{"method":"pix","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), 'AG015', 'a zero payment line');
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '{"label":"Corte","cents":5000}', 0, '[]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), 'AG015', 'items that are not a list');
-- a pending deposit blocks the closing
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('pending')), 'AG014', 'a deposit still waiting blocks the closing');
RESET ROLE;

-- ================= closing with a paid deposit: it is taken off by itself =================
INSERT INTO booking_deposits(account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, expires_at, paid_at)
  SELECT acc_a, pg_temp.ev('paid'), contact_a, 'pay_paid', 'cus_a', 1500, 'paid', now(), now() FROM t;
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('paid')), 'AG015', 'paying the full price while ignoring the deposit is refused');
SELECT pg_temp.ok(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000},{"label":"Gel","cents":1000}]', 500, '[{"method":"cash","cents":1000},{"method":"card","cents":3000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('paid')), 'an agent closes: 5000 + 1000 - 500 - 1500 deposit = 4000 across two methods');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT total_cents = 4000 AND deposit_cents = 1500 AND discount_cents = 500 AND closed_by = '11700000-0000-4000-8000-0000000000a3' FROM booking_closings WHERE event_id = pg_temp.ev('paid')), 'the closing is stored with the deposit taken from the total');
SELECT pg_temp.assert_true((SELECT status = 'completed' FROM calendar_events WHERE id = pg_temp.ev('paid')), 'the appointment became completed');
SELECT pg_temp.assert_eq((SELECT count(*) FROM audit_log WHERE account_id = (SELECT acc_a FROM t) AND action = 'booking.closed' AND entity_id = pg_temp.ev('paid')::text), 1, 'closing is audited');
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('paid')), 'AG016', 'closing twice is refused');
RESET ROLE;

-- a deposit that covers the whole bill leaves no payment lines
INSERT INTO booking_deposits(account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, expires_at, paid_at)
  SELECT acc_a, pg_temp.ev('full'), contact_a, 'pay_full', 'cus_a', 5000, 'paid', now(), now() FROM t;
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a1', '[{"label":"Corte","cents":5000}]', 0, '[]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('full')), 'the deposit covers everything: total 0, no payment lines');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT total_cents = 0 AND deposit_cents = 5000 AND payments = '[]'::jsonb FROM booking_closings WHERE event_id = pg_temp.ev('full')), 'total 0 stored');

-- ================= discount cap: an agent gives at most 20% of the items =================
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 1001, '[{"method":"cash","cents":3999}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('cap2')), 'AG018', 'an agent cannot discount more than 20%');
SELECT pg_temp.ok(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 1000, '[{"method":"cash","cents":4000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('cap2')), 'an agent can discount exactly 20%');
SELECT pg_temp.ok(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a2', '[{"label":"Corte","cents":5000}]', 4000, '[{"method":"cash","cents":1000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('cap')), 'an admin has no cap');
RESET ROLE;

-- ================= a closed appointment cannot be cancelled until the bill is reopened =================
SELECT pg_temp.fails(format($q$SELECT agenda_set_appointment_status(%L, %L, 'cancelled')$q$, (SELECT acc_a FROM t), pg_temp.ev('cap')), 'AG016', 'completed -> cancelled is blocked while the closing is open');
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_reopen_closing(%L, %L, '11700000-0000-4000-8000-0000000000a2')$q$, (SELECT acc_a FROM t), pg_temp.ev('cap')), 'reopen');
RESET ROLE;
SELECT pg_temp.ok(format($q$SELECT agenda_set_appointment_status(%L, %L, 'cancelled')$q$, (SELECT acc_a FROM t), pg_temp.ev('cap')), 'after reopening a cancel follows the normal rules');

-- ================= booking_payments_change / booking_deposit_insert =================
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_payments_change(%L, '{}'::jsonb, true)$q$, (SELECT acc_a FROM t)), 'AG017', 'A has a pending deposit: no change of the Asaas');
SELECT pg_temp.assert_eq((SELECT version FROM booking_payment_settings WHERE account_id = (SELECT acc_b FROM t)), 0, 'B starts at version 0');
SELECT pg_temp.ok(format($q$SELECT booking_payments_change(%L, jsonb_build_object('asaas_env','sandbox','asaas_key_enc','enc-b2','webhook_token_hash',repeat('c',64),'webhook_path_id',repeat('c',32),'asaas_webhook_id','wh_b2'), true)$q$, (SELECT acc_b FROM t)), 'B (nothing open) swaps its Asaas');
SELECT pg_temp.assert_eq((SELECT version FROM booking_payment_settings WHERE account_id = (SELECT acc_b FROM t)), 1, 'the version went up');
SELECT pg_temp.fails(format($q$SELECT booking_deposit_insert(jsonb_build_object('id',gen_random_uuid(),'account_id',%L,'event_id',%L,'contact_id',%L,'asaas_payment_id','pay_b','asaas_customer_id','cus_b','cents',500,'expires_at',now()+interval '30 minutes'), 0)$q$,
  (SELECT acc_b FROM t), pg_temp.ev('b'), (SELECT contact_b FROM t)), 'AG017', 'a deposit charged on the old connection is refused');
SELECT pg_temp.ok(format($q$SELECT booking_deposit_insert(jsonb_build_object('id',gen_random_uuid(),'account_id',%L,'event_id',%L,'contact_id',%L,'asaas_payment_id','pay_b','asaas_customer_id','cus_b','cents',500,'expires_at',now()+interval '30 minutes'), 1)$q$,
  (SELECT acc_b FROM t), pg_temp.ev('b'), (SELECT contact_b FROM t)), 'the same version is accepted');
SELECT pg_temp.fails(format($q$SELECT booking_deposit_insert(jsonb_build_object('id',gen_random_uuid(),'account_id',%L,'event_id',%L,'contact_id',%L,'asaas_payment_id','pay_b2','asaas_customer_id','cus_b','cents',500,'expires_at',now()+interval '30 minutes'), 1)$q$,
  (SELECT acc_b FROM t), pg_temp.ev('b'), (SELECT contact_b FROM t)), '23505', 'a second deposit for the same appointment is a unique violation');
SELECT pg_temp.fails(format($q$SELECT booking_payments_change(%L, jsonb_build_object('asaas_env',NULL,'deposit_mode','none'), true)$q$, (SELECT acc_b FROM t)), 'AG017', 'B now has a pending deposit: it cannot disconnect');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11700000-0000-4000-8000-0000000000a1', true);
SELECT pg_temp.fails(format($q$SELECT booking_payments_change(%L, '{}'::jsonb, false)$q$, (SELECT acc_a FROM t)), '42501', 'users cannot call booking_payments_change');
SELECT pg_temp.fails($q$SELECT booking_deposit_insert('{}'::jsonb, 0)$q$, '42501', 'users cannot call booking_deposit_insert');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);

-- ================= reopening: admin+ only, recorded, closing kept in the history =================
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 500, '[{"method":"pix","cents":4500}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), 'close an appointment without any deposit');
SELECT pg_temp.fails(format($q$SELECT booking_reopen_closing(%L, %L, '11700000-0000-4000-8000-0000000000a3')$q$, (SELECT acc_a FROM t), pg_temp.ev('close')), '42501', 'an agent cannot reopen');
SELECT pg_temp.fails(format($q$SELECT booking_reopen_closing(%L, %L, '11700000-0000-4000-8000-0000000000a4')$q$, (SELECT acc_a FROM t), pg_temp.ev('close')), '42501', 'a viewer cannot reopen');
SELECT pg_temp.fails(format($q$SELECT booking_reopen_closing(%L, %L, '11700000-0000-4000-8000-0000000000b1')$q$, (SELECT acc_a FROM t), pg_temp.ev('close')), '42501', 'another account''s owner cannot reopen');
SELECT pg_temp.fails(format($q$SELECT booking_reopen_closing(%L, %L, '11700000-0000-4000-8000-0000000000a2')$q$, (SELECT acc_a FROM t), pg_temp.ev('pending')), 'AG016', 'nothing to reopen on an appointment that was never closed');
SELECT pg_temp.ok(format($q$SELECT booking_reopen_closing(%L, %L, '11700000-0000-4000-8000-0000000000a2')$q$, (SELECT acc_a FROM t), pg_temp.ev('close')), 'an admin reopens');
RESET ROLE;
SELECT pg_temp.assert_true((SELECT reopened_at IS NOT NULL AND reopened_by = '11700000-0000-4000-8000-0000000000a2' FROM booking_closings WHERE event_id = pg_temp.ev('close')), 'reopened_at / reopened_by are recorded');
SELECT pg_temp.assert_true((SELECT status = 'confirmed' FROM calendar_events WHERE id = pg_temp.ev('close')), 'the appointment is open again');
SELECT pg_temp.assert_eq((SELECT count(*) FROM audit_log WHERE account_id = (SELECT acc_a FROM t) AND action = 'booking.reopened' AND entity_id = pg_temp.ev('close')::text), 1, 'reopening is audited');
SET LOCAL ROLE service_role;
SELECT pg_temp.ok(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('close')), 'it can be closed again');
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_closings WHERE event_id = pg_temp.ev('close')), 2, 'both closings stay on record');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_closings WHERE event_id = pg_temp.ev('close') AND reopened_at IS NULL), 1, 'only one is open');

-- a cancelled appointment cannot be closed
SELECT agenda_set_appointment_status((SELECT acc_a FROM t), pg_temp.ev('orphan'), 'cancelled');
SET LOCAL ROLE service_role;
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a3', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('orphan')), 'AG013', 'a cancelled appointment cannot be closed');
RESET ROLE;

-- ================= the functions are not callable by users =================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11700000-0000-4000-8000-0000000000a1', true);
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a1', '[{"label":"Corte","cents":5000}]', 0, '[{"method":"cash","cents":5000}]')$q$,
  (SELECT acc_a FROM t), pg_temp.ev('refund')), '42501', 'authenticated cannot call booking_close_appointment');
SELECT pg_temp.fails(format($q$SELECT booking_reopen_closing(%L, %L, '11700000-0000-4000-8000-0000000000a1')$q$, (SELECT acc_a FROM t), pg_temp.ev('close')), '42501', 'authenticated cannot call booking_reopen_closing');
SELECT pg_temp.fails($q$SELECT * FROM booking_deposits_to_settle(10)$q$, '42501', 'authenticated cannot call booking_deposits_to_settle');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT pg_temp.fails(format($q$SELECT booking_close_appointment(%L, %L, '11700000-0000-4000-8000-0000000000a1', '[]', 0, '[]')$q$, (SELECT acc_a FROM t), pg_temp.ev('refund')), '42501', 'anon cannot call booking_close_appointment');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11700000-0000-4000-8000-0000000000a3', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_closings), 6, 'an agent of A reads the closings of A');
SELECT set_config('request.jwt.claim.sub', '11700000-0000-4000-8000-0000000000a4', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_closings), 0, 'a viewer reads no closings');
SELECT set_config('request.jwt.claim.sub', '11700000-0000-4000-8000-0000000000b1', true);
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_closings), 0, 'B reads none of A''s closings');
SELECT pg_temp.fails($q$DELETE FROM booking_closings$q$, '42501', 'no user delete of closings');
RESET ROLE;

-- ================= the sweep list =================
SELECT set_config('request.jwt.claim.sub', '', true);
INSERT INTO booking_deposits(account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, expires_at, paid_at, refund_requested_at)
  SELECT acc_a, pg_temp.ev('expired'), contact_a, 'pay_expired', 'cus_a', 100, 'pending', now() - interval '1 minute', NULL::timestamptz, NULL::timestamptz FROM t
  UNION ALL SELECT acc_a, pg_temp.ev('orphan'),  contact_a, 'pay_orphan',  'cus_a', 100, 'pending', now() + interval '20 minutes', NULL, NULL FROM t
  UNION ALL SELECT acc_a, pg_temp.ev('refund'),  contact_a, 'pay_refund',  'cus_a', 100, 'paid', now(), now(), NULL FROM t
  UNION ALL SELECT acc_a, pg_temp.ev('keep'),    contact_a, 'pay_keep',    'cus_a', 100, 'paid', now(), now(), NULL FROM t
  UNION ALL SELECT acc_a, pg_temp.ev('refcheck'),contact_a, 'pay_refcheck','cus_a', 100, 'paid', now(), now(), now() - interval '5 minutes' FROM t
  UNION ALL SELECT acc_a, pg_temp.ev('late'),    contact_a, 'pay_late',    'cus_a', 100, 'paid', now(), now(), NULL FROM t;
INSERT INTO booking_deposits(account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, expires_at, paid_at, refund_requested_at, refund_first_requested_at)
  SELECT acc_a, pg_temp.ev('rf'), contact_a, 'pay_rf', 'cus_a', 100, 'paid', now(), now(), now() - interval '2 hours', now() - interval '25 hours' FROM t;
INSERT INTO booking_deposits(account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, expires_at, paid_at, cancel_decision)
  SELECT acc_a, pg_temp.ev('dk'), contact_a, 'pay_dk', 'cus_a', 100, 'paid', now(), now(), 'keep' FROM t;
SELECT agenda_set_appointment_status((SELECT acc_a FROM t), pg_temp.ev('dk'), 'cancelled');
-- a client booking that needed a deposit (turned on before it) and never got one
UPDATE booking_payment_settings SET deposit_on_since = now() - interval '2 hours' WHERE account_id = (SELECT acc_a FROM t);
UPDATE calendar_events SET booking_source = 'client', created_at = now() - interval '1 hour' WHERE id = pg_temp.ev('nodep');
SELECT agenda_set_appointment_status((SELECT acc_a FROM t), pg_temp.ev('refund'), 'cancelled');
SELECT agenda_set_appointment_status((SELECT acc_a FROM t), pg_temp.ev('keep'), 'no_show');
SET LOCAL ROLE service_role;
CREATE TEMP TABLE sweep AS SELECT * FROM booking_deposits_to_settle(50);
RESET ROLE;
SELECT pg_temp.assert_eq((SELECT count(*) FROM sweep), 9, 'nine rows need work (the pending one with time left, the closed and the refunded-and-done are not listed)');
SELECT pg_temp.assert_true((SELECT reason = 'expired' FROM sweep WHERE event_id = pg_temp.ev('expired')), 'time ran out');
SELECT pg_temp.assert_true((SELECT reason = 'orphan' FROM sweep WHERE event_id = pg_temp.ev('orphan')), 'pending deposit of a cancelled appointment');
SELECT pg_temp.assert_true((SELECT reason = 'refund' FROM sweep WHERE event_id = pg_temp.ev('refund')), 'paid deposit of a cancelled appointment');
SELECT pg_temp.assert_true((SELECT reason = 'keep' FROM sweep WHERE event_id = pg_temp.ev('keep')), 'paid deposit of a no-show: the company keeps it');
SELECT pg_temp.assert_true((SELECT reason = 'refund_check' FROM sweep WHERE event_id = pg_temp.ev('refcheck')), 'refund asked more than a minute ago');
SELECT pg_temp.assert_true((SELECT reason = 'confirm' FROM sweep WHERE event_id = pg_temp.ev('late')), 'paid deposit whose appointment was never confirmed');
SELECT pg_temp.assert_true((SELECT reason = 'refund_failed' FROM sweep WHERE event_id = pg_temp.ev('rf')), 'first refund attempt over 24 h ago: final state');
SELECT pg_temp.assert_true((SELECT reason = 'keep' FROM sweep WHERE event_id = pg_temp.ev('dk')), 'a client cancel outside the window (decision keep) is kept, never refunded');
SELECT pg_temp.assert_true((SELECT reason = 'no_deposit' AND id = pg_temp.ev('nodep') FROM sweep WHERE event_id = pg_temp.ev('nodep')), 'a client booking that needed a deposit and has none');
SELECT pg_temp.assert_eq((SELECT count(*) FROM sweep WHERE event_id = pg_temp.ev('cap')), 0, 'a cancelled appointment without a deposit is not listed');
SELECT pg_temp.assert_eq((SELECT count(*) FROM sweep WHERE event_id IN (pg_temp.ev('pending'), pg_temp.ev('paid'))), 0, 'a pending deposit with time left and a paid one of a closed appointment are left alone');
SELECT pg_temp.assert_eq((SELECT count(*) FROM booking_deposits_to_settle(2)), 2, 'the limit is honoured');

ROLLBACK;
