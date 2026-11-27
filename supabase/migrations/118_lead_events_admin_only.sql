-- ============================================================
-- 118 — lead_source_events: só admin lê.
--
-- Os eventos guardam o payload bruto de cada lead recebido (nome, telefone,
-- e-mail, campos do formulário). Até aqui qualquer membro da empresa podia ler
-- (029). A tela que mostra esses eventos fica em Configurações → Integrações,
-- que já é só de admin; o atendente não precisa do payload bruto.
-- Ninguém escreve pelo RLS (webhook e robô usam o service role): nada muda aí.
--
-- Rollback: supabase/rollback/118_rollback.sql. Teste: supabase/tests/lead_events_admin_only.sql.
-- ============================================================
DROP POLICY IF EXISTS lead_source_events_select ON public.lead_source_events;
CREATE POLICY lead_source_events_select ON public.lead_source_events FOR SELECT
  USING (public.is_account_member(account_id, 'admin'));
