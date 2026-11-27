-- ============================================================
-- 117 — Hora marcada, parte 2: sinal por Pix na conta Asaas da PRÓPRIA empresa
-- e fechamento da conta (spec docs/superpowers/specs/2026-11-27-agenda-sinal-e-fechamento.md).
--
--   * booking_payment_settings: uma linha por conta. A chave do Asaas da empresa
--     fica criptografada (helper de src/lib/whatsapp/encryption.ts) e o token do aviso
--     de pagamento (webhook) só como hash. Quem autentica só lê as colunas SEM segredo.
--   * booking_deposits: um sinal por agendamento (pendente, pago, devolvido, retido,
--     vencido). Só o service role grava; o membro lê sem o QR / copia-e-cola.
--   * booking_asaas_customers: (conta, contato) -> cliente no Asaas da empresa. O CPF
--     nunca é guardado aqui.
--   * booking_closings: o fechamento da conta (itens, desconto, sinal, pagamentos). As
--     somas são CHECKs; a escrita é pelas funções booking_close_appointment /
--     booking_reopen_closing (SECURITY DEFINER, service_role) que conferem o papel de
--     quem fecha e gravam a auditoria.
--   * booking_deposits_to_settle(): o que a varredura de cada minuto precisa resolver.
--
-- Regra 076: REVOKE ALL e depois GRANT estreito; toda função com SET search_path.
-- Códigos de erro novos: AG013 situação do agendamento, AG014 sinal pendente,
-- AG015 valores inválidos, AG016 já fechado / não fechado / fechamento aberto,
-- AG017 pagamentos mudaram ou há sinal em aberto, AG018 desconto acima do limite do atendente.
-- Rollback: supabase/rollback/117_rollback.sql
-- ============================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ---- soma de centavos de uma lista jsonb [{cents: n}, ...] (usada nos CHECKs) -----------
CREATE OR REPLACE FUNCTION public.booking_cents_sum(p_list JSONB) RETURNS BIGINT
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT CASE WHEN jsonb_typeof(p_list) = 'array'
    THEN (SELECT COALESCE(sum((e->>'cents')::bigint), 0) FROM jsonb_array_elements(p_list) e)
    ELSE 0 END
$$;
ALTER FUNCTION public.booking_cents_sum(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_cents_sum(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_cents_sum(jsonb) TO authenticated, service_role;

-- ---- booking_payment_settings -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_payment_settings (
  account_id          UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  asaas_env           TEXT,
  -- Criptografada (AES-GCM, ENCRYPTION_KEY). Nunca devolvida ao navegador.
  asaas_key_enc       TEXT,
  -- SHA-256 (hex) do token do aviso de pagamento: o token em si só existe no Asaas da empresa.
  webhook_token_hash  TEXT,
  asaas_webhook_id    TEXT,
  -- Identificador aleatório do endereço do aviso (vai em URL e em log); o segredo fica só no cabeçalho.
  webhook_path_id     TEXT,
  -- Sobe a cada conexão / desconexão: o sinal só é gravado se a versão não mudou (booking_deposit_insert).
  version             INTEGER NOT NULL DEFAULT 0,
  -- Quando o sinal foi ligado pela última vez: só agendamentos criados depois disso precisam de sinal.
  deposit_on_since    TIMESTAMPTZ,
  deposit_mode        TEXT NOT NULL DEFAULT 'none',
  deposit_fixed_cents INTEGER,
  deposit_percent     INTEGER,
  hold_minutes        INTEGER NOT NULL DEFAULT 30,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT booking_payment_settings_env_check CHECK (asaas_env IS NULL OR asaas_env IN ('production', 'sandbox')),
  CONSTRAINT booking_payment_settings_mode_check CHECK (deposit_mode IN ('none', 'fixed', 'percent')),
  CONSTRAINT booking_payment_settings_fixed_check CHECK (deposit_fixed_cents IS NULL OR deposit_fixed_cents BETWEEN 100 AND 10000000),
  CONSTRAINT booking_payment_settings_percent_check CHECK (deposit_percent IS NULL OR deposit_percent BETWEEN 1 AND 100),
  CONSTRAINT booking_payment_settings_hold_check CHECK (hold_minutes BETWEEN 10 AND 120),
  CONSTRAINT booking_payment_settings_mode_value_check CHECK (
    (deposit_mode <> 'fixed' OR deposit_fixed_cents IS NOT NULL) AND (deposit_mode <> 'percent' OR deposit_percent IS NOT NULL)),
  CONSTRAINT booking_payment_settings_hash_check CHECK (webhook_token_hash IS NULL OR webhook_token_hash ~ '^[0-9a-f]{64}$'),
  -- Conectado = ambiente + chave + token juntos; sinal só com o Asaas conectado.
  CONSTRAINT booking_payment_settings_path_check CHECK (webhook_path_id IS NULL OR webhook_path_id ~ '^[0-9a-f]{32}$'),
  CONSTRAINT booking_payment_settings_connected_check CHECK (
    (asaas_key_enc IS NULL) = (asaas_env IS NULL) AND (asaas_key_enc IS NULL) = (webhook_token_hash IS NULL)
    AND (asaas_key_enc IS NULL) = (webhook_path_id IS NULL)),
  CONSTRAINT booking_payment_settings_deposit_needs_key_check CHECK (deposit_mode = 'none' OR asaas_key_enc IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_payment_settings_token ON public.booking_payment_settings (webhook_token_hash)
  WHERE webhook_token_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_payment_settings_path ON public.booking_payment_settings (webhook_path_id)
  WHERE webhook_path_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.booking_payment_settings_deposit_since() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.deposit_mode <> 'none' AND (TG_OP = 'INSERT' OR OLD.deposit_mode = 'none') THEN
    NEW.deposit_on_since := now();
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.booking_payment_settings_deposit_since() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS booking_payment_settings_deposit_since ON public.booking_payment_settings;
CREATE TRIGGER booking_payment_settings_deposit_since BEFORE INSERT OR UPDATE ON public.booking_payment_settings
  FOR EACH ROW EXECUTE FUNCTION public.booking_payment_settings_deposit_since();

DROP TRIGGER IF EXISTS set_updated_at ON public.booking_payment_settings;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.booking_payment_settings
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.booking_payment_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS booking_payment_settings_select ON public.booking_payment_settings;
CREATE POLICY booking_payment_settings_select ON public.booking_payment_settings FOR SELECT
  USING (public.is_account_member(account_id));

REVOKE ALL ON TABLE public.booking_payment_settings FROM PUBLIC, anon, authenticated;
-- Lista de colunas SEM asaas_key_enc, webhook_token_hash e asaas_webhook_id.
-- Coluna nova só é legível pelo app se entrar nesta lista.
GRANT SELECT (account_id, asaas_env, deposit_mode, deposit_fixed_cents, deposit_percent, hold_minutes, created_at, updated_at)
  ON TABLE public.booking_payment_settings TO authenticated;
GRANT ALL ON TABLE public.booking_payment_settings TO service_role;

-- ---- booking_deposits -------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_deposits (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id           UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  event_id             UUID NOT NULL REFERENCES public.calendar_events(id) ON DELETE CASCADE,
  contact_id           UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  asaas_payment_id     TEXT NOT NULL,
  asaas_customer_id    TEXT NOT NULL,
  cents                INTEGER NOT NULL,
  status               TEXT NOT NULL DEFAULT 'pending',
  pix_payload          TEXT,
  -- PNG em base64 devolvido pelo Asaas.
  pix_qr               TEXT,
  expires_at           TIMESTAMPTZ NOT NULL,
  paid_at              TIMESTAMPTZ,
  -- Pedido de estorno feito ao Asaas (o status só vira refunded quando o Asaas confirma).
  refund_requested_at  TIMESTAMPTZ,
  refunded_at          TIMESTAMPTZ,
  -- Primeira tentativa de estorno (não some quando a tentativa é solta): 24 h depois sem sucesso = refund_failed.
  refund_first_requested_at TIMESTAMPTZ,
  -- Quem cancelou decidiu o destino do sinal ANTES de cancelar: 'keep' (cliente fora do prazo) nunca é estornado.
  cancel_decision      TEXT,
  -- Última leitura no Asaas pela tela do cliente (no máximo uma a cada 8 s).
  last_checked_at      TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT booking_deposits_event_unique UNIQUE (event_id),
  CONSTRAINT booking_deposits_payment_unique UNIQUE (account_id, asaas_payment_id),
  CONSTRAINT booking_deposits_cents_check CHECK (cents BETWEEN 1 AND 10000000),
  CONSTRAINT booking_deposits_status_check CHECK (status IN ('pending', 'paid', 'refunded', 'kept', 'expired', 'refund_failed')),
  CONSTRAINT booking_deposits_decision_check CHECK (cancel_decision IS NULL OR cancel_decision IN ('refund', 'keep')),
  CONSTRAINT booking_deposits_paid_check CHECK (status IN ('pending', 'expired') OR paid_at IS NOT NULL),
  CONSTRAINT booking_deposits_refunded_check CHECK ((status = 'refunded') = (refunded_at IS NOT NULL)),
  CONSTRAINT booking_deposits_qr_check CHECK (
    (pix_payload IS NULL OR length(pix_payload) <= 2000) AND (pix_qr IS NULL OR length(pix_qr) <= 200000))
);
CREATE INDEX IF NOT EXISTS idx_booking_deposits_pending ON public.booking_deposits (expires_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_booking_deposits_refund ON public.booking_deposits (refund_requested_at)
  WHERE status = 'paid' AND refund_requested_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_booking_deposits_account ON public.booking_deposits (account_id);

DROP TRIGGER IF EXISTS set_updated_at ON public.booking_deposits;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.booking_deposits
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- O sinal, o agendamento e o contato são da mesma conta (o servidor já garante; isto é a rede de proteção).
CREATE OR REPLACE FUNCTION public.booking_deposits_tenant_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.calendar_events e WHERE e.id = NEW.event_id AND e.account_id = NEW.account_id) THEN
    RAISE EXCEPTION 'booking_deposit_wrong_account' USING ERRCODE = '23514';
  END IF;
  IF NEW.contact_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = NEW.contact_id AND c.account_id = NEW.account_id) THEN
    RAISE EXCEPTION 'booking_deposit_wrong_account' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.booking_deposits_tenant_check() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS booking_deposits_tenant_check ON public.booking_deposits;
CREATE TRIGGER booking_deposits_tenant_check BEFORE INSERT ON public.booking_deposits
  FOR EACH ROW EXECUTE FUNCTION public.booking_deposits_tenant_check();

ALTER TABLE public.booking_deposits ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS booking_deposits_select ON public.booking_deposits;
CREATE POLICY booking_deposits_select ON public.booking_deposits FOR SELECT
  USING (public.is_account_member(account_id));

REVOKE ALL ON TABLE public.booking_deposits FROM PUBLIC, anon, authenticated;
-- Sem pix_payload / pix_qr / ids do Asaas: quem paga o sinal é o cliente, não a equipe.
GRANT SELECT (id, account_id, event_id, contact_id, cents, status, expires_at, paid_at, refund_requested_at, refunded_at, created_at, updated_at)
  ON TABLE public.booking_deposits TO authenticated;
GRANT ALL ON TABLE public.booking_deposits TO service_role;

-- ---- booking_asaas_customers -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_asaas_customers (
  account_id         UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id         UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  asaas_customer_id  TEXT NOT NULL CHECK (length(asaas_customer_id) BETWEEN 1 AND 64),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, contact_id)
);
ALTER TABLE public.booking_asaas_customers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.booking_asaas_customers FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.booking_asaas_customers TO service_role;

-- ---- booking_closings ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_closings (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  event_id         UUID NOT NULL REFERENCES public.calendar_events(id) ON DELETE CASCADE,
  -- [{label, cents}]
  items            JSONB NOT NULL,
  discount_cents   INTEGER NOT NULL DEFAULT 0,
  deposit_cents    INTEGER NOT NULL DEFAULT 0,
  total_cents      INTEGER NOT NULL,
  -- [{method: cash|card|pix|other, cents}]; vazio quando o sinal cobre tudo.
  payments         JSONB NOT NULL DEFAULT '[]'::jsonb,
  closed_by        UUID,
  closed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  reopened_at      TIMESTAMPTZ,
  reopened_by      UUID,
  CONSTRAINT booking_closings_items_check CHECK (
    CASE WHEN jsonb_typeof(items) = 'array' THEN jsonb_array_length(items) BETWEEN 1 AND 30 ELSE false END),
  CONSTRAINT booking_closings_payments_check CHECK (
    CASE WHEN jsonb_typeof(payments) = 'array' THEN jsonb_array_length(payments) <= 8 ELSE false END),
  CONSTRAINT booking_closings_amounts_check CHECK (discount_cents >= 0 AND deposit_cents >= 0 AND total_cents >= 0),
  CONSTRAINT booking_closings_total_check CHECK (total_cents = public.booking_cents_sum(items) - discount_cents - deposit_cents),
  CONSTRAINT booking_closings_payments_sum_check CHECK (public.booking_cents_sum(payments) = total_cents),
  CONSTRAINT booking_closings_reopen_check CHECK (reopened_at IS NULL OR reopened_by IS NOT NULL)
);
-- Um fechamento aberto por agendamento (reabrir libera fechar de novo; o antigo fica no histórico).
CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_closings_open ON public.booking_closings (event_id) WHERE reopened_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_booking_closings_account_closed ON public.booking_closings (account_id, closed_at DESC);

ALTER TABLE public.booking_closings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS booking_closings_select ON public.booking_closings;
CREATE POLICY booking_closings_select ON public.booking_closings FOR SELECT
  USING (public.is_account_member(account_id, 'agent'));

REVOKE ALL ON TABLE public.booking_closings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.booking_closings TO authenticated;
GRANT ALL ON TABLE public.booking_closings TO service_role;

-- ---- booking_close_appointment ---------------------------------------------------------
-- Fecha a conta de um agendamento. Quem fecha (p_actor_id, vindo da sessão no servidor)
-- precisa ser agent+ DA conta: o mesmo nível que já muda o status de qualquer agendamento.
-- Total = itens - desconto - sinal pago; as formas de pagamento somam exatamente o total.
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

-- ---- booking_reopen_closing --------------------------------------------------------------
-- Só admin+ da conta. O fechamento fica no histórico (reopened_at), o agendamento volta a
-- 'confirmed' e a auditoria registra quem reabriu.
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

-- ---- booking_deposits_to_settle ----------------------------------------------------------
-- O que a varredura de cada minuto resolve (reason; id = o sinal, ou o agendamento em no_deposit):
--   expired        sinal pendente cujo prazo acabou
--   orphan         sinal pendente de um agendamento que já não está aberto (cancelado...)
--   refund         sinal pago de agendamento cancelado pela empresa / pelo cliente dentro do prazo
--   keep           sinal pago que a empresa fica: cliente cancelou fora do prazo (cancel_decision) ou faltou
--   confirm        sinal pago (nos últimos 7 dias) de agendamento que ficou 'scheduled': confirmar de novo
--   refund_check   estorno pedido há mais de 1 min e ainda não confirmado
--   refund_failed  primeira tentativa de estorno há mais de 24 h: estado final, a empresa devolve à mão
--   no_deposit     agendamento do cliente que PRECISAVA de sinal (ligado antes de criá-lo), sem sinal
--                  gravado depois do prazo + 5 min: cancelar
-- Nada de estorno / confirmação / cancelamento com fechamento aberto ou conta somente leitura.
-- Ordem: o que foi mexido há mais tempo primeiro; a varredura "toca" (updated_at) a linha que falhou.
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

-- Índices parciais da consulta acima (só o que ainda pode precisar de trabalho).
CREATE INDEX IF NOT EXISTS idx_booking_deposits_paid_open ON public.booking_deposits (paid_at) WHERE status = 'paid';
CREATE INDEX IF NOT EXISTS idx_calendar_events_client_scheduled ON public.calendar_events (created_at)
  WHERE booking_source = 'client' AND status = 'scheduled';

-- ---- booking_payments_change ---------------------------------------------------------------
-- Conecta / troca / desconecta o Asaas da empresa SEM corrida com um sinal sendo cobrado: tranca a linha
-- das configurações e, se pedido, recusa (AG017) enquanto houver sinal pendente ou pago de atendimento
-- ainda não encerrado (nem concluído, nem falta). booking_deposit_insert pega a mesma linha (FOR SHARE).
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

-- ---- booking_deposit_insert ------------------------------------------------------------------
-- Grava o sinal só se a conexão do Asaas é a mesma (versão) em que a cobrança foi criada.
CREATE OR REPLACE FUNCTION public.booking_deposit_insert(
  p_row JSONB,
  p_expected_version INTEGER
) RETURNS public.booking_deposits
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key TEXT;
  v_version INTEGER;
  v_row public.booking_deposits;
BEGIN
  SELECT asaas_key_enc, version INTO v_key, v_version
    FROM public.booking_payment_settings WHERE account_id = (p_row->>'account_id')::uuid FOR SHARE;
  IF NOT FOUND OR v_key IS NULL OR v_version <> p_expected_version THEN
    RAISE EXCEPTION 'booking_payments_changed' USING ERRCODE = 'AG017';
  END IF;
  INSERT INTO public.booking_deposits
    (id, account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, pix_payload, pix_qr, expires_at)
  VALUES
    ((p_row->>'id')::uuid, (p_row->>'account_id')::uuid, (p_row->>'event_id')::uuid, (p_row->>'contact_id')::uuid,
     p_row->>'asaas_payment_id', p_row->>'asaas_customer_id', (p_row->>'cents')::integer, 'pending',
     p_row->>'pix_payload', p_row->>'pix_qr', (p_row->>'expires_at')::timestamptz)
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_deposit_insert(jsonb, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_deposit_insert(jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_deposit_insert(jsonb, integer) TO service_role;

-- ---- nada de mudar a situação de um atendimento com a conta fechada ------------------------------------
-- completed -> qualquer outra enquanto há fechamento aberto: AG016. Reabrir (booking_reopen_closing)
-- marca reopened_at ANTES de mexer no status, por isso passa.
CREATE OR REPLACE FUNCTION public.booking_closing_status_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.status = 'completed' AND NEW.status IS DISTINCT FROM 'completed'
     AND EXISTS (SELECT 1 FROM public.booking_closings c WHERE c.event_id = NEW.id AND c.reopened_at IS NULL) THEN
    RAISE EXCEPTION 'booking_closing_open' USING ERRCODE = 'AG016';
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.booking_closing_status_guard() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_closing_status_guard() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS booking_closing_status_guard ON public.calendar_events;
CREATE TRIGGER booking_closing_status_guard BEFORE UPDATE OF status ON public.calendar_events
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.booking_closing_status_guard();

COMMIT;
