-- Rollback of 118_lead_events_admin_only.sql. NOT a migration: run by hand (as postgres).
DROP POLICY IF EXISTS lead_source_events_select ON public.lead_source_events;
CREATE POLICY lead_source_events_select ON public.lead_source_events FOR SELECT
  USING (public.is_account_member(account_id));
