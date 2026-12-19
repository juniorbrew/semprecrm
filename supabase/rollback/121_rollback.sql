-- Rollback of 121_booking_subscriptions.sql. NOT a migration: run by hand (as postgres).
--
-- READ FIRST. Roll the APP back before this script. It drops, for good:
--   * the subscription plans, every subscription (counter and Pix), the record of the monthly payments received and the
--     monthly packages (source = subscription) with their sessions. Look first:
--       SELECT status, source, count(*), sum(price_cents) FROM booking_subscriptions GROUP BY 1, 2;
--       SELECT count(*) FROM booking_client_packages WHERE source = 'subscription';
--     The subscriptions stay alive in the company's Asaas and keep charging the customers: cancel them there first
--     (nothing here talks to Asaas).
--   * booking_client_packages.subscription_id / period_start.
-- It keeps everything of 117, 119 and 120: the cash register functions go back to their 120 text. Closings that used a
-- monthly session stay closed (their package_cents is frozen on the closing).
BEGIN;

-- The cash register as it was in 120 (no subscription rows).
CREATE OR REPLACE FUNCTION public.booking_cash_summary(
  p_account_id UUID,
  p_actor_id UUID,
  p_day DATE
) RETURNS JSONB
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role   public.account_role_enum;
  v_tz     TEXT;
  v_from   TIMESTAMPTZ;
  v_to     TIMESTAMPTZ;
  v_cl     RECORD;
  v_pay    JSONB;
  v_dep    RECORD;
  v_ref    RECORD;
  v_pc     RECORD;
  v_pp     RECORD;
  v_cash   JSONB;
BEGIN
  SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_day IS NULL THEN
    RAISE EXCEPTION 'booking_cash_invalid' USING ERRCODE = 'AG015';
  END IF;
  v_tz := public.booking_account_tz(p_account_id);
  v_from := p_day::timestamp AT TIME ZONE v_tz;
  v_to := (p_day + 1)::timestamp AT TIME ZONE v_tz;

  SELECT count(*) AS n, COALESCE(sum(discount_cents), 0) AS discount, COALESCE(sum(total_cents), 0) AS total
    INTO v_cl
    FROM public.booking_closings
   WHERE account_id = p_account_id AND reopened_at IS NULL AND closed_at >= v_from AND closed_at < v_to;

  SELECT COALESCE(jsonb_object_agg(m.method, m.cents), '{}'::jsonb) INTO v_pay
    FROM (SELECT x.method, sum(x.cents) AS cents
            FROM (SELECT p->>'method' AS method, (p->>'cents')::bigint AS cents
                    FROM public.booking_closings c, jsonb_array_elements(c.payments) p
                   WHERE c.account_id = p_account_id AND c.reopened_at IS NULL AND c.closed_at >= v_from AND c.closed_at < v_to
                  UNION ALL
                  SELECT p->>'method', (p->>'cents')::bigint
                    FROM public.booking_client_packages cp, jsonb_array_elements(cp.payments) p
                   WHERE cp.account_id = p_account_id AND cp.source = 'counter' AND cp.status <> 'cancelled'
                     AND cp.sold_at >= v_from AND cp.sold_at < v_to) x
           GROUP BY 1) m;

  SELECT count(*) AS n, COALESCE(sum(price_cents), 0) AS cents INTO v_pc
    FROM public.booking_client_packages
   WHERE account_id = p_account_id AND source = 'counter' AND status <> 'cancelled' AND sold_at >= v_from AND sold_at < v_to;
  SELECT count(*) AS n, COALESCE(sum(price_cents), 0) AS cents INTO v_pp
    FROM public.booking_client_packages
   WHERE account_id = p_account_id AND source = 'pix' AND status = 'active' AND paid_at >= v_from AND paid_at < v_to;

  SELECT count(*) AS n, COALESCE(sum(cents), 0) AS cents INTO v_dep
    FROM public.booking_deposits
   WHERE account_id = p_account_id AND paid_at >= v_from AND paid_at < v_to;
  SELECT count(*) AS n, COALESCE(sum(cents), 0) AS cents INTO v_ref
    FROM public.booking_deposits
   WHERE account_id = p_account_id AND refunded_at >= v_from AND refunded_at < v_to;

  SELECT to_jsonb(x) INTO v_cash
    FROM (SELECT d.id, d.opening_cents, d.counted_cents, d.cash_cents, d.difference_cents, d.note, d.closed_at
            FROM public.booking_cash_days d
           WHERE d.account_id = p_account_id AND d.day = p_day AND d.reopened_at IS NULL) x;

  RETURN jsonb_build_object(
    'day', p_day,
    'timezone', v_tz,
    'closings', v_cl.n,
    'discount_cents', v_cl.discount,
    'total_cents', v_cl.total,
    'cash_cents', COALESCE((v_pay->>'cash')::bigint, 0),
    'card_cents', COALESCE((v_pay->>'card')::bigint, 0),
    'pix_cents', COALESCE((v_pay->>'pix')::bigint, 0),
    'other_cents', COALESCE((v_pay->>'other')::bigint, 0),
    'packages_counter_count', v_pc.n,
    'packages_counter_cents', v_pc.cents,
    'packages_pix_count', v_pp.n,
    'packages_pix_cents', v_pp.cents,
    'deposits_paid_count', v_dep.n,
    'deposits_paid_cents', v_dep.cents,
    'deposits_refunded_count', v_ref.n,
    'deposits_refunded_cents', v_ref.cents,
    'cash_day', v_cash
  );
END;
$$;
ALTER FUNCTION public.booking_cash_summary(uuid, uuid, date) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_cash_summary(uuid, uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_cash_summary(uuid, uuid, date) TO service_role;

CREATE OR REPLACE FUNCTION public.booking_cash_close_day(
  p_account_id UUID,
  p_actor_id UUID,
  p_day DATE,
  p_opening_cents INTEGER,
  p_counted_cents INTEGER,
  p_note TEXT
) RETURNS public.booking_cash_days
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role  public.account_role_enum;
  v_tz    TEXT;
  v_cash  BIGINT;
  v_row   public.booking_cash_days;
  v_name  TEXT;
BEGIN
  SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT private.account_is_writable(p_account_id) THEN
    RAISE EXCEPTION 'read_only_account: this account is read-only (trial ended or payment overdue)' USING ERRCODE = '42501';
  END IF;
  v_tz := public.booking_account_tz(p_account_id);
  IF p_day IS NULL OR p_day > (now() AT TIME ZONE v_tz)::date
     OR p_opening_cents IS NULL OR p_counted_cents IS NULL
     OR p_opening_cents NOT BETWEEN 0 AND 100000000 OR p_counted_cents NOT BETWEEN 0 AND 100000000
     OR (p_note IS NOT NULL AND char_length(p_note) > 200) THEN
    RAISE EXCEPTION 'booking_cash_invalid' USING ERRCODE = 'AG015';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text || ':' || p_day::text, 0));
  IF EXISTS (SELECT 1 FROM public.booking_cash_days WHERE account_id = p_account_id AND day = p_day AND reopened_at IS NULL) THEN
    RAISE EXCEPTION 'booking_cash_day_state' USING ERRCODE = 'AG020';
  END IF;

  -- Cash received in the day: the bills closed AND the package sales paid in cash at the counter.
  SELECT COALESCE(sum(x.cents), 0) INTO v_cash
    FROM (SELECT (p->>'cents')::bigint AS cents
            FROM public.booking_closings c, jsonb_array_elements(c.payments) p
           WHERE c.account_id = p_account_id AND c.reopened_at IS NULL
             AND c.closed_at >= p_day::timestamp AT TIME ZONE v_tz AND c.closed_at < (p_day + 1)::timestamp AT TIME ZONE v_tz
             AND p->>'method' = 'cash'
          UNION ALL
          SELECT (p->>'cents')::bigint
            FROM public.booking_client_packages cp, jsonb_array_elements(cp.payments) p
           WHERE cp.account_id = p_account_id AND cp.source = 'counter' AND cp.status <> 'cancelled'
             AND cp.sold_at >= p_day::timestamp AT TIME ZONE v_tz AND cp.sold_at < (p_day + 1)::timestamp AT TIME ZONE v_tz
             AND p->>'method' = 'cash') x;

  INSERT INTO public.booking_cash_days(account_id, day, opening_cents, counted_cents, cash_cents, note, closed_by)
  VALUES (p_account_id, p_day, p_opening_cents, p_counted_cents, v_cash, NULLIF(btrim(p_note), ''), p_actor_id)
  RETURNING * INTO v_row;

  SELECT COALESCE(NULLIF(btrim(full_name), ''), email, 'Equipe') INTO v_name FROM public.profiles WHERE user_id = p_actor_id;
  INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
  VALUES (p_account_id, p_actor_id, COALESCE(v_name, 'Equipe'), 'booking.cash_day_checked', 'cash_day', v_row.id::text,
          jsonb_build_object('day', p_day, 'cash_cents', v_cash, 'difference_cents', v_row.difference_cents));
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_cash_close_day(uuid, uuid, date, integer, integer, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_cash_close_day(uuid, uuid, date, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_cash_close_day(uuid, uuid, date, integer, integer, text) TO service_role;

DROP FUNCTION IF EXISTS public.booking_subscriptions_to_settle(integer);
DROP FUNCTION IF EXISTS public.booking_subscription_cancel_failed(uuid, uuid);
DROP FUNCTION IF EXISTS public.booking_subscription_mark_cancelled(uuid, uuid);
DROP FUNCTION IF EXISTS public.booking_subscription_cancel(uuid, uuid, uuid, uuid, text);
DROP FUNCTION IF EXISTS public.booking_subscription_void_pending(uuid, uuid, uuid, text);
DROP FUNCTION IF EXISTS public.booking_subscription_record_payment(uuid, uuid, text, integer, date);
DROP FUNCTION IF EXISTS public.booking_subscription_create_pix(jsonb, integer);
DROP FUNCTION IF EXISTS public.booking_subscription_sell_counter(uuid, uuid, jsonb, jsonb, integer);
DROP FUNCTION IF EXISTS public.booking_subscription_add_period(public.booking_subscriptions, timestamptz, timestamptz);
DROP FUNCTION IF EXISTS public.booking_subscription_period_end(uuid, timestamptz);

-- The monthly packages go first (their sessions and uses go with them), then the columns and constraints that point at the contract.
DELETE FROM public.booking_client_packages WHERE source = 'subscription';
DROP TRIGGER IF EXISTS booking_client_packages_same_account_subscription ON public.booking_client_packages;
ALTER TABLE public.booking_client_packages DROP CONSTRAINT IF EXISTS uq_booking_client_packages_period;
ALTER TABLE public.booking_client_packages DROP CONSTRAINT IF EXISTS booking_client_packages_source_money_check;
ALTER TABLE public.booking_client_packages
  ADD CONSTRAINT booking_client_packages_source_money_check CHECK (
    (source = 'counter' AND public.booking_cents_sum(payments) = price_cents)
    OR (source = 'pix' AND jsonb_array_length(payments) = 0 AND asaas_payment_id IS NOT NULL AND asaas_customer_id IS NOT NULL));
ALTER TABLE public.booking_client_packages DROP CONSTRAINT IF EXISTS booking_client_packages_source_check;
ALTER TABLE public.booking_client_packages
  ADD CONSTRAINT booking_client_packages_source_check CHECK (source IN ('counter', 'pix'));
ALTER TABLE public.booking_client_packages DROP COLUMN IF EXISTS period_start;
ALTER TABLE public.booking_client_packages DROP COLUMN IF EXISTS subscription_id;

DROP TABLE IF EXISTS public.booking_subscription_payments;
DROP TABLE IF EXISTS public.booking_subscriptions;
DROP TABLE IF EXISTS public.booking_subscription_plans;

-- booking_payments_change volta à definição da 117 (sem a recusa por assinatura viva).
CREATE OR REPLACE FUNCTION public.booking_payments_change(
  p_account_id UUID,
  p_patch JSONB,
  p_check_open BOOLEAN
) RETURNS public.booking_payment_settings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.booking_payment_settings;
BEGIN
  PERFORM 1 FROM public.booking_payment_settings WHERE account_id = p_account_id FOR UPDATE;
  IF p_check_open AND EXISTS (
       SELECT 1 FROM public.booking_deposits d JOIN public.calendar_events e ON e.id = d.event_id
        WHERE d.account_id = p_account_id
          AND (d.status = 'pending' OR (d.status = 'paid' AND e.status NOT IN ('completed', 'no_show')))
     ) THEN
    RAISE EXCEPTION 'booking_payments_busy' USING ERRCODE = 'AG017';
  END IF;
  INSERT INTO public.booking_payment_settings AS s
    (account_id, asaas_env, asaas_key_enc, webhook_token_hash, webhook_path_id, asaas_webhook_id, deposit_mode, version)
  VALUES
    (p_account_id, p_patch->>'asaas_env', p_patch->>'asaas_key_enc', p_patch->>'webhook_token_hash',
     p_patch->>'webhook_path_id', p_patch->>'asaas_webhook_id', COALESCE(p_patch->>'deposit_mode', 'none'), 1)
  ON CONFLICT (account_id) DO UPDATE SET
    asaas_env = EXCLUDED.asaas_env,
    asaas_key_enc = EXCLUDED.asaas_key_enc,
    webhook_token_hash = EXCLUDED.webhook_token_hash,
    webhook_path_id = EXCLUDED.webhook_path_id,
    asaas_webhook_id = EXCLUDED.asaas_webhook_id,
    deposit_mode = CASE WHEN p_patch ? 'deposit_mode' THEN EXCLUDED.deposit_mode ELSE s.deposit_mode END,
    version = s.version + 1
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_payments_change(uuid, jsonb, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_payments_change(uuid, jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_payments_change(uuid, jsonb, boolean) TO service_role;

COMMIT;
