-- ============================================================
-- 121 — Hora marcada, parte 4b: assinatura mensal
-- (spec docs/superpowers/specs/2026-12-19-agenda-assinatura.md). Depende da 117, 119 e 120.
--
--   * booking_subscription_plans: o catálogo (nome, preço mensal, itens {serviço, sessões por mês}, na página, ativo).
--   * booking_subscriptions: o contrato (nome, preço e itens congelados). Balcão (source = counter, já ativo, a primeira
--     mensalidade entra no caixa) ou Pix online (source = pix, pending até o Asaas da empresa confirmar a primeira
--     mensalidade; se passar o prazo a assinatura e a cobrança são apagadas).
--   * Cada mensalidade paga vira um booking_client_packages (source = subscription, subscription_id, period_start) que vale
--     até o fim do período: UNIQUE (subscription_id, period_start) deixa o webhook repetido inofensivo. O resto (agendar sem
--     sinal, usar a sessão no fechamento, comissão, "Meus horários") é a parte 4a, sem mudança.
--   * booking_subscription_payments: uma linha por cobrança paga do Asaas (idempotência pelo id da cobrança e o "Pix pelo
--     Asaas" do caixa).
--   * Cancelar: o contrato vira cancel_pending, o Asaas é cancelado, e então cancelled. O mês já pago continua valendo.
--
-- Regra 076: REVOKE ALL e depois GRANT estreito; toda função com SET search_path. O ator vem sempre da sessão, no servidor.
-- Códigos: reaproveita os da 120 (AG015 valores, AG017 conexão do Asaas mudou, AG019 caixa conferido, AG021 indisponível,
-- AG023 situação mudou).
-- Rollback: supabase/rollback/121_rollback.sql
-- ============================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ---- booking_subscription_plans (catálogo) -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_subscription_plans (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  price_cents    INTEGER NOT NULL,
  -- [{service_id, qty}], de 1 a 10 itens: as sessões de CADA mês.
  items          JSONB NOT NULL,
  on_page        BOOLEAN NOT NULL DEFAULT false,
  active         BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT booking_subscription_plans_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT booking_subscription_plans_price_check CHECK (price_cents BETWEEN 100 AND 10000000),
  CONSTRAINT booking_subscription_plans_items_check CHECK (
    CASE WHEN jsonb_typeof(items) = 'array' THEN jsonb_array_length(items) BETWEEN 1 AND 10 ELSE false END)
);
CREATE INDEX IF NOT EXISTS idx_booking_subscription_plans_account ON public.booking_subscription_plans (account_id, active);

DROP TRIGGER IF EXISTS set_updated_at ON public.booking_subscription_plans;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.booking_subscription_plans
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
-- Mesma regra dos itens do pacote (objeto {service_id de serviço DESTA conta, qty 1 a 100}, sem serviço repetido): a função
-- da 120 só olha NEW.items e NEW.account_id.
DROP TRIGGER IF EXISTS booking_subscription_plans_check ON public.booking_subscription_plans;
CREATE TRIGGER booking_subscription_plans_check BEFORE INSERT OR UPDATE OF items, account_id ON public.booking_subscription_plans
  FOR EACH ROW EXECUTE FUNCTION public.booking_packages_check();

ALTER TABLE public.booking_subscription_plans ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS booking_subscription_plans_select ON public.booking_subscription_plans;
CREATE POLICY booking_subscription_plans_select ON public.booking_subscription_plans FOR SELECT
  USING (public.is_account_member(account_id, 'agent'));
REVOKE ALL ON TABLE public.booking_subscription_plans FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.booking_subscription_plans TO authenticated;
GRANT ALL ON TABLE public.booking_subscription_plans TO service_role;

-- ---- booking_subscriptions (o contrato) ----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_subscriptions (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id             UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id             UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  plan_id                UUID REFERENCES public.booking_subscription_plans(id) ON DELETE SET NULL,
  -- Congelados na venda: mudar o plano depois não muda o que o cliente assinou.
  name                   TEXT NOT NULL,
  price_cents            INTEGER NOT NULL,
  items                  JSONB NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'pending',
  source                 TEXT NOT NULL,
  -- [{method: cash|card|pix|other, cents}] da primeira mensalidade no balcão; vazio no Pix online.
  payments               JSONB NOT NULL DEFAULT '[]'::jsonb,
  sold_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  asaas_subscription_id  TEXT NOT NULL,
  asaas_customer_id      TEXT NOT NULL,
  -- A cobrança da primeira mensalidade (a que gera o QR Pix online).
  asaas_payment_id       TEXT,
  pix_payload            TEXT,
  pix_qr                 TEXT,
  first_pay_expires_at   TIMESTAMPTZ,
  -- Fim do período já pago (o pacote do mês vale até aqui). NULL enquanto a primeira mensalidade não foi paga.
  current_period_end     TIMESTAMPTZ,
  -- Última leitura no Asaas (tela do cliente a cada 8 s; varredura de mensalidade perdida a cada hora).
  last_checked_at        TIMESTAMPTZ,
  sold_by                UUID,
  cancelled_at           TIMESTAMPTZ,
  cancelled_by           UUID,
  cancel_reason          TEXT,
  cancel_attempts        INTEGER NOT NULL DEFAULT 0,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT booking_subscriptions_status_check CHECK (status IN ('pending', 'active', 'cancel_pending', 'cancelled')),
  CONSTRAINT booking_subscriptions_source_check CHECK (source IN ('counter', 'pix')),
  CONSTRAINT booking_subscriptions_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT booking_subscriptions_price_check CHECK (price_cents BETWEEN 100 AND 10000000),
  CONSTRAINT booking_subscriptions_items_check CHECK (
    CASE WHEN jsonb_typeof(items) = 'array' THEN jsonb_array_length(items) BETWEEN 1 AND 10 ELSE false END),
  CONSTRAINT booking_subscriptions_payments_check CHECK (
    CASE WHEN jsonb_typeof(payments) = 'array' THEN jsonb_array_length(payments) <= 8 ELSE false END),
  -- Balcão: as formas de pagamento somam exatamente o preço. Pix online: nada no balcão.
  CONSTRAINT booking_subscriptions_source_money_check CHECK (
    (source = 'counter' AND public.booking_cents_sum(payments) = price_cents)
    OR (source = 'pix' AND jsonb_array_length(payments) = 0)),
  CONSTRAINT booking_subscriptions_asaas_check CHECK (char_length(asaas_subscription_id) BETWEEN 1 AND 64 AND char_length(asaas_customer_id) BETWEEN 1 AND 64),
  CONSTRAINT booking_subscriptions_pending_check CHECK (
    status <> 'pending' OR (source = 'pix' AND current_period_end IS NULL AND first_pay_expires_at IS NOT NULL AND asaas_payment_id IS NOT NULL)),
  CONSTRAINT booking_subscriptions_period_check CHECK (status NOT IN ('active', 'cancel_pending') OR current_period_end IS NOT NULL),
  CONSTRAINT booking_subscriptions_cancel_check CHECK (
    (status IN ('cancelled', 'cancel_pending')) = (cancelled_at IS NOT NULL) AND (cancelled_at IS NULL OR cancel_reason IS NOT NULL)),
  CONSTRAINT booking_subscriptions_reason_check CHECK (cancel_reason IS NULL OR char_length(cancel_reason) <= 200),
  CONSTRAINT booking_subscriptions_attempts_check CHECK (cancel_attempts BETWEEN 0 AND 1000),
  CONSTRAINT booking_subscriptions_qr_check CHECK (
    (pix_payload IS NULL OR length(pix_payload) <= 2000) AND (pix_qr IS NULL OR length(pix_qr) <= 200000))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_subscriptions_asaas ON public.booking_subscriptions (account_id, asaas_subscription_id);
-- Um Pix em aberto por (cliente, plano): clicar de novo devolve o mesmo QR. E um contrato vivo por (cliente, plano).
CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_subscriptions_pending ON public.booking_subscriptions (account_id, contact_id, plan_id)
  WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_subscriptions_live ON public.booking_subscriptions (account_id, contact_id, plan_id)
  WHERE status IN ('pending', 'active', 'cancel_pending');
CREATE INDEX IF NOT EXISTS idx_booking_subscriptions_contact ON public.booking_subscriptions (account_id, contact_id, status);
CREATE INDEX IF NOT EXISTS idx_booking_subscriptions_sold ON public.booking_subscriptions (account_id, sold_at DESC);
CREATE INDEX IF NOT EXISTS idx_booking_subscriptions_pending_exp ON public.booking_subscriptions (first_pay_expires_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_booking_subscriptions_open ON public.booking_subscriptions (status, updated_at) WHERE status IN ('active', 'cancel_pending');

DROP TRIGGER IF EXISTS set_updated_at ON public.booking_subscriptions;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.booking_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
DROP TRIGGER IF EXISTS booking_subscriptions_same_account_contact ON public.booking_subscriptions;
CREATE TRIGGER booking_subscriptions_same_account_contact BEFORE INSERT OR UPDATE OF contact_id, account_id ON public.booking_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.enforce_same_account('contact_id', 'contacts');
DROP TRIGGER IF EXISTS booking_subscriptions_same_account_plan ON public.booking_subscriptions;
CREATE TRIGGER booking_subscriptions_same_account_plan BEFORE INSERT OR UPDATE OF plan_id, account_id ON public.booking_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.enforce_same_account('plan_id', 'booking_subscription_plans');

ALTER TABLE public.booking_subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS booking_subscriptions_select ON public.booking_subscriptions;
CREATE POLICY booking_subscriptions_select ON public.booking_subscriptions FOR SELECT
  USING (public.is_account_member(account_id, 'agent'));
REVOKE ALL ON TABLE public.booking_subscriptions FROM PUBLIC, anon, authenticated;
-- Sem pix_payload / pix_qr / ids do Asaas / last_checked_at: quem paga o Pix é o cliente, não a equipe.
-- Coluna nova só é legível pelo app se entrar nesta lista.
GRANT SELECT (id, account_id, contact_id, plan_id, name, price_cents, items, status, source, payments, sold_at, first_pay_expires_at,
              current_period_end, sold_by, cancelled_at, cancelled_by, cancel_reason, created_at, updated_at)
  ON TABLE public.booking_subscriptions TO authenticated;
GRANT ALL ON TABLE public.booking_subscriptions TO service_role;

-- ---- booking_client_packages: o pacote do mês ----------------------------------------------------------
ALTER TABLE public.booking_client_packages ADD COLUMN IF NOT EXISTS subscription_id UUID REFERENCES public.booking_subscriptions(id) ON DELETE SET NULL;
ALTER TABLE public.booking_client_packages ADD COLUMN IF NOT EXISTS period_start TIMESTAMPTZ;
ALTER TABLE public.booking_client_packages DROP CONSTRAINT IF EXISTS booking_client_packages_source_check;
ALTER TABLE public.booking_client_packages
  ADD CONSTRAINT booking_client_packages_source_check CHECK (source IN ('counter', 'pix', 'subscription'));
ALTER TABLE public.booking_client_packages DROP CONSTRAINT IF EXISTS booking_client_packages_source_money_check;
-- Mensalidade: o dinheiro está no contrato (balcão) ou em booking_subscription_payments (Asaas), nunca aqui.
ALTER TABLE public.booking_client_packages
  ADD CONSTRAINT booking_client_packages_source_money_check CHECK (
    (source = 'counter' AND public.booking_cents_sum(payments) = price_cents)
    OR (source = 'pix' AND jsonb_array_length(payments) = 0 AND asaas_payment_id IS NOT NULL AND asaas_customer_id IS NOT NULL)
    OR (source = 'subscription' AND jsonb_array_length(payments) = 0 AND period_start IS NOT NULL));
-- Cada contrato tem no máximo um pacote por período (NULLs são distintos: os pacotes comuns não conflitam).
ALTER TABLE public.booking_client_packages DROP CONSTRAINT IF EXISTS uq_booking_client_packages_period;
ALTER TABLE public.booking_client_packages
  ADD CONSTRAINT uq_booking_client_packages_period UNIQUE (subscription_id, period_start);
DROP TRIGGER IF EXISTS booking_client_packages_same_account_subscription ON public.booking_client_packages;
CREATE TRIGGER booking_client_packages_same_account_subscription BEFORE INSERT OR UPDATE OF subscription_id, account_id ON public.booking_client_packages
  FOR EACH ROW EXECUTE FUNCTION public.enforce_same_account('subscription_id', 'booking_subscriptions');
-- Colunas novas legíveis pela equipe (não são segredo).
GRANT SELECT (subscription_id, period_start) ON TABLE public.booking_client_packages TO authenticated;

-- ---- booking_subscription_payments (uma linha por mensalidade recebida) ------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_subscription_payments (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  subscription_id    UUID NOT NULL REFERENCES public.booking_subscriptions(id) ON DELETE CASCADE,
  asaas_payment_id   TEXT NOT NULL,
  cents              INTEGER NOT NULL,
  period_start       TIMESTAMPTZ,
  period_end         TIMESTAMPTZ,
  -- NULL = pagamento que chegou depois de a assinatura ser cancelada (ninguém recebeu sessões; devolva por fora).
  client_package_id  UUID REFERENCES public.booking_client_packages(id) ON DELETE SET NULL,
  paid_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT booking_subscription_payments_cents_check CHECK (cents BETWEEN 100 AND 10000000),
  CONSTRAINT booking_subscription_payments_unique UNIQUE (account_id, asaas_payment_id)
);
CREATE INDEX IF NOT EXISTS idx_booking_subscription_payments_sub ON public.booking_subscription_payments (subscription_id, paid_at DESC);
CREATE INDEX IF NOT EXISTS idx_booking_subscription_payments_day ON public.booking_subscription_payments (account_id, paid_at);
ALTER TABLE public.booking_subscription_payments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS booking_subscription_payments_select ON public.booking_subscription_payments;
CREATE POLICY booking_subscription_payments_select ON public.booking_subscription_payments FOR SELECT
  USING (public.is_account_member(account_id, 'agent'));
REVOKE ALL ON TABLE public.booking_subscription_payments FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, account_id, subscription_id, cents, period_start, period_end, client_package_id, paid_at)
  ON TABLE public.booking_subscription_payments TO authenticated;
GRANT ALL ON TABLE public.booking_subscription_payments TO service_role;

-- ---- fim de um período: um mês corrido no fuso da empresa --------------------------------------------------
-- Só as funções desta migração chamam (SECURITY DEFINER): nenhum papel recebe EXECUTE.
CREATE OR REPLACE FUNCTION public.booking_subscription_period_end(p_account_id UUID, p_start TIMESTAMPTZ)
RETURNS TIMESTAMPTZ
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT ((p_start AT TIME ZONE public.booking_account_tz(p_account_id)) + interval '1 month') AT TIME ZONE public.booking_account_tz(p_account_id)
$$;
ALTER FUNCTION public.booking_subscription_period_end(uuid, timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_subscription_period_end(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- O pacote do mês: nome, preço e sessões do contrato, vale até o fim do período (pode já nascer vencido). Idempotente por
-- (contrato, início do período): devolve NULL se o pacote deste período já existe.
CREATE OR REPLACE FUNCTION public.booking_subscription_add_period(
  p_sub public.booking_subscriptions,
  p_start TIMESTAMPTZ,
  p_end TIMESTAMPTZ
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id UUID;
BEGIN
  INSERT INTO public.booking_client_packages
    (account_id, contact_id, package_id, name, price_cents, validity_days, status, sold_at, expires_at, source, payments, paid_at,
     sold_by, subscription_id, period_start)
  VALUES
    (p_sub.account_id, p_sub.contact_id, NULL, p_sub.name, p_sub.price_cents, NULL, 'active', now(), p_end, 'subscription', '[]'::jsonb,
     now(), p_sub.sold_by, p_sub.id, p_start)
  ON CONFLICT ON CONSTRAINT uq_booking_client_packages_period DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM public.booking_package_add_items(v_id, p_sub.account_id, p_sub.price_cents, p_sub.items);
  RETURN v_id;
END;
$$;
ALTER FUNCTION public.booking_subscription_add_period(public.booking_subscriptions, timestamptz, timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_subscription_add_period(public.booking_subscriptions, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- ---- booking_subscription_sell_counter ------------------------------------------------------------------------
-- Venda no balcão (agent+). A primeira mensalidade soma exatamente o preço e entra no caixa do dia; o período 1 já fica
-- ativo. A assinatura do Asaas foi criada antes pelo servidor (nextDueDate no fim do período 1): aqui só é gravada se a
-- conexão do Asaas é a mesma em que ela foi criada. Dia do caixa conferido recusa (AG019).
-- p_row: {id, contact_id, plan_id, asaas_subscription_id, asaas_customer_id}. Nome, preço e itens vêm do plano.
CREATE OR REPLACE FUNCTION public.booking_subscription_sell_counter(
  p_account_id UUID,
  p_actor_id UUID,
  p_row JSONB,
  p_payments JSONB,
  p_expected_version INTEGER
) RETURNS public.booking_subscriptions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role    public.account_role_enum;
  v_key     TEXT;
  v_version INTEGER;
  v_plan    public.booking_subscription_plans;
  v_row     public.booking_subscriptions;
  v_pay     JSONB;
  v_day     DATE;
  v_name    TEXT;
  v_end     TIMESTAMPTZ;
BEGIN
  SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'agent') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT private.account_is_writable(p_account_id) THEN
    RAISE EXCEPTION 'read_only_account: this account is read-only (trial ended or payment overdue)' USING ERRCODE = '42501';
  END IF;

  -- Mesma trava de booking_cash_close_day: conferir o caixa e vender uma assinatura não se cruzam.
  v_day := (now() AT TIME ZONE public.booking_account_tz(p_account_id))::date;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text || ':' || v_day::text, 0));
  IF EXISTS (SELECT 1 FROM public.booking_cash_days WHERE account_id = p_account_id AND day = v_day AND reopened_at IS NULL) THEN
    RAISE EXCEPTION 'booking_cash_day_checked' USING ERRCODE = 'AG019';
  END IF;

  SELECT asaas_key_enc, version INTO v_key, v_version
    FROM public.booking_payment_settings WHERE account_id = p_account_id FOR SHARE;
  IF NOT FOUND OR v_key IS NULL OR v_version <> p_expected_version THEN
    RAISE EXCEPTION 'booking_payments_changed' USING ERRCODE = 'AG017';
  END IF;
  SELECT * INTO v_plan FROM public.booking_subscription_plans
   WHERE id = (p_row->>'plan_id')::uuid AND account_id = p_account_id AND active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'booking_subscription_unavailable' USING ERRCODE = 'AG021';
  END IF;
  -- O valor que foi para o Asaas é o do plano de agora: se o preço mudou no meio da venda, nada é vendido.
  IF v_plan.price_cents <> (p_row->>'price_cents')::integer THEN
    RAISE EXCEPTION 'booking_payments_changed' USING ERRCODE = 'AG017';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM public.contacts c
        WHERE c.id = (p_row->>'contact_id')::uuid AND c.account_id = p_account_id AND c.anonymized_at IS NULL) THEN
    RAISE EXCEPTION 'booking_subscription_unavailable' USING ERRCODE = 'AG021';
  END IF;

  IF p_payments IS NULL OR jsonb_typeof(p_payments) <> 'array' OR jsonb_array_length(p_payments) NOT BETWEEN 1 AND 8 THEN
    RAISE EXCEPTION 'booking_subscription_invalid' USING ERRCODE = 'AG015';
  END IF;
  FOR v_pay IN SELECT e FROM jsonb_array_elements(p_payments) e LOOP
    IF jsonb_typeof(v_pay) <> 'object'
       OR jsonb_typeof(v_pay->'method') IS DISTINCT FROM 'string'
       OR (v_pay->>'method') NOT IN ('cash', 'card', 'pix', 'other')
       OR jsonb_typeof(v_pay->'cents') IS DISTINCT FROM 'number'
       OR (v_pay->>'cents') !~ '^[1-9][0-9]{0,7}$' THEN
      RAISE EXCEPTION 'booking_subscription_invalid' USING ERRCODE = 'AG015';
    END IF;
  END LOOP;
  IF public.booking_cents_sum(p_payments) <> v_plan.price_cents THEN
    RAISE EXCEPTION 'booking_subscription_invalid' USING ERRCODE = 'AG015';
  END IF;

  v_end := public.booking_subscription_period_end(p_account_id, now());
  INSERT INTO public.booking_subscriptions
    (id, account_id, contact_id, plan_id, name, price_cents, items, status, source, payments, sold_at,
     asaas_subscription_id, asaas_customer_id, current_period_end, sold_by)
  VALUES
    ((p_row->>'id')::uuid, p_account_id, (p_row->>'contact_id')::uuid, v_plan.id, v_plan.name, v_plan.price_cents, v_plan.items,
     'active', 'counter', p_payments, now(), p_row->>'asaas_subscription_id', p_row->>'asaas_customer_id', v_end, p_actor_id)
  RETURNING * INTO v_row;
  PERFORM public.booking_subscription_add_period(v_row, v_row.sold_at, v_end);

  SELECT COALESCE(NULLIF(btrim(full_name), ''), email, 'Equipe') INTO v_name FROM public.profiles WHERE user_id = p_actor_id;
  INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
  VALUES (p_account_id, p_actor_id, COALESCE(v_name, 'Equipe'), 'booking.subscription_sold', 'subscription', v_row.id::text,
          jsonb_build_object('price_cents', v_row.price_cents, 'source', 'counter'));
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_subscription_sell_counter(uuid, uuid, jsonb, jsonb, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_subscription_sell_counter(uuid, uuid, jsonb, jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_subscription_sell_counter(uuid, uuid, jsonb, jsonb, integer) TO service_role;

-- ---- booking_subscription_create_pix --------------------------------------------------------------------------
-- Grava a assinatura pendente só se a conexão do Asaas é a mesma (versão) em que a assinatura foi criada e o preço do plano
-- continua o da cobrança. Nome, preço e itens vêm do plano, não do pedido.
-- p_row: {id, account_id, contact_id, plan_id, price_cents, asaas_subscription_id, asaas_customer_id, asaas_payment_id,
--         pix_payload, pix_qr, first_pay_expires_at}
CREATE OR REPLACE FUNCTION public.booking_subscription_create_pix(
  p_row JSONB,
  p_expected_version INTEGER
) RETURNS public.booking_subscriptions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account UUID := (p_row->>'account_id')::uuid;
  v_key     TEXT;
  v_version INTEGER;
  v_plan    public.booking_subscription_plans;
  v_row     public.booking_subscriptions;
BEGIN
  SELECT asaas_key_enc, version INTO v_key, v_version
    FROM public.booking_payment_settings WHERE account_id = v_account FOR SHARE;
  IF NOT FOUND OR v_key IS NULL OR v_version <> p_expected_version THEN
    RAISE EXCEPTION 'booking_payments_changed' USING ERRCODE = 'AG017';
  END IF;
  SELECT * INTO v_plan FROM public.booking_subscription_plans
   WHERE id = (p_row->>'plan_id')::uuid AND account_id = v_account AND active AND on_page;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'booking_subscription_unavailable' USING ERRCODE = 'AG021';
  END IF;
  IF v_plan.price_cents <> (p_row->>'price_cents')::integer THEN
    RAISE EXCEPTION 'booking_payments_changed' USING ERRCODE = 'AG017';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM public.contacts c
        WHERE c.id = (p_row->>'contact_id')::uuid AND c.account_id = v_account AND c.anonymized_at IS NULL) THEN
    RAISE EXCEPTION 'booking_subscription_unavailable' USING ERRCODE = 'AG021';
  END IF;
  INSERT INTO public.booking_subscriptions
    (id, account_id, contact_id, plan_id, name, price_cents, items, status, source, asaas_subscription_id, asaas_customer_id,
     asaas_payment_id, pix_payload, pix_qr, first_pay_expires_at)
  VALUES
    ((p_row->>'id')::uuid, v_account, (p_row->>'contact_id')::uuid, v_plan.id, v_plan.name, v_plan.price_cents, v_plan.items,
     'pending', 'pix', p_row->>'asaas_subscription_id', p_row->>'asaas_customer_id', p_row->>'asaas_payment_id',
     p_row->>'pix_payload', p_row->>'pix_qr', (p_row->>'first_pay_expires_at')::timestamptz)
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_subscription_create_pix(jsonb, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_subscription_create_pix(jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_subscription_create_pix(jsonb, integer) TO service_role;

-- ---- booking_subscription_record_payment ------------------------------------------------------------------------
-- Uma mensalidade paga vira o pacote do mês. Quem chama (webhook, tela do cliente, varredura) JÁ leu a cobrança no Asaas da
-- empresa e conferiu assinatura, cliente, valor e referência. Idempotente pelo id da cobrança: repetir não cria outro pacote.
--   pending            a primeira mensalidade: o período 1 começa agora.
--   active|cancel_pending  as seguintes: o período começa no fim do anterior, mesmo que o pagamento atrase (pode nascer vencido).
--   cancelled          só registra (nenhuma sessão): o dinheiro chegou depois do cancelamento e volta por fora.
CREATE OR REPLACE FUNCTION public.booking_subscription_record_payment(
  p_account_id UUID,
  p_subscription_id UUID,
  p_asaas_payment_id TEXT,
  p_cents INTEGER,
  p_due_date DATE DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sub   public.booking_subscriptions;
  v_start TIMESTAMPTZ;
  v_end   TIMESTAMPTZ;
  v_pkg   UUID;
  v_kind  TEXT;
BEGIN
  SELECT * INTO v_sub FROM public.booking_subscriptions WHERE id = p_subscription_id AND account_id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'booking_subscription_unavailable' USING ERRCODE = 'AG021';
  END IF;
  IF p_asaas_payment_id IS NULL OR char_length(p_asaas_payment_id) NOT BETWEEN 1 AND 64 OR p_cents IS DISTINCT FROM v_sub.price_cents THEN
    RAISE EXCEPTION 'booking_subscription_invalid' USING ERRCODE = 'AG015';
  END IF;
  IF EXISTS (SELECT 1 FROM public.booking_subscription_payments WHERE account_id = p_account_id AND asaas_payment_id = p_asaas_payment_id) THEN
    RETURN jsonb_build_object('outcome', 'duplicate');
  END IF;

  IF v_sub.status = 'cancelled' THEN
    INSERT INTO public.booking_subscription_payments(account_id, subscription_id, asaas_payment_id, cents)
    VALUES (p_account_id, v_sub.id, p_asaas_payment_id, p_cents);
    INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
    VALUES (p_account_id, NULL, 'Sistema', 'booking.subscription_payment_after_cancel', 'subscription', v_sub.id::text,
            jsonb_build_object('price_cents', v_sub.price_cents));
    RETURN jsonb_build_object('outcome', 'ignored');
  END IF;

  IF v_sub.status = 'pending' THEN
    IF v_sub.asaas_payment_id IS DISTINCT FROM p_asaas_payment_id THEN
      RAISE EXCEPTION 'booking_subscription_state' USING ERRCODE = 'AG023';
    END IF;
    v_start := now();
    v_kind := 'activated';
  ELSE
    -- O período começa no fim do anterior; se um mês ficou sem pagar, a cobrança paga vale o mês dela (vencimento no Asaas),
    -- e não o mês perdido: quem paga em dia nunca fica um período atrás para sempre.
    v_start := GREATEST(v_sub.current_period_end,
                        COALESCE((p_due_date::timestamp) AT TIME ZONE public.booking_account_tz(p_account_id), v_sub.current_period_end));
    v_kind := 'renewed';
  END IF;
  v_end := public.booking_subscription_period_end(p_account_id, v_start);

  v_pkg := public.booking_subscription_add_period(v_sub, v_start, v_end);
  UPDATE public.booking_subscriptions
     SET status = CASE WHEN v_sub.status = 'pending' THEN 'active' ELSE v_sub.status END,
         current_period_end = v_end
   WHERE id = v_sub.id;
  INSERT INTO public.booking_subscription_payments(account_id, subscription_id, asaas_payment_id, cents, period_start, period_end, client_package_id)
  VALUES (p_account_id, v_sub.id, p_asaas_payment_id, p_cents, v_start, v_end, v_pkg);
  RETURN jsonb_build_object('outcome', v_kind, 'package_id', v_pkg, 'period_start', v_start, 'period_end', v_end);
END;
$$;
ALTER FUNCTION public.booking_subscription_record_payment(uuid, uuid, text, integer, date) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_subscription_record_payment(uuid, uuid, text, integer, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_subscription_record_payment(uuid, uuid, text, integer, date) TO service_role;

-- ---- booking_subscription_void_pending -------------------------------------------------------------------------
-- Primeira mensalidade que não foi paga: a assinatura e a cobrança já foram apagadas no Asaas; aqui a assinatura pendente vira
-- cancelada. Sem ator (varredura): "Pix não pago no prazo". Com ator (admin cancelou uma ainda pendente): o ator e o motivo ficam.
CREATE OR REPLACE FUNCTION public.booking_subscription_void_pending(
  p_account_id UUID,
  p_id UUID,
  p_actor_id UUID DEFAULT NULL,
  p_reason TEXT DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role  public.account_role_enum;
  v_row   public.booking_subscriptions;
  v_name  TEXT;
BEGIN
  IF p_actor_id IS NOT NULL THEN
    SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
    IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'booking_subscription_invalid' USING ERRCODE = 'AG015';
    END IF;
  END IF;
  UPDATE public.booking_subscriptions
     SET status = 'cancelled', cancelled_at = now(), cancelled_by = p_actor_id,
         cancel_reason = CASE WHEN p_actor_id IS NULL THEN COALESCE(NULLIF(left(btrim(p_reason), 200), ''), 'Pix não pago no prazo') ELSE btrim(p_reason) END
   WHERE id = p_id AND account_id = p_account_id AND status = 'pending'
   RETURNING * INTO v_row;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_actor_id IS NOT NULL THEN
    SELECT COALESCE(NULLIF(btrim(full_name), ''), email, 'Equipe') INTO v_name FROM public.profiles WHERE user_id = p_actor_id;
    INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
    VALUES (p_account_id, p_actor_id, COALESCE(v_name, 'Equipe'), 'booking.subscription_cancelled', 'subscription', v_row.id::text,
            jsonb_build_object('price_cents', v_row.price_cents, 'source', v_row.source, 'was', 'pending'));
  END IF;
  RETURN true;
END;
$$;
ALTER FUNCTION public.booking_subscription_void_pending(uuid, uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_subscription_void_pending(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_subscription_void_pending(uuid, uuid, uuid, text) TO service_role;

-- ---- booking_subscription_cancel ---------------------------------------------------------------------------------
-- Cancelar uma assinatura ATIVA: pelo admin (p_actor_id, com motivo) ou pelo cliente (p_contact_id da sessão). O contrato
-- vira cancel_pending; o servidor cancela no Asaas e então chama booking_subscription_mark_cancelled. O mês já pago continua
-- valendo: o pacote do mês não é tocado. Nenhum dia do caixa é tocado (o dinheiro recebido continua recebido).
CREATE OR REPLACE FUNCTION public.booking_subscription_cancel(
  p_account_id UUID,
  p_id UUID,
  p_actor_id UUID,
  p_contact_id UUID,
  p_reason TEXT
) RETURNS public.booking_subscriptions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role  public.account_role_enum;
  v_cur   public.booking_subscriptions;
  v_row   public.booking_subscriptions;
  v_name  TEXT;
  v_why   TEXT;
BEGIN
  IF (p_actor_id IS NULL) = (p_contact_id IS NULL) THEN
    RAISE EXCEPTION 'booking_subscription_invalid' USING ERRCODE = 'AG015';
  END IF;
  IF p_actor_id IS NOT NULL THEN
    SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
    IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF NOT private.account_is_writable(p_account_id) THEN
      RAISE EXCEPTION 'read_only_account: this account is read-only (trial ended or payment overdue)' USING ERRCODE = '42501';
    END IF;
    IF p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'booking_subscription_invalid' USING ERRCODE = 'AG015';
    END IF;
    v_why := btrim(p_reason);
  ELSE
    v_why := 'Cancelada pelo cliente';
  END IF;

  SELECT * INTO v_cur FROM public.booking_subscriptions WHERE id = p_id AND account_id = p_account_id FOR UPDATE;
  IF NOT FOUND OR (p_contact_id IS NOT NULL AND v_cur.contact_id IS DISTINCT FROM p_contact_id) THEN
    RAISE EXCEPTION 'booking_subscription_unavailable' USING ERRCODE = 'AG021';
  END IF;
  IF v_cur.status <> 'active' THEN
    RAISE EXCEPTION 'booking_subscription_state' USING ERRCODE = 'AG023';
  END IF;

  UPDATE public.booking_subscriptions
     SET status = 'cancel_pending', cancelled_at = now(), cancelled_by = p_actor_id, cancel_reason = v_why, cancel_attempts = 0
   WHERE id = v_cur.id
   RETURNING * INTO v_row;

  IF p_actor_id IS NOT NULL THEN
    SELECT COALESCE(NULLIF(btrim(full_name), ''), email, 'Equipe') INTO v_name FROM public.profiles WHERE user_id = p_actor_id;
  END IF;
  INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
  VALUES (p_account_id, p_actor_id, CASE WHEN p_actor_id IS NULL THEN 'Cliente' ELSE COALESCE(v_name, 'Equipe') END,
          'booking.subscription_cancelled', 'subscription', v_row.id::text,
          jsonb_build_object('price_cents', v_row.price_cents, 'source', v_row.source, 'was', 'active', 'by', CASE WHEN p_actor_id IS NULL THEN 'client' ELSE 'staff' END));
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_subscription_cancel(uuid, uuid, uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_subscription_cancel(uuid, uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_subscription_cancel(uuid, uuid, uuid, uuid, text) TO service_role;

-- ---- booking_subscription_mark_cancelled -------------------------------------------------------------------------
-- O Asaas confirmou o cancelamento (ou a assinatura já não existia lá): cancel_pending -> cancelled, uma vez.
CREATE OR REPLACE FUNCTION public.booking_subscription_mark_cancelled(p_account_id UUID, p_id UUID) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.booking_subscriptions SET status = 'cancelled'
   WHERE id = p_id AND account_id = p_account_id AND status = 'cancel_pending';
  RETURN FOUND;
END;
$$;
ALTER FUNCTION public.booking_subscription_mark_cancelled(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_subscription_mark_cancelled(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_subscription_mark_cancelled(uuid, uuid) TO service_role;

-- ---- booking_subscription_cancel_failed --------------------------------------------------------------------------
-- O Asaas falhou ao cancelar: conta a tentativa (a varredura tenta de novo até 24 vezes) e devolve quantas já foram.
CREATE OR REPLACE FUNCTION public.booking_subscription_cancel_failed(p_account_id UUID, p_id UUID) RETURNS INTEGER
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE public.booking_subscriptions SET cancel_attempts = cancel_attempts + 1
   WHERE id = p_id AND account_id = p_account_id AND status = 'cancel_pending'
  RETURNING cancel_attempts
$$;
ALTER FUNCTION public.booking_subscription_cancel_failed(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_subscription_cancel_failed(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_subscription_cancel_failed(uuid, uuid) TO service_role;

-- ---- booking_subscriptions_to_settle ------------------------------------------------------------------------------
-- A varredura de cada minuto:
--   expired       primeira mensalidade pendente cujo prazo acabou (lê no Asaas; se pagou vira ativa; senão apaga tudo e cancela)
--   cancel_retry  cancelamento que o Asaas ainda não confirmou (até 24 tentativas, uma por minuto no mínimo)
--   reconcile     ativa cujo período pago já acabou e ainda não tem o do mês seguinte: pergunta ao Asaas (no máximo uma vez por
--                 hora por contrato, e só até 60 dias depois do fim do período, para não consultar abandonadas para sempre)
CREATE OR REPLACE FUNCTION public.booking_subscriptions_to_settle(p_limit INTEGER DEFAULT 50)
RETURNS TABLE (id UUID, account_id UUID, reason TEXT)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.id, s.account_id,
         CASE WHEN s.status = 'pending' THEN 'expired'
              WHEN s.status = 'cancel_pending' THEN 'cancel_retry'
              ELSE 'reconcile' END
    FROM public.booking_subscriptions s
   WHERE (s.status = 'pending' AND s.first_pay_expires_at <= now())
      OR (s.status = 'cancel_pending' AND s.cancel_attempts < 24 AND s.updated_at <= now() - interval '1 minute')
      OR (s.status = 'active' AND s.current_period_end <= now() AND s.current_period_end > now() - interval '60 days'
          AND (s.last_checked_at IS NULL OR s.last_checked_at <= now() - interval '1 hour'))
   ORDER BY s.updated_at
   LIMIT GREATEST(1, LEAST(p_limit, 200))
$$;
ALTER FUNCTION public.booking_subscriptions_to_settle(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_subscriptions_to_settle(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_subscriptions_to_settle(integer) TO service_role;

-- ---- booking_payments_change: trocar/desconectar o Asaas com assinatura viva ------------------------------------------
-- Uma assinatura continua sendo cobrada na conta Asaas antiga e o webhook novo não a reconhece: recusa (AG017) enquanto houver
-- contrato pendente, ativo ou cancelando. Cancele as assinaturas antes.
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
     ) OR (p_check_open AND EXISTS (
       SELECT 1 FROM public.booking_subscriptions su
        WHERE su.account_id = p_account_id AND su.status IN ('pending', 'active', 'cancel_pending')
     )) THEN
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

-- ---- cash register: subscriptions ------------------------------------------------------------------------------------------
-- A primeira mensalidade vendida no balcão entra nas formas de pagamento ("Recebido no balcão" e a gaveta) e é listada como
-- subscriptions_counter_*; as mensalidades recebidas pelo Asaas vão para subscriptions_pix_* junto dos sinais (não somam no balcão).
-- Igual à 120, mais as linhas das assinaturas.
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
  v_sc     RECORD;
  v_sp     RECORD;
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
                     AND cp.sold_at >= v_from AND cp.sold_at < v_to
                  UNION ALL
                  -- A assinatura cancelada depois continua recebida: o mês pago vale, o dinheiro não volta sozinho.
                  SELECT p->>'method', (p->>'cents')::bigint
                    FROM public.booking_subscriptions s, jsonb_array_elements(s.payments) p
                   WHERE s.account_id = p_account_id AND s.source = 'counter'
                     AND s.sold_at >= v_from AND s.sold_at < v_to) x
           GROUP BY 1) m;

  SELECT count(*) AS n, COALESCE(sum(price_cents), 0) AS cents INTO v_pc
    FROM public.booking_client_packages
   WHERE account_id = p_account_id AND source = 'counter' AND status <> 'cancelled' AND sold_at >= v_from AND sold_at < v_to;
  SELECT count(*) AS n, COALESCE(sum(price_cents), 0) AS cents INTO v_pp
    FROM public.booking_client_packages
   WHERE account_id = p_account_id AND source = 'pix' AND status = 'active' AND paid_at >= v_from AND paid_at < v_to;
  SELECT count(*) AS n, COALESCE(sum(price_cents), 0) AS cents INTO v_sc
    FROM public.booking_subscriptions
   WHERE account_id = p_account_id AND source = 'counter' AND sold_at >= v_from AND sold_at < v_to;
  SELECT count(*) AS n, COALESCE(sum(cents), 0) AS cents INTO v_sp
    FROM public.booking_subscription_payments
   WHERE account_id = p_account_id AND client_package_id IS NOT NULL AND paid_at >= v_from AND paid_at < v_to;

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
    'subscriptions_counter_count', v_sc.n,
    'subscriptions_counter_cents', v_sc.cents,
    'subscriptions_pix_count', v_sp.n,
    'subscriptions_pix_cents', v_sp.cents,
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

  -- Cash received in the day: the bills closed, the package sales and the first subscription payments paid in cash at the counter.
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
             AND p->>'method' = 'cash'
          UNION ALL
          SELECT (p->>'cents')::bigint
            FROM public.booking_subscriptions s, jsonb_array_elements(s.payments) p
           WHERE s.account_id = p_account_id AND s.source = 'counter'
             AND s.sold_at >= p_day::timestamp AT TIME ZONE v_tz AND s.sold_at < (p_day + 1)::timestamp AT TIME ZONE v_tz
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

COMMIT;
