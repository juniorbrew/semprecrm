-- ============================================================
-- Migration 120: two bills closed AT THE SAME TIME for the last session of a package (a real race, two connections).
-- The first holds the row lock (it sleeps before commit), the second waits for it and then sees used = qty: exactly one
-- closing gets the session, the other is refused (AG022), the counter ends at qty and there is ONE use.
-- Unlike booking_packages.sql this COMMITS its fixtures (dblink sessions cannot see uncommitted rows) and removes them at the
-- end (also at the start, in case an earlier run died). It creates the dblink extension if it is missing and drops it again.
--   docker exec -i supabase_db_semprecrm psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 < supabase/tests/booking_packages_race.sql
-- Run as supabase_admin (dblink needs a superuser caller without a password). Local database only. Never run it against production.
-- ============================================================
\set ON_ERROR_STOP on

CREATE TEMP TABLE had_dblink AS SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'dblink') AS had;
CREATE EXTENSION IF NOT EXISTS dblink;

-- cleanup of a previous run
DO $$
DECLARE v_acc uuid;
BEGIN
  SELECT account_id INTO v_acc FROM profiles WHERE user_id = '12100000-0000-4000-8000-0000000000a1';
  IF v_acc IS NOT NULL THEN DELETE FROM accounts WHERE id = v_acc; END IF;
  DELETE FROM auth.users WHERE id = '12100000-0000-4000-8000-0000000000a1';
END $$;

INSERT INTO auth.users(id, email, raw_user_meta_data) VALUES
 ('12100000-0000-4000-8000-0000000000a1', 'owner-race@pkg.test', '{"full_name":"Owner Race"}');
CREATE TEMP TABLE r AS
SELECT (SELECT account_id FROM profiles WHERE user_id = '12100000-0000-4000-8000-0000000000a1') AS acc,
       NULL::uuid AS contact, NULL::uuid AS svc, NULL::uuid AS res, NULL::uuid AS item, NULL::uuid AS ev1, NULL::uuid AS ev2;

DO $$
DECLARE v_c uuid; v_s uuid; v_r uuid; v_p uuid; v_cp uuid; v_item uuid; v_e1 uuid; v_e2 uuid; v_acc uuid;
BEGIN
  SELECT acc INTO v_acc FROM r;
  INSERT INTO contacts(user_id, account_id, phone, name) VALUES ('12100000-0000-4000-8000-0000000000a1', v_acc, '+5511977950001', 'Cliente Race') RETURNING id INTO v_c;
  INSERT INTO agenda_services(account_id, name, duration_minutes, price_cents) VALUES (v_acc, 'Corte', 30, 4000) RETURNING id INTO v_s;
  INSERT INTO agenda_resources(account_id, name) VALUES (v_acc, 'Prof') RETURNING id INTO v_r;
  INSERT INTO agenda_resource_services(resource_id, service_id, account_id) VALUES (v_r, v_s, v_acc);
  INSERT INTO booking_packages(account_id, name, price_cents, items) VALUES (v_acc, '1 corte', 4000, jsonb_build_array(jsonb_build_object('service_id', v_s, 'qty', 1))) RETURNING id INTO v_p;
  v_cp := (public.booking_package_sell_counter(v_acc, '12100000-0000-4000-8000-0000000000a1', v_c, v_p, '[{"method":"cash","cents":4000}]')).id;
  SELECT id INTO v_item FROM booking_client_package_items WHERE client_package_id = v_cp;
  v_e1 := (agenda_book_appointment(v_acc, v_s, v_r, v_c, '2030-02-04 12:00+00'::timestamptz)).id;
  v_e2 := (agenda_book_appointment(v_acc, v_s, v_r, v_c, '2030-02-04 14:00+00'::timestamp with time zone)).id;
  UPDATE r SET contact = v_c, svc = v_s, res = v_r, item = v_item, ev1 = v_e1, ev2 = v_e2;
END $$;

DO $$
DECLARE
  v_acc uuid; v_item uuid; v_e1 uuid; v_e2 uuid;
  v_ok int := 0; v_refused int := 0; v_used int; v_uses int; v_conn text;
BEGIN
  SELECT acc, item, ev1, ev2 INTO v_acc, v_item, v_e1, v_e2 FROM r;
  PERFORM dblink_connect('c1', 'dbname=postgres user=supabase_admin');
  PERFORM dblink_connect('c2', 'dbname=postgres user=supabase_admin');
  -- c1 closes u1 and keeps its transaction (and the row lock on the item) open for 2 s; c2 tries to close the other bill meanwhile.
  PERFORM dblink_send_query('c1', format($q$DO $d$ BEGIN
      PERFORM booking_close_appointment(%L, %L, '12100000-0000-4000-8000-0000000000a1', '[{"label":"Corte (pacote)","cents":0,"package":true}]', 0, '[]', ARRAY[%L]::uuid[]);
      PERFORM pg_sleep(2);
    END $d$
    $q$, v_acc, v_e1, v_item));
  PERFORM pg_sleep(0.7);
  PERFORM dblink_send_query('c2', format($q$DO $d$ BEGIN
      PERFORM booking_close_appointment(%L, %L, '12100000-0000-4000-8000-0000000000a1', '[{"label":"Corte (pacote)","cents":0,"package":true}]', 0, '[]', ARRAY[%L]::uuid[]);
    END $d$
    $q$, v_acc, v_e2, v_item));
  FOREACH v_conn IN ARRAY ARRAY['c1', 'c2'] LOOP
    BEGIN
      PERFORM 1 FROM dblink_get_result(v_conn, true) AS t(x text);
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM LIKE '%booking_package_exhausted%' THEN v_refused := v_refused + 1;
      ELSE RAISE EXCEPTION 'FAIL: unexpected error on %: %', v_conn, SQLERRM; END IF;
    END;
  END LOOP;
  PERFORM dblink_disconnect('c1');
  PERFORM dblink_disconnect('c2');

  SELECT count(*) INTO v_ok FROM booking_closings WHERE account_id = v_acc AND reopened_at IS NULL;
  SELECT used INTO v_used FROM booking_client_package_items WHERE id = v_item;
  SELECT count(*) INTO v_uses FROM booking_package_uses WHERE item_id = v_item;
  IF v_refused <> 1 THEN RAISE EXCEPTION 'FAIL: % connections refused with AG022, want exactly 1', v_refused; END IF;
  IF v_ok <> 1 THEN RAISE EXCEPTION 'FAIL: % closings got the last session, want exactly 1', v_ok; END IF;
  IF v_used <> 1 THEN RAISE EXCEPTION 'FAIL: used = %, want 1 (never negative, never over qty)', v_used; END IF;
  IF v_uses <> 1 THEN RAISE EXCEPTION 'FAIL: % uses recorded, want 1', v_uses; END IF;
  RAISE NOTICE 'race: 1 closing won the last session, the other was refused (AG022), used = 1, uses = 1';
END $$;

-- cleanup
DO $$
DECLARE v_acc uuid;
BEGIN
  SELECT acc INTO v_acc FROM r;
  DELETE FROM accounts WHERE id = v_acc;
  DELETE FROM auth.users WHERE id = '12100000-0000-4000-8000-0000000000a1';
END $$;
DO $$
BEGIN
  IF NOT (SELECT had FROM had_dblink) THEN DROP EXTENSION dblink; END IF;
END $$;
\echo 'booking_packages_race.sql: passed'
