-- Rollback of 117_booking_deposits.sql. NOT a migration: run by hand (as postgres).
--
-- READ FIRST. Roll the APP back before this script, and only if BOTH checks return 0 rows:
--
--   -- 1) no deposit is waiting or half refunded (dropping the table loses what a customer paid
--   --    straight into the company's Asaas account, and a Pix refund still to be confirmed):
--   SELECT id, account_id, status, cents FROM booking_deposits
--    WHERE status IN ('pending', 'refund_failed') OR (status = 'paid' AND refund_requested_at IS NOT NULL);
--   -- 2) no closing is on record (part 3, cash register and commission, reads them):
--   SELECT id, account_id, event_id FROM booking_closings WHERE reopened_at IS NULL;
--
-- Paid deposits of appointments still to come are lost by this script too: refund them by hand
-- in each company's Asaas first. The webhooks registered in the companies' Asaas accounts
-- (booking_payment_settings.asaas_webhook_id) are NOT removed here: delete them there.
BEGIN;

DROP TRIGGER IF EXISTS booking_closing_status_guard ON public.calendar_events;
DROP FUNCTION IF EXISTS public.booking_closing_status_guard();
DROP FUNCTION IF EXISTS public.booking_deposit_insert(jsonb, integer);
DROP FUNCTION IF EXISTS public.booking_payments_change(uuid, jsonb, boolean);
DROP INDEX IF EXISTS public.idx_calendar_events_client_scheduled;
DROP FUNCTION IF EXISTS public.booking_deposits_to_settle(integer);
DROP FUNCTION IF EXISTS public.booking_reopen_closing(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb);

DROP TABLE IF EXISTS public.booking_closings;
DROP TABLE IF EXISTS public.booking_asaas_customers;
DROP TABLE IF EXISTS public.booking_deposits;
DROP FUNCTION IF EXISTS public.booking_deposits_tenant_check();
DROP TABLE IF EXISTS public.booking_payment_settings;
DROP FUNCTION IF EXISTS public.booking_payment_settings_deposit_since();
DROP FUNCTION IF EXISTS public.booking_cents_sum(jsonb);

COMMIT;
