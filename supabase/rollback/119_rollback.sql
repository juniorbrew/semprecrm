-- Rollback of 119_booking_commission_cash.sql. NOT a migration: run by hand (as postgres).
--
-- READ FIRST. Roll the APP back before this script. It drops, for good:
--   * every frozen commission (booking_closings.commission_*), the per-professional / per-service
--     percentages and the cash-day checks (booking_cash_days). Look first:
--       SELECT account_id, day, difference_cents FROM booking_cash_days WHERE reopened_at IS NULL;
--       SELECT count(*) FROM booking_closings WHERE commission_cents > 0;
--   * the AG019 block: after this, a closing of a checked day can be reopened again.
-- Closings themselves (117) are kept.
BEGIN;

DROP FUNCTION IF EXISTS public.booking_cash_reopen_day(uuid, uuid, date);
DROP FUNCTION IF EXISTS public.booking_cash_close_day(uuid, uuid, date, integer, integer, text);
DROP FUNCTION IF EXISTS public.booking_cash_closings(uuid, uuid, date);
DROP FUNCTION IF EXISTS public.booking_cash_summary(uuid, uuid, date);
DROP FUNCTION IF EXISTS public.booking_commission_lines(uuid, uuid, date, date, uuid);
DROP FUNCTION IF EXISTS public.booking_commission_summary(uuid, uuid, date, date);

-- booking_reopen_closing as it was in 117 (no cash-day check).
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
  v_row   public.booking_closings;
  v_name  TEXT;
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

  UPDATE public.booking_closings SET reopened_at = now(), reopened_by = p_actor_id
   WHERE event_id = p_event_id AND account_id = p_account_id AND reopened_at IS NULL
   RETURNING * INTO v_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'booking_closing_not_closed' USING ERRCODE = 'AG016';
  END IF;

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


-- The 119 guards on calendar_events and the column grants of the percents.
DROP TRIGGER IF EXISTS booking_closing_delete_guard ON public.calendar_events;
DROP FUNCTION IF EXISTS public.booking_closing_delete_guard();
GRANT SELECT ON TABLE public.agenda_resources TO authenticated;
GRANT SELECT ON TABLE public.agenda_resource_services TO authenticated;

-- booking_close_appointment as it was in 117 (no checked-day block).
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
BEGIN
  SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'agent') THEN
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

DROP TABLE IF EXISTS public.booking_cash_days;

DROP TRIGGER IF EXISTS booking_closing_commission ON public.booking_closings;
DROP FUNCTION IF EXISTS public.booking_closing_commission();
DROP INDEX IF EXISTS public.idx_booking_closings_resource;
ALTER TABLE public.booking_closings DROP CONSTRAINT IF EXISTS booking_closings_commission_check;
ALTER TABLE public.booking_closings
  DROP COLUMN IF EXISTS commission_cents,
  DROP COLUMN IF EXISTS commission_percent,
  DROP COLUMN IF EXISTS resource_id;
-- Table-level grant of 117 (the column grant of 119 is gone with the columns it named).
REVOKE ALL ON TABLE public.booking_closings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.booking_closings TO authenticated;
GRANT ALL ON TABLE public.booking_closings TO service_role;

DROP FUNCTION IF EXISTS public.booking_account_tz(uuid);

ALTER TABLE public.agenda_resource_services DROP CONSTRAINT IF EXISTS agenda_resource_services_commission_check;
ALTER TABLE public.agenda_resource_services DROP COLUMN IF EXISTS commission_percent;
ALTER TABLE public.agenda_resources DROP CONSTRAINT IF EXISTS agenda_resources_commission_check;
ALTER TABLE public.agenda_resources DROP COLUMN IF EXISTS commission_percent;

COMMIT;
