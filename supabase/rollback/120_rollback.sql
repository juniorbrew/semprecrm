-- Rollback of 120_booking_packages.sql. NOT a migration: run by hand (as postgres).
--
-- READ FIRST. Roll the APP back before this script. It drops, for good:
--   * the package catalog, every package sold (balcao and Pix), their sessions and the record of the sessions used.
--     Look first:
--       SELECT status, source, count(*), sum(price_cents) FROM booking_client_packages GROUP BY 1, 2;
--       SELECT count(*) FROM booking_package_uses;
--     A pending Pix charge stays in the company's Asaas until it expires there (nothing here deletes it).
--   * booking_closings.package_cents (the value of the sessions used, base of the commission already frozen).
-- It keeps everything of 117 and 119: the closing / reopen / commission / cash functions go back to their 119 text
-- and booking_deposits_to_settle to its 117 text. Closings that used a session stay closed, now at their R$ 0 line.
BEGIN;

-- Bodies as they were before 120 (the function names are replaced in place; callers keep working).
DROP FUNCTION IF EXISTS public.booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb, uuid[]);

-- booking_close_appointment as it was in 119 (no package sessions).
CREATE OR REPLACE FUNCTION public.booking_close_appointment(
  p_account_id UUID,
  p_event_id UUID,
  p_actor_id UUID,
  p_items JSONB,
  p_discount_cents INTEGER,
  p_payments JSONB
) RETURNS public.booking_closings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role   public.account_role_enum;
  v_ev     public.calendar_events;
  v_dep    INTEGER := 0;
  v_sum    BIGINT;
  v_total  BIGINT;
  v_item   JSONB;
  v_row    public.booking_closings;
  v_name   TEXT;
  v_day    DATE;
BEGIN
  SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'agent') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT private.account_is_writable(p_account_id) THEN
    RAISE EXCEPTION 'read_only_account: this account is read-only (trial ended or payment overdue)' USING ERRCODE = '42501';
  END IF;

  -- A checked cash day takes no new closing (the bill closes now, so it would land on today's day). Same lock as
  -- booking_cash_close_day: checking the register and closing a bill never cross.
  v_day := (now() AT TIME ZONE public.booking_account_tz(p_account_id))::date;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text || ':' || v_day::text, 0));
  IF EXISTS (SELECT 1 FROM public.booking_cash_days WHERE account_id = p_account_id AND day = v_day AND reopened_at IS NULL) THEN
    RAISE EXCEPTION 'booking_cash_day_checked' USING ERRCODE = 'AG019';
  END IF;

  SELECT * INTO v_ev FROM public.calendar_events
   WHERE id = p_event_id AND account_id = p_account_id AND service_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'agenda_appointment_not_found' USING ERRCODE = 'AG009';
  END IF;
  IF v_ev.status NOT IN ('scheduled', 'confirmed', 'completed') THEN
    RAISE EXCEPTION 'booking_closing_bad_status' USING ERRCODE = 'AG013';
  END IF;
  IF EXISTS (SELECT 1 FROM public.booking_closings WHERE event_id = p_event_id AND reopened_at IS NULL) THEN
    RAISE EXCEPTION 'booking_closing_already_closed' USING ERRCODE = 'AG016';
  END IF;
  IF EXISTS (SELECT 1 FROM public.booking_deposits WHERE event_id = p_event_id AND status = 'pending') THEN
    RAISE EXCEPTION 'booking_closing_deposit_pending' USING ERRCODE = 'AG014';
  END IF;

  -- Formato das listas (os CHECKs da tabela repetem as somas).
  IF p_items IS NULL OR p_payments IS NULL OR p_discount_cents IS NULL OR p_discount_cents < 0
     OR jsonb_typeof(p_items) <> 'array' OR jsonb_typeof(p_payments) <> 'array' THEN
    RAISE EXCEPTION 'booking_closing_invalid' USING ERRCODE = 'AG015';
  END IF;
  IF jsonb_array_length(p_items) NOT BETWEEN 1 AND 30 OR jsonb_array_length(p_payments) > 8 THEN
    RAISE EXCEPTION 'booking_closing_invalid' USING ERRCODE = 'AG015';
  END IF;
  FOR v_item IN SELECT e FROM jsonb_array_elements(p_items) e LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR jsonb_typeof(v_item->'label') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_item->'cents') IS DISTINCT FROM 'number'
       OR length(btrim(v_item->>'label')) NOT BETWEEN 1 AND 80
       OR (v_item->>'cents') !~ '^[0-9]{1,7}$' THEN
      RAISE EXCEPTION 'booking_closing_invalid' USING ERRCODE = 'AG015';
    END IF;
  END LOOP;
  FOR v_item IN SELECT e FROM jsonb_array_elements(p_payments) e LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR jsonb_typeof(v_item->'method') IS DISTINCT FROM 'string'
       OR (v_item->>'method') NOT IN ('cash', 'card', 'pix', 'other')
       OR jsonb_typeof(v_item->'cents') IS DISTINCT FROM 'number'
       OR (v_item->>'cents') !~ '^[1-9][0-9]{0,6}$' THEN
      RAISE EXCEPTION 'booking_closing_invalid' USING ERRCODE = 'AG015';
    END IF;
  END LOOP;

  SELECT cents INTO v_dep FROM public.booking_deposits
   WHERE event_id = p_event_id AND status = 'paid' AND refund_requested_at IS NULL;
  v_dep := COALESCE(v_dep, 0);

  v_sum := public.booking_cents_sum(p_items);
  -- Desconto maior que os itens é conta inválida (vem antes do teto do atendente).
  IF p_discount_cents > v_sum THEN
    RAISE EXCEPTION 'booking_closing_invalid' USING ERRCODE = 'AG015';
  END IF;
  -- Atendente dá no máximo 20% dos itens; admin e dono não têm teto.
  IF v_role = 'agent' AND p_discount_cents::bigint * 5 > v_sum THEN
    RAISE EXCEPTION 'booking_closing_discount_cap' USING ERRCODE = 'AG018';
  END IF;
  v_total := v_sum - p_discount_cents - v_dep;
  IF v_total < 0 OR public.booking_cents_sum(p_payments) <> v_total THEN
    RAISE EXCEPTION 'booking_closing_invalid' USING ERRCODE = 'AG015';
  END IF;

  INSERT INTO public.booking_closings(account_id, event_id, items, discount_cents, deposit_cents, total_cents, payments, closed_by)
  VALUES (p_account_id, p_event_id, p_items, p_discount_cents, v_dep, v_total, p_payments, p_actor_id)
  RETURNING * INTO v_row;

  IF v_ev.status <> 'completed' THEN
    PERFORM public.agenda_set_appointment_status(p_account_id, p_event_id, 'completed');
  END IF;

  SELECT COALESCE(NULLIF(btrim(full_name), ''), email, 'Equipe') INTO v_name FROM public.profiles WHERE user_id = p_actor_id;
  INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
  VALUES (p_account_id, p_actor_id, COALESCE(v_name, 'Equipe'), 'booking.closed', 'appointment', p_event_id::text,
          jsonb_build_object('total_cents', v_total, 'discount_cents', p_discount_cents, 'deposit_cents', v_dep));
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb) TO service_role;

-- booking_reopen_closing as it was in 119 (no sessions to return).
CREATE OR REPLACE FUNCTION public.booking_reopen_closing(
  p_account_id UUID,
  p_event_id UUID,
  p_actor_id UUID
) RETURNS public.booking_closings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role  public.account_role_enum;
  v_ev    public.calendar_events;
  v_cur   public.booking_closings;
  v_row   public.booking_closings;
  v_name  TEXT;
  v_day   DATE;
BEGIN
  SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT private.account_is_writable(p_account_id) THEN
    RAISE EXCEPTION 'read_only_account: this account is read-only (trial ended or payment overdue)' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_ev FROM public.calendar_events
   WHERE id = p_event_id AND account_id = p_account_id AND service_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'agenda_appointment_not_found' USING ERRCODE = 'AG009';
  END IF;

  SELECT * INTO v_cur FROM public.booking_closings
   WHERE event_id = p_event_id AND account_id = p_account_id AND reopened_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'booking_closing_not_closed' USING ERRCODE = 'AG016';
  END IF;

  -- Mesma trava de booking_cash_close_day: conferir o caixa e reabrir um fechamento do dia não se cruzam.
  v_day := (v_cur.closed_at AT TIME ZONE public.booking_account_tz(p_account_id))::date;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text || ':' || v_day::text, 0));
  IF EXISTS (SELECT 1 FROM public.booking_cash_days WHERE account_id = p_account_id AND day = v_day AND reopened_at IS NULL) THEN
    RAISE EXCEPTION 'booking_cash_day_checked' USING ERRCODE = 'AG019';
  END IF;

  UPDATE public.booking_closings SET reopened_at = now(), reopened_by = p_actor_id
   WHERE id = v_cur.id
   RETURNING * INTO v_row;

  IF v_ev.status = 'completed' THEN
    PERFORM public.agenda_set_appointment_status(p_account_id, p_event_id, 'confirmed');
  END IF;

  SELECT COALESCE(NULLIF(btrim(full_name), ''), email, 'Equipe') INTO v_name FROM public.profiles WHERE user_id = p_actor_id;
  INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
  VALUES (p_account_id, p_actor_id, COALESCE(v_name, 'Equipe'), 'booking.reopened', 'appointment', p_event_id::text,
          jsonb_build_object('closing_id', v_row.id, 'total_cents', v_row.total_cents));
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_reopen_closing(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_reopen_closing(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_reopen_closing(uuid, uuid, uuid) TO service_role;

-- Commission trigger function as it was in 119 (base = items - discount).
CREATE OR REPLACE FUNCTION public.booking_closing_commission() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_res   UUID;
  v_svc   UUID;
  v_pct   NUMERIC(5,2);
  v_base  BIGINT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.resource_id IS DISTINCT FROM OLD.resource_id
       OR NEW.commission_percent IS DISTINCT FROM OLD.commission_percent
       OR NEW.commission_cents IS DISTINCT FROM OLD.commission_cents THEN
      RAISE EXCEPTION 'booking_commission_frozen' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  SELECT e.resource_id, e.service_id INTO v_res, v_svc
    FROM public.calendar_events e WHERE e.id = NEW.event_id AND e.account_id = NEW.account_id;
  IF v_res IS NOT NULL THEN
    SELECT COALESCE(rs.commission_percent, r.commission_percent) INTO v_pct
      FROM public.agenda_resources r
      LEFT JOIN public.agenda_resource_services rs
        ON rs.resource_id = r.id AND rs.service_id = v_svc AND rs.account_id = r.account_id
     WHERE r.id = v_res AND r.account_id = NEW.account_id;
  END IF;
  v_base := public.booking_cents_sum(NEW.items) - NEW.discount_cents;
  NEW.resource_id := v_res;
  NEW.commission_percent := v_pct;
  NEW.commission_cents := CASE WHEN v_pct IS NULL OR v_base <= 0 THEN 0 ELSE floor(v_base::numeric * v_pct / 100)::integer END;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.booking_closing_commission() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_closing_commission() FROM PUBLIC, anon, authenticated;
ALTER FUNCTION public.booking_closing_commission() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_closing_commission() FROM PUBLIC, anon, authenticated;

-- Commission reads as they were in 119.
CREATE OR REPLACE FUNCTION public.booking_commission_summary(
  p_account_id UUID,
  p_actor_id UUID,
  p_from DATE,
  p_to DATE
) RETURNS TABLE (resource_id UUID, resource_name TEXT, appointments BIGINT, base_cents BIGINT, commission_cents BIGINT)
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role  public.account_role_enum;
  v_tz    TEXT;
BEGIN
  SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 366 THEN
    RAISE EXCEPTION 'booking_commission_invalid' USING ERRCODE = 'AG015';
  END IF;
  v_tz := public.booking_account_tz(p_account_id);
  RETURN QUERY
    SELECT c.resource_id, r.name, count(*)::bigint,
           COALESCE(sum(public.booking_cents_sum(c.items) - c.discount_cents), 0)::bigint,
           COALESCE(sum(c.commission_cents), 0)::bigint
      FROM public.booking_closings c
      LEFT JOIN public.agenda_resources r ON r.id = c.resource_id AND r.account_id = c.account_id
     WHERE c.account_id = p_account_id
       AND c.reopened_at IS NULL
       AND c.closed_at >= p_from::timestamp AT TIME ZONE v_tz
       AND c.closed_at <  (p_to + 1)::timestamp AT TIME ZONE v_tz
       AND (v_role IN ('owner', 'admin') OR (r.user_id IS NOT NULL AND r.user_id = p_actor_id))
     GROUP BY c.resource_id, r.name
     ORDER BY r.name NULLS LAST;
END;
$$;
ALTER FUNCTION public.booking_commission_summary(uuid, uuid, date, date) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_commission_summary(uuid, uuid, date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_commission_summary(uuid, uuid, date, date) TO service_role;

CREATE OR REPLACE FUNCTION public.booking_commission_lines(
  p_account_id UUID,
  p_actor_id UUID,
  p_from DATE,
  p_to DATE,
  p_resource_id UUID
) RETURNS TABLE (closing_id UUID, event_id UUID, closed_at TIMESTAMPTZ, title TEXT, base_cents BIGINT, commission_percent NUMERIC, commission_cents INTEGER)
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role  public.account_role_enum;
  v_tz    TEXT;
  v_user  UUID;
BEGIN
  SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 366 OR p_resource_id IS NULL THEN
    RAISE EXCEPTION 'booking_commission_invalid' USING ERRCODE = 'AG015';
  END IF;
  IF v_role NOT IN ('owner', 'admin') THEN
    SELECT r.user_id INTO v_user FROM public.agenda_resources r WHERE r.id = p_resource_id AND r.account_id = p_account_id;
    IF v_user IS NULL OR v_user <> p_actor_id THEN
      RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;
  v_tz := public.booking_account_tz(p_account_id);
  RETURN QUERY
    SELECT c.id, c.event_id, c.closed_at, e.title,
           (public.booking_cents_sum(c.items) - c.discount_cents)::bigint, c.commission_percent, c.commission_cents
      FROM public.booking_closings c
      JOIN public.calendar_events e ON e.id = c.event_id AND e.account_id = c.account_id
     WHERE c.account_id = p_account_id
       AND c.resource_id = p_resource_id
       AND c.reopened_at IS NULL
       AND c.closed_at >= p_from::timestamp AT TIME ZONE v_tz
       AND c.closed_at <  (p_to + 1)::timestamp AT TIME ZONE v_tz
     ORDER BY c.closed_at DESC
     LIMIT 500;
END;
$$;
ALTER FUNCTION public.booking_commission_lines(uuid, uuid, date, date, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_commission_lines(uuid, uuid, date, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_commission_lines(uuid, uuid, date, date, uuid) TO service_role;

-- Cash register as it was in 119 (no package sales).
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
    FROM (SELECT p->>'method' AS method, sum((p->>'cents')::bigint) AS cents
            FROM public.booking_closings c, jsonb_array_elements(c.payments) p
           WHERE c.account_id = p_account_id AND c.reopened_at IS NULL AND c.closed_at >= v_from AND c.closed_at < v_to
           GROUP BY 1) m;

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

  SELECT COALESCE(sum((p->>'cents')::bigint), 0) INTO v_cash
    FROM public.booking_closings c, jsonb_array_elements(c.payments) p
   WHERE c.account_id = p_account_id AND c.reopened_at IS NULL
     AND c.closed_at >= p_day::timestamp AT TIME ZONE v_tz AND c.closed_at < (p_day + 1)::timestamp AT TIME ZONE v_tz
     AND p->>'method' = 'cash';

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

-- booking_deposits_to_settle as it was in 117 (no package cover).
DROP FUNCTION IF EXISTS public.booking_deposits_to_settle(integer);
CREATE FUNCTION public.booking_deposits_to_settle(p_limit INTEGER DEFAULT 50)
RETURNS TABLE (id UUID, account_id UUID, event_id UUID, reason TEXT)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.id, s.account_id, s.event_id, s.reason
    FROM (
      SELECT d.id, d.account_id, d.event_id, d.updated_at,
        CASE
          WHEN d.status = 'paid' AND d.refund_first_requested_at IS NOT NULL
               AND d.refund_first_requested_at <= now() - interval '24 hours' THEN 'refund_failed'
          WHEN d.status = 'pending' AND d.expires_at <= now() AND w.writable THEN 'expired'
          WHEN d.status = 'pending' AND e.status NOT IN ('scheduled', 'confirmed') THEN 'orphan'
          WHEN d.status = 'paid' AND d.refund_requested_at IS NULL AND e.status = 'no_show' THEN 'keep'
          WHEN d.status = 'paid' AND d.refund_requested_at IS NULL AND e.status = 'cancelled' AND NOT oc.has_open
               AND d.cancel_decision = 'keep' THEN 'keep'
          WHEN d.status = 'paid' AND d.refund_requested_at IS NULL AND e.status = 'cancelled' AND NOT oc.has_open THEN 'refund'
          WHEN d.status = 'paid' AND d.refund_requested_at IS NULL AND e.status = 'scheduled'
               AND d.paid_at > now() - interval '7 days' AND w.writable THEN 'confirm'
          WHEN d.status = 'paid' AND d.refund_requested_at IS NOT NULL AND NOT oc.has_open
               AND d.refund_requested_at <= now() - interval '1 minute' THEN 'refund_check'
        END AS reason
        FROM public.booking_deposits d
        JOIN public.calendar_events e ON e.id = d.event_id
        CROSS JOIN LATERAL (SELECT private.account_is_writable(d.account_id) AS writable) w
        CROSS JOIN LATERAL (
          SELECT EXISTS (SELECT 1 FROM public.booking_closings c WHERE c.event_id = d.event_id AND c.reopened_at IS NULL) AS has_open
        ) oc
       WHERE d.status = 'pending'
          OR (d.status = 'paid' AND (
                d.refund_requested_at IS NOT NULL
                OR d.refund_first_requested_at IS NOT NULL
                OR (e.status IN ('cancelled', 'no_show') AND e.updated_at > now() - interval '30 days')
                OR (e.status = 'scheduled' AND d.paid_at > now() - interval '7 days')))
      UNION ALL
      SELECT e.id, e.account_id, e.id, e.updated_at, 'no_deposit'
        FROM public.calendar_events e
        JOIN public.booking_payment_settings st
          ON st.account_id = e.account_id AND st.asaas_key_enc IS NOT NULL AND st.deposit_mode <> 'none'
         AND e.created_at >= st.deposit_on_since
        JOIN public.agenda_services sv ON sv.id = e.service_id
       WHERE e.booking_source = 'client'
         AND e.status = 'scheduled'
         AND e.created_at > now() - interval '1 day'
         AND e.created_at <= now() - (st.hold_minutes + 5) * interval '1 minute'
         AND NOT EXISTS (SELECT 1 FROM public.booking_deposits d2 WHERE d2.event_id = e.id)
         AND (   (st.deposit_mode = 'fixed' AND (sv.price_cents IS NULL OR sv.price_cents <= 0 OR sv.price_cents >= 100))
              OR (st.deposit_mode = 'percent' AND sv.price_cents > 0
                  AND round(sv.price_cents::numeric * st.deposit_percent / 100) >= 100))
         AND private.account_is_writable(e.account_id)
    ) s
   WHERE s.reason IS NOT NULL
   ORDER BY s.updated_at
   LIMIT GREATEST(1, LEAST(p_limit, 200))
$$;
ALTER FUNCTION public.booking_deposits_to_settle(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_deposits_to_settle(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_deposits_to_settle(integer) TO service_role;

-- Packages: functions, then tables (children first), then the column of the closings.
DROP FUNCTION IF EXISTS public.booking_packages_to_settle(integer);
DROP FUNCTION IF EXISTS public.booking_contact_package_items(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.booking_package_cancel(uuid, uuid, uuid, text);
DROP FUNCTION IF EXISTS public.booking_package_void_pending(uuid, uuid, uuid, text);
DROP FUNCTION IF EXISTS public.booking_package_mark_paid(uuid, uuid);
DROP FUNCTION IF EXISTS public.booking_package_create_pix(jsonb, integer);
DROP FUNCTION IF EXISTS public.booking_package_sell_counter(uuid, uuid, uuid, uuid, jsonb);
DROP FUNCTION IF EXISTS public.booking_package_add_items(uuid, uuid, integer, jsonb);
DROP FUNCTION IF EXISTS public.booking_package_session_values(uuid, integer, jsonb);

DROP TABLE IF EXISTS public.booking_package_uses;
DROP TABLE IF EXISTS public.booking_client_package_items;
DROP TABLE IF EXISTS public.booking_client_packages;
DROP TABLE IF EXISTS public.booking_packages;
DROP FUNCTION IF EXISTS public.booking_client_package_items_check();
DROP FUNCTION IF EXISTS public.booking_packages_check();

ALTER TABLE public.booking_closings DROP CONSTRAINT IF EXISTS booking_closings_package_check;
ALTER TABLE public.booking_closings DROP COLUMN IF EXISTS package_cents;

COMMIT;
