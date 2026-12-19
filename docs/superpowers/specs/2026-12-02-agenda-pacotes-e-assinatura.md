# Agenda — parte 4: pacotes de sessões e assinatura mensal

Módulo hora marcada. Depende das partes 2 (117: Asaas da empresa, Pix, fechamento) e 3 (119: comissão, caixa).
Escolhas do usuário (2026-12-01): **os dois** (pacote e assinatura); pagamento **no balcão e por Pix online**; **validade escolhida pela empresa**.

Entregue em duas fatias, um PR cada:
- **4a — Pacotes de sessões** (migração 120). Este documento detalha.
- **4b — Assinatura mensal** (migração 121). Esboço no fim; spec própria antes de construir.

## 4a — Pacotes de sessões

### O que a empresa faz
- **Cria pacotes** (admin), por exemplo "10 cortes" por R$ 300, ou "4 cortes + 4 barbas" por R$ 250. Cada pacote tem:
  - nome;
  - preço;
  - itens `{serviço, quantidade}` (1 a 10 itens);
  - validade em dias (vazio = não vence);
  - se aparece na página de agendamento;
  - ativo/inativo.
- **Vende no balcão** (agent+): escolhe o cliente (contato) e o pacote e registra como pagou (dinheiro, cartão, Pix no balcão, outro, ou várias formas).
- **Vê os pacotes do cliente**: quantas sessões restam de cada serviço e até quando valem.
- **Cancela** um pacote vendido (admin), com um motivo. O dinheiro é devolvido por fora: no balcão, ou pelo painel do Asaas se foi Pix online. As sessões que sobraram deixam de valer.

### O que o cliente faz (página de agendamento)
- Aba **"Pacotes"**: vê os pacotes à venda, compra com Pix (CPF → QR, o mesmo fluxo do sinal). O pacote só passa a valer depois do pagamento. Um Pix não pago em 30 minutos vence e a cobrança é apagada.
- Em **"Meus horários"** vê os próprios pacotes: sessões restantes e validade.
- Ao **agendar** um serviço que um pacote válido cobre, não paga sinal.

### Usar uma sessão
- **Fechar conta**: se o cliente tem pacote válido que cobre o serviço, a linha do serviço ganha "Usar 1 sessão do pacote (restam N)".
  - Marcada, a linha vale R$ 0 e fica gravado o uso (`booking_package_uses`, ligado ao fechamento e ao item do pacote).
  - Com mais de um pacote, usa o que **vence primeiro**.
- **Reabrir a conta** devolve a sessão.
- A sessão é descontada no banco, com trava na linha, e nunca fica negativa.
- O pacote fica `esgotado` quando acaba e `vencido` após `expires_at`. Vencer não precisa de serviço agendado (cron): é calculado na leitura (`expires_at < now()`).

### Dinheiro, comissão e caixa
- **Venda no balcão:** entra no caixa do dia como "Pacotes vendidos", por forma de pagamento, e soma no "Recebido no balcão". Um dia conferido bloqueia venda no balcão naquele dia (AG019), como o fechamento.
- **Venda por Pix online:** aparece no caixa junto dos sinais, em "Pix pelo Asaas", e não soma no balcão.
- **Comissão da sessão:** a base é o **valor da sessão**, calculado assim:
  - preço do pacote dividido entre os itens, na proporção (preço do serviço × quantidade);
  - dividido pela quantidade do item;
  - em centavos, arredondado para baixo.

  O valor da sessão fica congelado no item do pacote vendido. O gatilho da comissão (119) soma à base o valor das sessões usadas no fechamento.
- **A venda do pacote em si não gera comissão.** Padrão escolhido, para não pagar duas vezes.

### Banco (120)
- `booking_packages`: o catálogo. `id, account_id, name, price_cents, validity_days NULL, items JSONB [{service_id, qty}], on_page bool, active bool`.
- `booking_client_packages`: o pacote vendido, com o nome e o preço congelados.
  - `id, account_id, contact_id, package_id, name, price_cents, status ('pending', 'active', 'cancelled')`.
  - `sold_at, expires_at, source ('counter', 'pix')`.
  - `payments JSONB` (do balcão), `asaas_payment_id`, `asaas_customer_id`, `pay_expires_at`, `paid_at`.
  - `sold_by, cancelled_at, cancelled_by, cancel_reason`.
- `booking_client_package_items`: `client_package_id, service_id, qty, used, session_value_cents`, com CHECK `0 <= used <= qty`.
- `booking_package_uses`: `closing_id, item_id, account_id`, uma linha por sessão usada. O fechamento reaberto devolve (delete do uso e `used - 1`) dentro de `booking_reopen_closing`.
- **RPCs** (service role, depois da rota checar o papel; o ator vem da sessão):
  - `booking_package_sell_counter`
  - `booking_package_create_pix` (pending)
  - `booking_package_mark_paid`
  - `booking_package_cancel`
  - `booking_close_appointment` passa a aceitar `p_package_item_ids` (sessões a usar).
- O Pix online reaproveita o Asaas da empresa e o webhook da parte 2. O `externalReference` distingue sinal e pacote. A conferência (`reconcile`), a varredura do cron e o "nada no corpo do webhook é acreditado" valem igual.
- **Regras gerais:**
  - regra 076 (REVOKE ALL, depois GRANT estreito);
  - SECURITY DEFINER com `SET search_path = public, pg_temp`;
  - RLS: leitura por membro (agent+) da conta;
  - o cliente da página só vê os próprios pacotes, pela sessão `sc_agendar`, via service role.
- Rollback `120_rollback.sql` e teste `supabase/tests/booking_packages.sql`, cobrindo:
  - isolamento entre empresas;
  - sessão nunca negativa;
  - dois fechamentos ao mesmo tempo disputando a última sessão;
  - pacote vencido recusado;
  - reabrir devolve a sessão;
  - comissão com o valor da sessão;
  - caixa com a venda do balcão;
  - AG019 na venda em dia conferido;
  - pacote cancelado recusado.

### Telas
- **Agenda → Pacotes** (nova aba):
  - catálogo, que só o admin edita;
  - pacotes vendidos, com busca por cliente, restantes e validade;
  - botões "Vender no balcão" e "Cancelar" (admin).
- **Diálogo do agendamento:** a linha "Pacote: Corte 3 de 10, vale até 15/03", e a opção de usar a sessão no Fechar conta.
- **Página de agendamento:** aba "Pacotes", compra por Pix e os pacotes em "Meus horários".
- **Caixa:** a linha "Pacotes vendidos" e as vendas por Pix online.
- Desktop 1366 e celular 393; textos em pt-BR nos dicionários.

### Pronto quando
- tsc, lint (0 erros / 14 avisos), `i18n:split --check` e vitest completo passam.
- O teste SQL passa, também depois de rollback + 120.
- **Fluxo pelo Asaas de testes:**
  1. Comprar um pacote pela página com Pix, pagar (`/sandbox/payment/{id}/confirm`) e ver o pacote ativo.
  2. Agendar o serviço coberto sem sinal.
  3. Fechar a conta usando a sessão: R$ 0, restam N-1, e a comissão usa o valor da sessão.
  4. Reabrir a conta: a sessão volta.
  5. Vender um pacote no balcão: aparece no caixa.
  6. Comprar um Pix e não pagar: vence e a cobrança é apagada.

## 4b — Assinatura mensal (esboço; spec própria antes)
- O plano: R$ X por mês, com N sessões por mês de serviços escolhidos. A cobrança é uma **assinatura no Asaas da empresa** (ciclo mensal, Pix), e cada mês pago libera as N sessões do período. Sessões não usadas não acumulam.
- Atrasou: as sessões ficam bloqueadas até pagar. O cliente ou a empresa cancela, e a assinatura é cancelada no Asaas.
- Venda no balcão: a primeira mensalidade é registrada no balcão e as próximas vão pelo Asaas. Ou tudo pelo Asaas.
- Reaproveita da 4a: `booking_package_uses`, o uso no fechamento, a comissão pelo valor da sessão (mensalidade ÷ N) e a aba "Pacotes".
