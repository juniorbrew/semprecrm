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
