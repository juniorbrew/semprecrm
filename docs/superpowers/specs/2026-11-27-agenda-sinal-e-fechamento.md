# Hora marcada, parte 2: sinal por Pix e fechamento da conta

Continua `2026-11-15-agendamento-pelo-cliente.md` (parte 1, no ar: #142 + #144). Migration **117**.

## Decisões

Do dono (2026-11-15): o dinheiro do cliente final vai **direto para a empresa**. Cada empresa liga o **próprio Asaas**; não há repasse nem subconta, e o SempreCRM nunca segura esse dinheiro.

Padrões escolhidos por Claude em 2026-11-27, porque o dono pediu "siga até terminar" sem responder (ele pode mudar depois):

| Pergunta | Padrão |
|---|---|
| Quanto é o sinal | Cada empresa escolhe na página de agendamento: **sem sinal** (padrão), **valor fixo** ou **% do preço do serviço**. Serviço sem preço com % → sem sinal. |
| Prazo para pagar | O horário fica **reservado por 30 min** (a empresa ajusta de 10 a 120). Sem pagamento, o agendamento é cancelado sozinho e o horário volta a ficar livre. |
| Devolução | O cliente cancela **dentro do prazo** de mudança que já existe (`change_limit_hours`): o sinal volta sozinho (estorno Pix no Asaas). Depois do prazo, ou se não vier: a empresa fica com o sinal. Se **a empresa** cancelar: o sinal sempre volta. Remarcar mantém o sinal. |

## O que o usuário vê

**Empresa (Configurações → Agenda → Página de agendamento):**
1. A seção "Pagamentos" mostra o estado do Asaas: "Não conectado" ou "Conectado (produção/testes)".
   - **Conectar:** cola a chave de API do Asaas e escolhe produção ou testes. O sistema confere a chave (`GET /myAccount/status`) e cria sozinho o aviso de pagamento (webhook) no Asaas da empresa.
   - A chave é guardada criptografada e nunca é mostrada de novo.
   - **Desconectar** apaga a chave e o webhook.
2. Configuração do sinal:
   - tipo (sem / fixo / %);
   - valor;
   - prazo para pagar (min).

   O sinal só pode ser ligado com o Asaas conectado. Quem configura: admin.

**Cliente final (página `/agendar/[slug]`):**
1. Com sinal: depois de escolher o horário, a tela mostra "Sinal de R$ X para confirmar".
   - Ela pede o **CPF**, que o Asaas exige para Pix. O CPF não é guardado pelo SempreCRM: vai ao Asaas, e guardamos só o id do cliente no Asaas.
   - Ao confirmar, mostra o **QR Pix + copia-e-cola** e o tempo restante.
2. A página confere o pagamento sozinha. Quando o pagamento entra, a tela muda para "Confirmado" e o agendamento fica `confirmed`.
3. "Meus horários" mostra se o sinal foi pago. Ao cancelar dentro do prazo, aparece "O sinal de R$ X será devolvido no Pix". Ao cancelar fora do prazo, aparece o aviso de que o sinal não volta, antes de confirmar.

**Equipe (CRM, agendamento na agenda):**
1. O agendamento mostra o sinal com o valor e a situação: aguardando, pago, devolvido ou retido.
2. **Fechar conta** fecha o atendimento:
   - **Itens:** o serviço vem preenchido com o preço, e dá para somar linhas livres (produto, adicional).
   - **Desconto.**
   - **Forma de pagamento:** dinheiro, cartão, Pix ou outro. Pode haver mais de uma forma, com o valor de cada.
   - **Sinal:** o sinal pago é descontado sozinho.
   - **Total.**

   Ao fechar, o agendamento vira `completed` e o fechamento fica gravado. A parte 3 (caixa do dia e comissão) lê esses fechamentos. Esse dinheiro é recebido no balcão: não passa pelo Asaas.
3. Um fechamento pode ser **reaberto** por admin, com registro em auditoria. Um atendente fecha só os agendamentos que pode ver.

## Banco (migration 117)

- `booking_payment_settings`, uma por conta:
  - `asaas_env` (`production` | `sandbox`), `asaas_key_enc` (criptografada com o helper existente de `src/lib/whatsapp/encryption.ts`);
  - `webhook_token_hash`, `asaas_webhook_id`;
  - `deposit_mode` (`none` | `fixed` | `percent`), `deposit_fixed_cents`, `deposit_percent` (1–100), `hold_minutes` (10–120).
  - RLS: membro lê **sem** a chave; admin grava pelos endpoints com service role. A coluna da chave não tem GRANT para `authenticated`.
- `booking_deposits`, um por agendamento:
  - `account_id`, `event_id` (calendar_events), `contact_id`, `asaas_payment_id`, `asaas_customer_id`, `cents`;
  - `status` (`pending` | `paid` | `refunded` | `kept` | `expired`), `pix_payload`, `pix_qr` (base64), `expires_at`, `paid_at`, `refunded_at`.
  - O membro lê; só o service role grava.
- `booking_asaas_customers` (`account_id`, `contact_id`, `asaas_customer_id`): reusa o cliente no Asaas da empresa sem guardar CPF.
- `booking_closings`, um por agendamento fechado:
  - `items` jsonb (linhas `{label, cents}`), `discount_cents`, `deposit_cents`, `total_cents`;
  - `payments` jsonb (`{method, cents}`), `closed_by`, `closed_at`, `reopened_at`.
  - CHECKs de soma: total = itens − desconto − sinal, e soma dos pagamentos = total.
  - Escrita por RPC SECURITY DEFINER que confere a permissão do usuário no agendamento (mesma regra de visibilidade da agenda).
- O agendamento com sinal pendente usa o status `scheduled`, com o bloco ocupado. O vencimento cancela pelo caminho já existente (`agenda_set_appointment_status`), então o horário é liberado.
- Regra 076: `REVOKE ALL` e depois `GRANT` estreito. Toda função nova tem `SET search_path`.
- Rollback e teste SQL ficam como nos anteriores.

## Servidor

- **Criar a cobrança:** `booking_client_book` (parte 1) continua reservando o horário. Se houver sinal, a rota `/api/agendar/[slug]/agendar`:
  - cria ou reusa o cliente no Asaas da empresa;
  - cria uma cobrança `PIX` com vencimento hoje;
  - busca `/payments/{id}/pixQrCode`;
  - grava `booking_deposits`.

  Se a cobrança falhar, o agendamento é cancelado na hora (nada fica reservado sem sinal).
- **Webhook** `/api/agendar/pagamento/[token]`:
  - O token identifica a conta (comparado por hash, em tempo constante).
  - O sistema sempre relê a cobrança no Asaas da empresa antes de agir. Valor, cliente e id precisam bater com o `booking_deposits`.
  - Pago → `paid` + agendamento `confirmed`. Os eventos repetidos são ignorados.
- **Tarefa de hora em hora:** já existe o cron da agenda. Os vencidos passam a rodar **a cada minuto** no tick já usado por `inbox/snooze/cron`. Para cada vencido, o sistema relê no Asaas:
  - **pago:** confirma;
  - **não pago:** apaga a cobrança e cancela o agendamento (`expired`).
- **Estorno:** cancelar dentro do prazo (pelo cliente ou pela empresa) chama `POST /payments/{id}/refund`. A situação fica `refunded` quando o Asaas confirma, pelo webhook ou ao reler.
- **Fechar conta:** `POST /api/agenda/appointments/[id]/fechar` e `.../reabrir` (admin).
- Rate limit nas rotas públicas novas, igual às da parte 1.

## Fora desta parte

Cartão no link e parcelamento; sinal diferente por serviço; split; nota fiscal; caixa do dia e comissão (parte 3); pacotes (parte 4).

## Testes e verificação

- Vitest:
  - cálculo do sinal (fixo, %, arredondamento, serviço sem preço);
  - prazos de devolução (dentro e fora; a empresa cancelando);
  - webhook: token errado, valor ou cliente divergente, repetido;
  - vencimento: pago no último minuto, cobrança já apagada (`deleted: true` responde 200);
  - soma do fechamento;
  - permissões (atendente vs admin; outra empresa).
- Teste SQL da 117: grants (a chave não fica legível para `authenticated`), CHECKs, RPC de fechamento (permissão e somas), round trip com o rollback.
- Sandbox do Asaas (chave de testes já no `.env.local` da pasta de testes; para a conta da empresa, a mesma chave colada na tela): Pix pago, vencido, estornado.
- Navegador, desktop e iPhone:
  - a página do cliente com o QR;
  - a configuração de pagamentos;
  - "Fechar conta".
