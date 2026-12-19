-- ============================================================
-- 120 — Hora marcada, parte 4a: pacotes de sessões
-- (spec docs/superpowers/specs/2026-12-02-agenda-pacotes-e-assinatura.md). Depende da 117 e da 119.
--
--   * booking_packages: o catálogo da empresa (nome, preço, itens {serviço, qtd}, validade em dias, na página, ativo).
--   * booking_client_packages: o pacote vendido (nome e preço congelados). Balcão (source = counter, já ativo) ou Pix
--     online (source = pix, pending até o Asaas da empresa confirmar o pagamento; cobrança que vence é cancelada).
--   * booking_client_package_items: as sessões de cada serviço (used <= qty por CHECK) e o valor congelado de cada
--     sessão (preço do pacote repartido na proporção preço x quantidade, centavos para baixo).
--   * booking_package_uses: uma linha por sessão usada num fechamento. booking_reopen_closing devolve a sessão.
--   * booking_closings.package_cents: soma do valor das sessões usadas; o gatilho da comissão (119) soma à base.
--   * booking_close_appointment passa a aceitar p_package_item_ids (a sessão a usar), com trava na linha do item.
--   * Caixa: a venda no balcão entra por forma de pagamento (e na conferência da gaveta); a venda por Pix online
--     aparece junto dos sinais e não soma no balcão. Dia conferido bloqueia a venda e o cancelamento (AG019).
--   * booking_deposits_to_settle não cancela mais o agendamento coberto por pacote (ele não paga sinal).
--
-- Regra 076: REVOKE ALL e depois GRANT estreito; toda função com SET search_path. O ator vem sempre da sessão, no servidor.
-- Códigos novos: AG021 pacote ou cliente indisponível (inexistente, inativo, vencido, cancelado, de outro cliente,
-- serviço não coberto), AG022 sem sessões, AG023 situação do pacote mudou, AG024 a conta que usa sessão cobra o serviço
-- coberto (ou não marca a linha da sessão), AG025 sinal já pago neste atendimento: a sessão não pode ser usada.
-- Valores inválidos reaproveitam AG015.
-- Rollback: supabase/rollback/120_rollback.sql
-- ============================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ---- booking_packages (catálogo) ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_packages (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  price_cents    INTEGER NOT NULL,
  -- NULL = não vence.
  validity_days  INTEGER,
  -- [{service_id, qty}], de 1 a 10 itens.
  items          JSONB NOT NULL,
  on_page        BOOLEAN NOT NULL DEFAULT false,
  active         BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT booking_packages_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT booking_packages_price_check CHECK (price_cents BETWEEN 100 AND 10000000),
  CONSTRAINT booking_packages_validity_check CHECK (validity_days IS NULL OR validity_days BETWEEN 1 AND 3650),
  CONSTRAINT booking_packages_items_check CHECK (
    CASE WHEN jsonb_typeof(items) = 'array' THEN jsonb_array_length(items) BETWEEN 1 AND 10 ELSE false END)
);
CREATE INDEX IF NOT EXISTS idx_booking_packages_account ON public.booking_packages (account_id, active);

DROP TRIGGER IF EXISTS set_updated_at ON public.booking_packages;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.booking_packages
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Cada item: objeto {service_id (uuid de serviço DESTA conta), qty (1 a 100)}, sem serviço repetido.
CREATE OR REPLACE FUNCTION public.booking_packages_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_item JSONB;
  v_ids  UUID[] := '{}';
  v_id   UUID;
BEGIN
  FOR v_item IN SELECT e FROM jsonb_array_elements(NEW.items) e LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR jsonb_typeof(v_item->'service_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_item->'qty') IS DISTINCT FROM 'number'
       OR (v_item->>'service_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR (v_item->>'qty') !~ '^[1-9][0-9]{0,2}$'
       OR (v_item->>'qty')::int > 100 THEN
      RAISE EXCEPTION 'booking_package_items_invalid' USING ERRCODE = '23514';
    END IF;
    v_id := (v_item->>'service_id')::uuid;
    IF v_id = ANY (v_ids) THEN
      RAISE EXCEPTION 'booking_package_items_invalid' USING ERRCODE = '23514';
    END IF;
    v_ids := v_ids || v_id;
    IF NOT EXISTS (SELECT 1 FROM public.agenda_services s WHERE s.id = v_id AND s.account_id = NEW.account_id) THEN
      RAISE EXCEPTION 'booking_package_wrong_account' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.booking_packages_check() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS booking_packages_check ON public.booking_packages;
CREATE TRIGGER booking_packages_check BEFORE INSERT OR UPDATE OF items, account_id ON public.booking_packages
  FOR EACH ROW EXECUTE FUNCTION public.booking_packages_check();

ALTER TABLE public.booking_packages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS booking_packages_select ON public.booking_packages;
CREATE POLICY booking_packages_select ON public.booking_packages FOR SELECT
  USING (public.is_account_member(account_id, 'agent'));
REVOKE ALL ON TABLE public.booking_packages FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.booking_packages TO authenticated;
GRANT ALL ON TABLE public.booking_packages TO service_role;

-- ---- booking_client_packages (o pacote vendido) -------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_client_packages (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id        UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  package_id        UUID REFERENCES public.booking_packages(id) ON DELETE SET NULL,
  -- Congelados na venda: mudar o catálogo depois não muda o que o cliente comprou.
  name              TEXT NOT NULL,
  price_cents       INTEGER NOT NULL,
  validity_days     INTEGER,
  status            TEXT NOT NULL DEFAULT 'active',
  sold_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Só existe com o pacote ativo e validade; vencer é calculado na leitura (expires_at < now()).
  expires_at        TIMESTAMPTZ,
  source            TEXT NOT NULL,
  -- [{method: cash|card|pix|other, cents}] do balcão; vazio no Pix online.
  payments          JSONB NOT NULL DEFAULT '[]'::jsonb,
  asaas_payment_id  TEXT,
  asaas_customer_id TEXT,
  pix_payload       TEXT,
  pix_qr            TEXT,
  pay_expires_at    TIMESTAMPTZ,
  paid_at           TIMESTAMPTZ,
  -- Última leitura no Asaas pela tela do cliente (no máximo uma a cada 8 s).
  last_checked_at   TIMESTAMPTZ,
  sold_by           UUID,
  cancelled_at      TIMESTAMPTZ,
  cancelled_by      UUID,
  cancel_reason     TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT booking_client_packages_status_check CHECK (status IN ('pending', 'active', 'cancelled')),
  CONSTRAINT booking_client_packages_source_check CHECK (source IN ('counter', 'pix')),
  CONSTRAINT booking_client_packages_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT booking_client_packages_price_check CHECK (price_cents BETWEEN 100 AND 10000000),
  CONSTRAINT booking_client_packages_validity_check CHECK (validity_days IS NULL OR validity_days BETWEEN 1 AND 3650),
  CONSTRAINT booking_client_packages_payments_check CHECK (
    CASE WHEN jsonb_typeof(payments) = 'array' THEN jsonb_array_length(payments) <= 8 ELSE false END),
  -- Balcão: as formas de pagamento somam exatamente o preço. Pix online: nada no balcão, e a cobrança tem de existir.
  CONSTRAINT booking_client_packages_source_money_check CHECK (
    (source = 'counter' AND public.booking_cents_sum(payments) = price_cents)
    OR (source = 'pix' AND jsonb_array_length(payments) = 0 AND asaas_payment_id IS NOT NULL AND asaas_customer_id IS NOT NULL)),
  CONSTRAINT booking_client_packages_pending_check CHECK (status <> 'pending' OR (source = 'pix' AND paid_at IS NULL AND pay_expires_at IS NOT NULL)),
  CONSTRAINT booking_client_packages_active_check CHECK (status <> 'active' OR paid_at IS NOT NULL),
  CONSTRAINT booking_client_packages_cancel_check CHECK (
    (status = 'cancelled') = (cancelled_at IS NOT NULL) AND (status <> 'cancelled' OR cancel_reason IS NOT NULL)),
  CONSTRAINT booking_client_packages_reason_check CHECK (cancel_reason IS NULL OR char_length(cancel_reason) <= 200),
  CONSTRAINT booking_client_packages_qr_check CHECK (
    (pix_payload IS NULL OR length(pix_payload) <= 2000) AND (pix_qr IS NULL OR length(pix_qr) <= 200000))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_client_packages_payment ON public.booking_client_packages (account_id, asaas_payment_id)
  WHERE asaas_payment_id IS NOT NULL;
-- Um Pix em aberto por (cliente, pacote): clicar de novo devolve o mesmo QR.
CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_client_packages_pending ON public.booking_client_packages (account_id, contact_id, package_id)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_booking_client_packages_contact ON public.booking_client_packages (account_id, contact_id, status);
CREATE INDEX IF NOT EXISTS idx_booking_client_packages_sold ON public.booking_client_packages (account_id, sold_at DESC);
CREATE INDEX IF NOT EXISTS idx_booking_client_packages_pending_exp ON public.booking_client_packages (pay_expires_at) WHERE status = 'pending';

DROP TRIGGER IF EXISTS set_updated_at ON public.booking_client_packages;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.booking_client_packages
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
DROP TRIGGER IF EXISTS booking_client_packages_same_account_contact ON public.booking_client_packages;
CREATE TRIGGER booking_client_packages_same_account_contact BEFORE INSERT OR UPDATE OF contact_id, account_id ON public.booking_client_packages
  FOR EACH ROW EXECUTE FUNCTION public.enforce_same_account('contact_id', 'contacts');
DROP TRIGGER IF EXISTS booking_client_packages_same_account_package ON public.booking_client_packages;
CREATE TRIGGER booking_client_packages_same_account_package BEFORE INSERT OR UPDATE OF package_id, account_id ON public.booking_client_packages
  FOR EACH ROW EXECUTE FUNCTION public.enforce_same_account('package_id', 'booking_packages');

ALTER TABLE public.booking_client_packages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS booking_client_packages_select ON public.booking_client_packages;
CREATE POLICY booking_client_packages_select ON public.booking_client_packages FOR SELECT
  USING (public.is_account_member(account_id, 'agent'));
REVOKE ALL ON TABLE public.booking_client_packages FROM PUBLIC, anon, authenticated;
-- Sem pix_payload / pix_qr / ids do Asaas / last_checked_at: quem paga o Pix é o cliente, não a equipe.
-- Coluna nova só é legível pelo app se entrar nesta lista.
GRANT SELECT (id, account_id, contact_id, package_id, name, price_cents, validity_days, status, sold_at, expires_at, source,
              payments, pay_expires_at, paid_at, sold_by, cancelled_at, cancelled_by, cancel_reason, created_at, updated_at)
  ON TABLE public.booking_client_packages TO authenticated;
GRANT ALL ON TABLE public.booking_client_packages TO service_role;

-- ---- booking_client_package_items (as sessões) ---------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_client_package_items (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_package_id    UUID NOT NULL REFERENCES public.booking_client_packages(id) ON DELETE CASCADE,
  account_id           UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  service_id           UUID NOT NULL,
  qty                  INTEGER NOT NULL,
  used                 INTEGER NOT NULL DEFAULT 0,
  -- Valor de uma sessão, congelado na venda: base da comissão quando a sessão é usada.
  session_value_cents  INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT booking_client_package_items_qty_check CHECK (qty BETWEEN 1 AND 100),
  CONSTRAINT booking_client_package_items_used_check CHECK (used >= 0 AND used <= qty),
  CONSTRAINT booking_client_package_items_value_check CHECK (session_value_cents >= 0),
  CONSTRAINT booking_client_package_items_unique UNIQUE (client_package_id, service_id),
  CONSTRAINT booking_client_package_items_service_fk FOREIGN KEY (service_id, account_id) REFERENCES public.agenda_services(id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_booking_client_package_items_account ON public.booking_client_package_items (account_id, service_id);

-- O item é da mesma conta que o pacote vendido (a rede de proteção; as funções já gravam certo).
CREATE OR REPLACE FUNCTION public.booking_client_package_items_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.booking_client_packages p WHERE p.id = NEW.client_package_id AND p.account_id = NEW.account_id) THEN
    RAISE EXCEPTION 'booking_package_wrong_account' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.booking_client_package_items_check() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS booking_client_package_items_check ON public.booking_client_package_items;
CREATE TRIGGER booking_client_package_items_check BEFORE INSERT ON public.booking_client_package_items
  FOR EACH ROW EXECUTE FUNCTION public.booking_client_package_items_check();

ALTER TABLE public.booking_client_package_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS booking_client_package_items_select ON public.booking_client_package_items;
CREATE POLICY booking_client_package_items_select ON public.booking_client_package_items FOR SELECT
  USING (public.is_account_member(account_id, 'agent'));
REVOKE ALL ON TABLE public.booking_client_package_items FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.booking_client_package_items TO authenticated;
GRANT ALL ON TABLE public.booking_client_package_items TO service_role;

-- ---- booking_closings.package_cents --------------------------------------------------------------
ALTER TABLE public.booking_closings
  ADD COLUMN IF NOT EXISTS package_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.booking_closings DROP CONSTRAINT IF EXISTS booking_closings_package_check;
ALTER TABLE public.booking_closings
  ADD CONSTRAINT booking_closings_package_check CHECK (package_cents >= 0);
-- A coluna é legível (não é segredo); as de comissão continuam fechadas (119).
GRANT SELECT (package_cents) ON TABLE public.booking_closings TO authenticated;

-- ---- booking_package_uses --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_package_uses (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  closing_id  UUID NOT NULL REFERENCES public.booking_closings(id) ON DELETE CASCADE,
  item_id     UUID NOT NULL REFERENCES public.booking_client_package_items(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT booking_package_uses_unique UNIQUE (closing_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_booking_package_uses_item ON public.booking_package_uses (item_id);
ALTER TABLE public.booking_package_uses ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS booking_package_uses_select ON public.booking_package_uses;
CREATE POLICY booking_package_uses_select ON public.booking_package_uses FOR SELECT
  USING (public.is_account_member(account_id, 'agent'));
REVOKE ALL ON TABLE public.booking_package_uses FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.booking_package_uses TO authenticated;
GRANT ALL ON TABLE public.booking_package_uses TO service_role;

-- ---- valor de uma sessão -----------------------------------------------------------------------------
-- O preço do pacote é repartido entre os itens na proporção (preço do serviço x quantidade) e dividido pela
-- quantidade do item: valor da sessão = floor(preço do pacote x preço do serviço / soma(preço x quantidade)).
-- Em centavos, para baixo (a soma das sessões nunca passa do preço). Serviço sem preço vale 0; se NENHUM tem preço,
-- reparte igual por sessão: floor(preço do pacote / soma das quantidades).
CREATE OR REPLACE FUNCTION public.booking_package_session_values(p_account_id UUID, p_price_cents INTEGER, p_items JSONB)
RETURNS TABLE (service_id UUID, qty INTEGER, session_value_cents INTEGER)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH it AS (
    SELECT (e->>'service_id')::uuid AS service_id, (e->>'qty')::int AS qty, COALESCE(s.price_cents, 0)::bigint AS price
      FROM jsonb_array_elements(p_items) e
      JOIN public.agenda_services s ON s.id = (e->>'service_id')::uuid AND s.account_id = p_account_id
  ), tot AS (
    SELECT sum(price * qty) AS w_price, sum(qty) AS w_qty FROM it
  )
  SELECT it.service_id, it.qty,
         CASE WHEN tot.w_price > 0 THEN floor(p_price_cents::numeric * it.price / tot.w_price)::integer
              ELSE floor(p_price_cents::numeric / tot.w_qty)::integer END
    FROM it CROSS JOIN tot
$$;
ALTER FUNCTION public.booking_package_session_values(uuid, integer, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_package_session_values(uuid, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_package_session_values(uuid, integer, jsonb) TO service_role;

-- Só as funções desta migração chamam (SECURITY DEFINER): nenhum papel recebe EXECUTE.
CREATE OR REPLACE FUNCTION public.booking_package_add_items(p_client_package_id UUID, p_account_id UUID, p_price_cents INTEGER, p_items JSONB)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  INSERT INTO public.booking_client_package_items(client_package_id, account_id, service_id, qty, session_value_cents)
  SELECT p_client_package_id, p_account_id, v.service_id, v.qty, v.session_value_cents
    FROM public.booking_package_session_values(p_account_id, p_price_cents, p_items) v
$$;
ALTER FUNCTION public.booking_package_add_items(uuid, uuid, integer, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_package_add_items(uuid, uuid, integer, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ---- booking_package_sell_counter ---------------------------------------------------------------------
-- Venda no balcão (agent+). A forma de pagamento soma exatamente o preço. Dia do caixa conferido recusa (AG019).
CREATE OR REPLACE FUNCTION public.booking_package_sell_counter(
  p_account_id UUID,
  p_actor_id UUID,
  p_contact_id UUID,
  p_package_id UUID,
  p_payments JSONB
) RETURNS public.booking_client_packages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role  public.account_role_enum;
  v_pkg   public.booking_packages;
  v_row   public.booking_client_packages;
  v_pay   JSONB;
  v_day   DATE;
  v_name  TEXT;
BEGIN
  SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'agent') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT private.account_is_writable(p_account_id) THEN
    RAISE EXCEPTION 'read_only_account: this account is read-only (trial ended or payment overdue)' USING ERRCODE = '42501';
  END IF;

  -- Mesma trava de booking_cash_close_day: conferir o caixa e vender um pacote não se cruzam.
  v_day := (now() AT TIME ZONE public.booking_account_tz(p_account_id))::date;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text || ':' || v_day::text, 0));
  IF EXISTS (SELECT 1 FROM public.booking_cash_days WHERE account_id = p_account_id AND day = v_day AND reopened_at IS NULL) THEN
    RAISE EXCEPTION 'booking_cash_day_checked' USING ERRCODE = 'AG019';
  END IF;

  SELECT * INTO v_pkg FROM public.booking_packages WHERE id = p_package_id AND account_id = p_account_id AND active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'booking_package_unavailable' USING ERRCODE = 'AG021';
  END IF;
  IF p_contact_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.contacts c WHERE c.id = p_contact_id AND c.account_id = p_account_id AND c.anonymized_at IS NULL) THEN
    RAISE EXCEPTION 'booking_package_unavailable' USING ERRCODE = 'AG021';
  END IF;

  IF p_payments IS NULL OR jsonb_typeof(p_payments) <> 'array' OR jsonb_array_length(p_payments) NOT BETWEEN 1 AND 8 THEN
    RAISE EXCEPTION 'booking_package_invalid' USING ERRCODE = 'AG015';
  END IF;
  FOR v_pay IN SELECT e FROM jsonb_array_elements(p_payments) e LOOP
    IF jsonb_typeof(v_pay) <> 'object'
       OR jsonb_typeof(v_pay->'method') IS DISTINCT FROM 'string'
       OR (v_pay->>'method') NOT IN ('cash', 'card', 'pix', 'other')
       OR jsonb_typeof(v_pay->'cents') IS DISTINCT FROM 'number'
       OR (v_pay->>'cents') !~ '^[1-9][0-9]{0,7}$' THEN
      RAISE EXCEPTION 'booking_package_invalid' USING ERRCODE = 'AG015';
    END IF;
  END LOOP;
  IF public.booking_cents_sum(p_payments) <> v_pkg.price_cents THEN
    RAISE EXCEPTION 'booking_package_invalid' USING ERRCODE = 'AG015';
  END IF;

  INSERT INTO public.booking_client_packages
    (account_id, contact_id, package_id, name, price_cents, validity_days, status, sold_at, expires_at, source, payments, paid_at, sold_by)
  VALUES
    (p_account_id, p_contact_id, v_pkg.id, v_pkg.name, v_pkg.price_cents, v_pkg.validity_days, 'active', now(),
     CASE WHEN v_pkg.validity_days IS NULL THEN NULL ELSE now() + v_pkg.validity_days * interval '1 day' END,
     'counter', p_payments, now(), p_actor_id)
  RETURNING * INTO v_row;
  PERFORM public.booking_package_add_items(v_row.id, p_account_id, v_pkg.price_cents, v_pkg.items);

  SELECT COALESCE(NULLIF(btrim(full_name), ''), email, 'Equipe') INTO v_name FROM public.profiles WHERE user_id = p_actor_id;
  INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
  VALUES (p_account_id, p_actor_id, COALESCE(v_name, 'Equipe'), 'booking.package_sold', 'client_package', v_row.id::text,
          jsonb_build_object('price_cents', v_row.price_cents, 'source', 'counter'));
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_package_sell_counter(uuid, uuid, uuid, uuid, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_package_sell_counter(uuid, uuid, uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_package_sell_counter(uuid, uuid, uuid, uuid, jsonb) TO service_role;

-- ---- booking_package_create_pix -----------------------------------------------------------------------
-- Grava o pacote pendente só se a conexão do Asaas é a mesma (versão) em que a cobrança foi criada e o preço do
-- catálogo continua o da cobrança. Nome, preço e itens vêm do catálogo, não do pedido.
CREATE OR REPLACE FUNCTION public.booking_package_create_pix(
  p_row JSONB,
  p_expected_version INTEGER
) RETURNS public.booking_client_packages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account UUID := (p_row->>'account_id')::uuid;
  v_key     TEXT;
  v_version INTEGER;
  v_pkg     public.booking_packages;
  v_row     public.booking_client_packages;
BEGIN
  SELECT asaas_key_enc, version INTO v_key, v_version
    FROM public.booking_payment_settings WHERE account_id = v_account FOR SHARE;
  IF NOT FOUND OR v_key IS NULL OR v_version <> p_expected_version THEN
    RAISE EXCEPTION 'booking_payments_changed' USING ERRCODE = 'AG017';
  END IF;
  SELECT * INTO v_pkg FROM public.booking_packages
   WHERE id = (p_row->>'package_id')::uuid AND account_id = v_account AND active AND on_page;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'booking_package_unavailable' USING ERRCODE = 'AG021';
  END IF;
  IF v_pkg.price_cents <> (p_row->>'price_cents')::integer THEN
    RAISE EXCEPTION 'booking_payments_changed' USING ERRCODE = 'AG017';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM public.contacts c
        WHERE c.id = (p_row->>'contact_id')::uuid AND c.account_id = v_account AND c.anonymized_at IS NULL) THEN
    RAISE EXCEPTION 'booking_package_unavailable' USING ERRCODE = 'AG021';
  END IF;
  INSERT INTO public.booking_client_packages
    (id, account_id, contact_id, package_id, name, price_cents, validity_days, status, source, asaas_payment_id, asaas_customer_id,
     pix_payload, pix_qr, pay_expires_at)
  VALUES
    ((p_row->>'id')::uuid, v_account, (p_row->>'contact_id')::uuid, v_pkg.id, v_pkg.name, v_pkg.price_cents, v_pkg.validity_days,
     'pending', 'pix', p_row->>'asaas_payment_id', p_row->>'asaas_customer_id', p_row->>'pix_payload', p_row->>'pix_qr',
     (p_row->>'pay_expires_at')::timestamptz)
  RETURNING * INTO v_row;
  PERFORM public.booking_package_add_items(v_row.id, v_account, v_pkg.price_cents, v_pkg.items);
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_package_create_pix(jsonb, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_package_create_pix(jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_package_create_pix(jsonb, integer) TO service_role;

-- ---- booking_package_mark_paid ---------------------------------------------------------------------------
-- pending -> active (uma vez: o UPDATE condicional decide quem ganha). Quem chama (webhook, tela do cliente, varredura)
-- JÁ leu a cobrança no Asaas da empresa e conferiu id, cliente, valor e referência. A validade conta do pagamento.
CREATE OR REPLACE FUNCTION public.booking_package_mark_paid(p_account_id UUID, p_id UUID) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.booking_client_packages
     SET status = 'active', paid_at = now(), sold_at = now(),
         expires_at = CASE WHEN validity_days IS NULL THEN NULL ELSE now() + validity_days * interval '1 day' END
   WHERE id = p_id AND account_id = p_account_id AND status = 'pending';
  RETURN FOUND;
END;
$$;
ALTER FUNCTION public.booking_package_mark_paid(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_package_mark_paid(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_package_mark_paid(uuid, uuid) TO service_role;

-- ---- booking_package_void_pending --------------------------------------------------------------------------
-- Pix que não foi pago: a cobrança já foi apagada no Asaas; aqui o pacote pendente vira cancelado. Sem ator (varredura): o
-- motivo é "Pix não pago no prazo". Com ator (um administrador cancelou um Pix ainda pendente): o ator e o MOTIVO DELE ficam
-- gravados e a auditoria registra, como no cancelamento de um pacote ativo.
CREATE OR REPLACE FUNCTION public.booking_package_void_pending(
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
  v_row   public.booking_client_packages;
  v_name  TEXT;
BEGIN
  IF p_actor_id IS NOT NULL THEN
    SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
    IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'booking_package_invalid' USING ERRCODE = 'AG015';
    END IF;
  END IF;
  UPDATE public.booking_client_packages
     SET status = 'cancelled', cancelled_at = now(), cancelled_by = p_actor_id,
         cancel_reason = CASE WHEN p_actor_id IS NULL THEN 'Pix não pago no prazo' ELSE btrim(p_reason) END
   WHERE id = p_id AND account_id = p_account_id AND status = 'pending'
   RETURNING * INTO v_row;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_actor_id IS NOT NULL THEN
    SELECT COALESCE(NULLIF(btrim(full_name), ''), email, 'Equipe') INTO v_name FROM public.profiles WHERE user_id = p_actor_id;
    INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
    VALUES (p_account_id, p_actor_id, COALESCE(v_name, 'Equipe'), 'booking.package_cancelled', 'client_package', v_row.id::text,
            jsonb_build_object('price_cents', v_row.price_cents, 'source', v_row.source, 'was', 'pending'));
  END IF;
  RETURN true;
END;
$$;
ALTER FUNCTION public.booking_package_void_pending(uuid, uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_package_void_pending(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_package_void_pending(uuid, uuid, uuid, text) TO service_role;

-- ---- booking_package_cancel ---------------------------------------------------------------------------------
-- Cancelar um pacote vendido (admin+), com motivo. O dinheiro volta por fora. As sessões que sobraram deixam de valer
-- (o uso exige status 'active'). Pacote de balcão de um dia do caixa já conferido: AG019 (reabra o dia antes).
CREATE OR REPLACE FUNCTION public.booking_package_cancel(
  p_account_id UUID,
  p_actor_id UUID,
  p_id UUID,
  p_reason TEXT
) RETURNS public.booking_client_packages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role  public.account_role_enum;
  v_cur   public.booking_client_packages;
  v_row   public.booking_client_packages;
  v_day   DATE;
  v_name  TEXT;
  v_sold  TIMESTAMPTZ;
BEGIN
  SELECT account_role INTO v_role FROM public.profiles WHERE user_id = p_actor_id AND account_id = p_account_id;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT private.account_is_writable(p_account_id) THEN
    RAISE EXCEPTION 'read_only_account: this account is read-only (trial ended or payment overdue)' USING ERRCODE = '42501';
  END IF;
  IF p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'booking_package_invalid' USING ERRCODE = 'AG015';
  END IF;

  -- Lock order = the closing's: the cash-day advisory lock FIRST, the row after. sold_at is read unlocked to know which day
  -- to lock, and checked again once the row is locked.
  SELECT * INTO v_cur FROM public.booking_client_packages WHERE id = p_id AND account_id = p_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'booking_package_unavailable' USING ERRCODE = 'AG021';
  END IF;
  v_sold := v_cur.sold_at;
  IF v_cur.source = 'counter' THEN
    v_day := (v_cur.sold_at AT TIME ZONE public.booking_account_tz(p_account_id))::date;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text || ':' || v_day::text, 0));
    IF EXISTS (SELECT 1 FROM public.booking_cash_days WHERE account_id = p_account_id AND day = v_day AND reopened_at IS NULL) THEN
      RAISE EXCEPTION 'booking_cash_day_checked' USING ERRCODE = 'AG019';
    END IF;
  END IF;
  SELECT * INTO v_cur FROM public.booking_client_packages WHERE id = p_id AND account_id = p_account_id FOR UPDATE;
  IF NOT FOUND OR v_cur.sold_at IS DISTINCT FROM v_sold THEN
    RAISE EXCEPTION 'booking_package_state' USING ERRCODE = 'AG023';
  END IF;
  IF v_cur.status NOT IN ('pending', 'active') THEN
    RAISE EXCEPTION 'booking_package_state' USING ERRCODE = 'AG023';
  END IF;

  UPDATE public.booking_client_packages
     SET status = 'cancelled', cancelled_at = now(), cancelled_by = p_actor_id, cancel_reason = btrim(p_reason)
   WHERE id = v_cur.id
   RETURNING * INTO v_row;

  SELECT COALESCE(NULLIF(btrim(full_name), ''), email, 'Equipe') INTO v_name FROM public.profiles WHERE user_id = p_actor_id;
  INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
  VALUES (p_account_id, p_actor_id, COALESCE(v_name, 'Equipe'), 'booking.package_cancelled', 'client_package', v_row.id::text,
          jsonb_build_object('price_cents', v_row.price_cents, 'source', v_row.source, 'was', v_cur.status));
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_package_cancel(uuid, uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_package_cancel(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_package_cancel(uuid, uuid, uuid, text) TO service_role;

-- ---- booking_contact_package_items ---------------------------------------------------------------------------
-- As sessões que este cliente pode usar neste serviço agora: pacote ativo, dentro da validade, com sessão sobrando.
-- A primeira linha é a que vence primeiro (sem validade por último).
CREATE OR REPLACE FUNCTION public.booking_contact_package_items(p_account_id UUID, p_contact_id UUID, p_service_id UUID)
RETURNS TABLE (item_id UUID, client_package_id UUID, package_name TEXT, qty INTEGER, used INTEGER, remaining INTEGER, expires_at TIMESTAMPTZ, session_value_cents INTEGER)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.id, cp.id, cp.name, i.qty, i.used, i.qty - i.used, cp.expires_at, i.session_value_cents
    FROM public.booking_client_package_items i
    JOIN public.booking_client_packages cp ON cp.id = i.client_package_id AND cp.account_id = i.account_id
   WHERE i.account_id = p_account_id AND cp.contact_id = p_contact_id AND i.service_id = p_service_id
     AND p_contact_id IS NOT NULL
     AND cp.status = 'active' AND (cp.expires_at IS NULL OR cp.expires_at > now()) AND i.used < i.qty
   ORDER BY cp.expires_at NULLS LAST, cp.sold_at, i.id
$$;
ALTER FUNCTION public.booking_contact_package_items(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_contact_package_items(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_contact_package_items(uuid, uuid, uuid) TO service_role;

-- ---- booking_packages_to_settle ---------------------------------------------------------------------------------
-- A varredura de cada minuto: Pix pendente cujo prazo acabou (a cobrança é lida no Asaas, apagada e o pacote cancelado;
-- se foi pago nesse meio tempo, vira ativo).
CREATE OR REPLACE FUNCTION public.booking_packages_to_settle(p_limit INTEGER DEFAULT 50)
RETURNS TABLE (id UUID, account_id UUID, reason TEXT)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.id, p.account_id, 'expired'::text
    FROM public.booking_client_packages p
   WHERE p.status = 'pending' AND p.pay_expires_at <= now()
   ORDER BY p.updated_at
   LIMIT GREATEST(1, LEAST(p_limit, 200))
$$;
ALTER FUNCTION public.booking_packages_to_settle(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_packages_to_settle(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_packages_to_settle(integer) TO service_role;

-- ---- commission trigger: the sessions used add their value to the base -------------------------------------------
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
       OR NEW.commission_cents IS DISTINCT FROM OLD.commission_cents
       OR NEW.package_cents IS DISTINCT FROM OLD.package_cents THEN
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
  -- Base = itens - desconto + valor das sessões de pacote usadas (a sessão entra a R$ 0 nos itens).
  v_base := public.booking_cents_sum(NEW.items) - NEW.discount_cents + NEW.package_cents;
  NEW.resource_id := v_res;
  NEW.commission_percent := v_pct;
  NEW.commission_cents := CASE WHEN v_pct IS NULL OR v_base <= 0 THEN 0 ELSE floor(v_base::numeric * v_pct / 100)::integer END;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.booking_closing_commission() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_closing_commission() FROM PUBLIC, anon, authenticated;

-- ---- booking_close_appointment: p_package_item_ids (the session to use) --------------------------------------------
DROP FUNCTION IF EXISTS public.booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb);
CREATE OR REPLACE FUNCTION public.booking_close_appointment(
  p_account_id UUID,
  p_event_id UUID,
  p_actor_id UUID,
  p_items JSONB,
  p_discount_cents INTEGER,
  p_payments JSONB,
  p_package_item_ids UUID[] DEFAULT '{}'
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
  v_pkg_n  INTEGER;
  v_it     RECORD;
  v_pkg_c  INTEGER := 0;
  v_marked INTEGER := 0;
  v_svc    TEXT;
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

  -- Sessão de pacote: no máximo uma (o atendimento tem um serviço), do MESMO cliente, ativa, dentro da validade e
  -- cobrindo o serviço do atendimento. A linha do item fica trancada: dois fechamentos disputando a última sessão
  -- esperam um pelo outro e o segundo vê used = qty (AG022).
  v_pkg_n := COALESCE(array_length(p_package_item_ids, 1), 0);
  IF v_pkg_n > 1 OR (v_pkg_n = 1 AND p_package_item_ids[1] IS NULL) THEN
    RAISE EXCEPTION 'booking_closing_invalid' USING ERRCODE = 'AG015';
  END IF;
  IF v_pkg_n = 1 THEN
    SELECT i.id AS item_id, i.qty, i.used, i.service_id, i.session_value_cents, cp.contact_id, cp.status, cp.expires_at
      INTO v_it
      FROM public.booking_client_package_items i
      JOIN public.booking_client_packages cp ON cp.id = i.client_package_id AND cp.account_id = i.account_id
     WHERE i.id = p_package_item_ids[1] AND i.account_id = p_account_id
       FOR UPDATE OF cp, i;
    IF NOT FOUND
       OR v_ev.contact_id IS NULL OR v_it.contact_id IS DISTINCT FROM v_ev.contact_id
       OR v_it.service_id IS DISTINCT FROM v_ev.service_id
       OR v_it.status <> 'active'
       OR (v_it.expires_at IS NOT NULL AND v_it.expires_at <= now()) THEN
      RAISE EXCEPTION 'booking_package_unavailable' USING ERRCODE = 'AG021';
    END IF;
    IF v_it.used >= v_it.qty THEN
      RAISE EXCEPTION 'booking_package_exhausted' USING ERRCODE = 'AG022';
    END IF;
    -- A paid deposit is taken off the bill as it is: a session on top of it cannot be used (decision: the deposit wins).
    IF EXISTS (SELECT 1 FROM public.booking_deposits WHERE event_id = p_event_id AND status = 'paid' AND refund_requested_at IS NULL) THEN
      RAISE EXCEPTION 'booking_package_deposit_paid' USING ERRCODE = 'AG025';
    END IF;
    v_pkg_c := v_it.session_value_cents;
  END IF;
  -- The session pays the covered service: exactly one line carries "package": true and costs R$ 0, and no other line charges
  -- the service by its name. (A free-text extra is still allowed; the line cannot be hidden under another name, only renamed.)
  SELECT lower(btrim(name)) INTO v_svc FROM public.agenda_services WHERE id = v_ev.service_id AND account_id = p_account_id;
  FOR v_item IN SELECT e FROM jsonb_array_elements(p_items) e LOOP
    IF v_item->'package' = 'true'::jsonb THEN
      v_marked := v_marked + 1;
      IF (v_item->>'cents')::int <> 0 THEN
        RAISE EXCEPTION 'booking_package_line' USING ERRCODE = 'AG024';
      END IF;
    ELSIF v_pkg_n = 1 AND lower(btrim(v_item->>'label')) = v_svc AND (v_item->>'cents')::int > 0 THEN
      RAISE EXCEPTION 'booking_package_line' USING ERRCODE = 'AG024';
    END IF;
  END LOOP;
  IF v_marked <> v_pkg_n THEN
    RAISE EXCEPTION 'booking_package_line' USING ERRCODE = 'AG024';
  END IF;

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

  INSERT INTO public.booking_closings(account_id, event_id, items, discount_cents, deposit_cents, total_cents, payments, closed_by, package_cents)
  VALUES (p_account_id, p_event_id, p_items, p_discount_cents, v_dep, v_total, p_payments, p_actor_id, v_pkg_c)
  RETURNING * INTO v_row;

  IF v_pkg_n = 1 THEN
    INSERT INTO public.booking_package_uses(account_id, closing_id, item_id) VALUES (p_account_id, v_row.id, v_it.item_id);
    UPDATE public.booking_client_package_items SET used = used + 1 WHERE id = v_it.item_id;
  END IF;

  IF v_ev.status <> 'completed' THEN
    PERFORM public.agenda_set_appointment_status(p_account_id, p_event_id, 'completed');
  END IF;

  SELECT COALESCE(NULLIF(btrim(full_name), ''), email, 'Equipe') INTO v_name FROM public.profiles WHERE user_id = p_actor_id;
  INSERT INTO public.audit_log(account_id, actor_user_id, actor_name, action, entity_type, entity_id, metadata)
  VALUES (p_account_id, p_actor_id, COALESCE(v_name, 'Equipe'), 'booking.closed', 'appointment', p_event_id::text,
          jsonb_build_object('total_cents', v_total, 'discount_cents', p_discount_cents, 'deposit_cents', v_dep, 'package_cents', v_pkg_c));
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb, uuid[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb, uuid[]) TO service_role;

-- ---- booking_reopen_closing: the session goes back -----------------------------------------------------------------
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

  -- A sessão usada neste fechamento volta para o pacote.
  UPDATE public.booking_client_package_items i SET used = i.used - 1
    FROM public.booking_package_uses u
   WHERE u.closing_id = v_cur.id AND u.item_id = i.id;
  DELETE FROM public.booking_package_uses WHERE closing_id = v_cur.id;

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

-- ---- commission: the base shown includes the sessions used ------------------------------------------------------------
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
           COALESCE(sum(public.booking_cents_sum(c.items) - c.discount_cents + c.package_cents), 0)::bigint,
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
           (public.booking_cents_sum(c.items) - c.discount_cents + c.package_cents)::bigint, c.commission_percent, c.commission_cents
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

-- ---- cash register: package sales ------------------------------------------------------------------------------------------
-- Counter sales (not cancelled) of the day join the payment methods ("Recebido no balcão" and the drawer) and are listed
-- as packages_counter_*; Pix online packages paid in the day go to packages_pix_* next to the deposits (not the counter).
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

-- ---- a booking covered by a package pays no deposit, so the "no_deposit" sweep must leave it alone ------------------------------
-- Same function as 117 plus one NOT EXISTS: the client has an active package with a session left for the service.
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
         -- Covered = sessions left (valid packages) MORE than the client's other future bookings of this service without a deposit
         -- that came first: a session is reserved by the booking that asked for it first.
         AND NOT (
               (SELECT COALESCE(sum(i.qty - i.used), 0)
                  FROM public.booking_client_package_items i
                  JOIN public.booking_client_packages cp ON cp.id = i.client_package_id AND cp.account_id = i.account_id
                 WHERE e.contact_id IS NOT NULL AND cp.contact_id = e.contact_id AND cp.account_id = e.account_id
                   AND i.service_id = e.service_id AND cp.status = 'active'
                   AND (cp.expires_at IS NULL OR cp.expires_at > now()) AND i.used < i.qty)
               >
               (SELECT count(*) FROM public.calendar_events e2
                 WHERE e2.account_id = e.account_id AND e2.contact_id = e.contact_id AND e2.service_id = e.service_id
                   AND e2.status IN ('scheduled', 'confirmed') AND e2.starts_at > now()
                   AND NOT EXISTS (SELECT 1 FROM public.booking_deposits d3 WHERE d3.event_id = e2.id)
                   AND (e2.created_at, e2.id) < (e.created_at, e.id)))
         AND private.account_is_writable(e.account_id)
    ) s
   WHERE s.reason IS NOT NULL
   ORDER BY s.updated_at
   LIMIT GREATEST(1, LEAST(p_limit, 200))
$$;
ALTER FUNCTION public.booking_deposits_to_settle(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.booking_deposits_to_settle(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_deposits_to_settle(integer) TO service_role;

COMMIT;
