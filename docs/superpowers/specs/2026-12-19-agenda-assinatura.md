# Hora marcada, parte 4b: assinatura mensal

Base: parte 4a (pacotes, migração 120, PR #151). Migração nova: **121_booking_subscriptions**. Esboço original no fim de `2026-12-02-agenda-pacotes-e-assinatura.md`.

## Ideia central: cada mês pago vira um "pacote do mês"

Uma assinatura é um contrato. **Cada mensalidade paga cria um `booking_client_packages`** (source `subscription`) que vale até o fim do período. Assim reaproveitamos sem mudar o que a 4a já faz:
- o agendamento sem sinal;
- o uso da sessão no fechamento, com trava e devolução ao reabrir;
- a comissão pelo valor da sessão;
- a aba "Pacotes" e "Meus horários".

Consequências:
- **As sessões não acumulam**, porque o pacote do mês vence no fim do período.
- **Atrasou, ficou sem sessões.** Enquanto não paga, não nasce o pacote do mês seguinte.

## Decisões padrão (escolhidas por Claude; o dono pode mudar)

1. **Cobrança:** é uma assinatura no Asaas da própria empresa, com ciclo mensal e `billingType PIX`, igual ao sinal. Não guardamos dados de cartão.
2. **Plano:** tem nome, preço mensal e itens `{serviço, sessões por mês}` (1 a 10 itens). Também guarda se aparece na página e se está ativo. O preço e os itens ficam congelados no contrato: mudar o plano não altera quem já assina.
3. **Período:** começa no pagamento da primeira mensalidade e dura um mês corrido. Os seguintes começam no fim do anterior, mesmo que a mensalidade seja paga com atraso. Se o pagamento atrasado chegar depois do fim do período, o pacote do mês nasce já vencido. Ninguém recupera mês perdido.
4. **Contratar pela página:** o cliente informa o CPF e recebe o QR Pix da primeira mensalidade. Se não pagar em 30 minutos, a assinatura é cancelada no Asaas e a cobrança é apagada, como no pacote.
5. **Contratar no balcão** (agent+):
   - a primeira mensalidade é recebida no balcão e entra no caixa por forma de pagamento;
   - o período 1 já fica ativo;
   - a assinatura no Asaas começa com `nextDueDate` no fim do período 1.
6. **Cancelar:** pode ser pelo cliente, em "Meus horários", ou pelo admin, com um motivo.
   - A assinatura é cancelada no Asaas.
   - **O mês já pago continua valendo até o fim.**
   - Se o Asaas falhar, o contrato fica `cancel_pending` e a varredura do cron tenta de novo (até 24 tentativas, depois aviso no log).
7. **Comissão:** a mensalidade não gera comissão. A sessão usada gera, pelo valor congelado, calculado com a mesma conta proporcional da 4a.
8. **Caixa:**
   - a primeira mensalidade paga no balcão aparece em "Assinaturas vendidas" e soma no balcão;
   - as mensalidades pagas pelo Asaas aparecem em "Pix pelo Asaas", sem somar no balcão;
   - um dia conferido bloqueia a venda no balcão (AG019).

## Banco (121)

- `booking_subscription_plans`: o catálogo.
  - `id, account_id, name, price_cents, items JSONB [{service_id, qty}], on_page, active`
- `booking_subscriptions`: o contrato.
  - `id, account_id, contact_id, plan_id, name, price_cents, items` (congelados)
  - `status ('pending','active','cancel_pending','cancelled')`
  - `source ('counter','pix')`
  - `asaas_subscription_id, asaas_customer_id`
  - `first_pay_expires_at, current_period_end`
  - `sold_by, cancelled_at, cancelled_by, cancel_reason, cancel_attempts`
- `booking_client_packages` ganha `subscription_id NULL` e `period_start` (o source passa a aceitar `subscription`). Cada contrato tem no máximo um pacote por período: `UNIQUE (subscription_id, period_start)`. Isso torna o webhook repetido inofensivo.
- **RPCs** (service role; a rota confere o papel; o ator vem da sessão):
  - `booking_subscription_sell_counter`
  - `booking_subscription_create_pix`
  - `booking_subscription_record_payment`: idempotente pelo `asaas_payment_id` e cria o pacote do período;
  - `booking_subscription_cancel`
  - `booking_subscription_mark_cancelled`
- Webhook da parte 2: um pagamento com `subscription` reconhecido vai para `record_payment`, sempre depois de conferir com o Asaas (`reconcile`). Nada do corpo do webhook é acreditado sem essa conferência.
- Cron:
  - vence as assinaturas `pending` depois de 30 minutos;
  - tenta de novo os cancelamentos `cancel_pending`;
  - concilia mensalidades perdidas (ativa sem pacote do período atual → consulta o Asaas).
- Regras gerais:
  - regra 076: REVOKE ALL e depois GRANT estreito;
  - SECURITY DEFINER com `SET search_path = public, pg_temp`;
  - RLS de leitura para membros da conta;
  - o cliente da página só vê o que é dele, pela sessão `sc_agendar`.
- `121_rollback.sql` e o teste `supabase/tests/booking_subscriptions.sql` cobrem:
  - isolamento entre empresas;
  - webhook repetido, que não pode criar dois pacotes;
  - pagamento atrasado depois do fim do período, que cria o pacote já vencido;
  - cancelamento que mantém o mês pago;
  - sessões que não acumulam;
  - comissão pelo valor da sessão;
  - caixa e AG019.

## Telas

- **Agenda → Pacotes:** nova seção "Assinaturas", com o catálogo (só admin edita), a lista de assinantes (situação, próximo vencimento, sessões do mês) e os botões "Vender no balcão" e "Cancelar".
- **Página de agendamento:** na aba "Pacotes", os planos com "Assinar", o CPF e o QR. Em "Meus horários", a assinatura com as sessões do mês, o próximo vencimento e "Cancelar assinatura".
- **Caixa:** a linha "Assinaturas vendidas".
- Desktop 1366 e celular 393; textos em pt-BR nos dicionários (`npm run i18n:split` depois das chaves).

## Pronto quando

- tsc, lint (0 erros), `i18n:split --check` e o vitest completo passam (`site-bot-editor.test.tsx` falha só na suíte cheia, problema que já existia).
- O teste SQL passa, também depois de rollback + 121.
- **Fluxo no Asaas de testes:**
  1. Assinar pela página e pagar (`/sandbox/payment/{id}/confirm`): o pacote do mês fica ativo.
  2. Agendar sem sinal e fechar a conta usando a sessão.
  3. Repetir o webhook: continua um pacote só.
  4. Cancelar: o Asaas cancela e o mês continua valendo.
  5. Vender no balcão: aparece no caixa, e o Asaas fica com o vencimento em +1 mês.
  6. Assinar e não pagar: depois de 30 minutos a assinatura é cancelada.
- Revisão de código e revisão de segurança (Opus, porque envolve dinheiro), com as correções aplicadas.
