# Agenda — parte 3: comissão e caixa do dia

Módulo hora marcada (salão, barbearia, clínica). Depende da parte 2 (migração 117: `booking_closings`, `booking_deposits`).
Migração desta parte: **119** (118 é a dos eventos de leads). Ordem de deploy: 117 → 118 → 119.

## Objetivo

O dono do salão quer saber, sem planilha:
1. **Quanto cada profissional ganhou de comissão** num período.
2. **Quanto entrou no dia**, por forma de pagamento, e se o dinheiro da gaveta bate.

## Regras (padrões escolhidos)

### Comissão
- Cada profissional (`agenda_resources`, tipo `professional`) tem um **percentual padrão** (0–100, com até 2 casas; vazio = sem comissão).
- Opcional: **percentual por serviço** para aquele profissional (`agenda_resource_services.commission_percent`), que vence o padrão.
- **Base da comissão** = itens − desconto (o valor do atendimento; o sinal é só uma forma de pagamento e entra na base).
- O valor é **congelado no fechamento**: ao gravar um `booking_closings`, um gatilho salva `resource_id`, `commission_percent` e `commission_cents` (arredondado para baixo). Mudar o percentual depois não altera o passado.
- Fechamento reaberto não conta (o novo fechamento conta).
- **Quem vê:** admin/dono vê todos. O profissional ligado a um usuário (`agenda_resources.user_id`) vê só a própria comissão.
- Fora desta parte: marcar comissão como paga, vale/adiantamento, comissão por produto, taxa da maquininha.

### Caixa do dia
- Dia no fuso da conta (`accounts.preferences.business_hours.timezone`, padrão America/Sao_Paulo).
- Resumo do dia, de fechamentos não reabertos com `closed_at` no dia:
  - total por forma: dinheiro, cartão, Pix (balcão), outro;
  - sinais em Pix pelo Asaas **pagos no dia** (`booking_deposits.paid_at`), separados, e devoluções do dia;
  - descontos, nº de atendimentos.
- **Conferência do caixa** (opcional, admin): informar troco inicial e dinheiro contado; o sistema mostra a diferença (contado − troco − dinheiro recebido). Ao conferir, o dia fica **fechado** (`booking_cash_days`).
- Dia fechado: **não dá para reabrir** um fechamento daquele dia (erro AG019) até um admin reabrir o dia.
- **Quem vê:** só admin/dono.
- Fora desta parte: sangria/retirada, despesas, vários caixas por dia, exportar planilha.

## Banco (119)

- `agenda_resources.commission_percent NUMERIC(5,2) NULL CHECK 0..100`
- `agenda_resource_services.commission_percent NUMERIC(5,2) NULL CHECK 0..100`
- `booking_closings` + `resource_id UUID NULL`, `commission_percent NUMERIC(5,2) NULL`, `commission_cents INTEGER NOT NULL DEFAULT 0 CHECK >= 0` — preenchidos por gatilho BEFORE INSERT (SECURITY DEFINER, `SET search_path = public, pg_temp`), não pelo cliente.
- `booking_cash_days (account_id, day DATE, opening_cents, counted_cents, note, closed_by, closed_at, reopened_by, reopened_at)`; UNIQUE (account_id, day) para o dia fechado.
- RPCs (service role, chamadas pela rota depois de checar admin): `booking_cash_close_day`, `booking_cash_reopen_day`; `booking_reopen_closing` passa a recusar dia fechado (AG019).
- Leitura agregada no banco (função ou consulta com SUM/GROUP BY), nada de trazer linhas para somar no Node.
- Regra 076: REVOKE ALL, GRANT estreito; RLS de SELECT em `booking_cash_days` só admin.
- Rollback `supabase/rollback/119_rollback.sql` e teste `supabase/tests/booking_commission_cash.sql` (isolamento entre empresas, agente só vê a própria comissão, gatilho congela valor, AG019).

## Telas

- **Configurações → Profissionais**: campo "Comissão (%)" no profissional e por serviço.
- **Agenda → Caixa** (admin): escolher o dia; cartões por forma de pagamento; sinais Pix; lista de fechamentos; botão "Conferir caixa".
- **Agenda → Comissões**: período (padrão: mês atual); tabela profissional × atendimentos × base × comissão; clique abre a lista. Agente vê só a sua linha.
- Desktop 1366 e celular 393; textos nos dicionários (i18n).

## Pronto quando

- tsc, lint (0 erros/14 avisos), `npm run i18n:split -- --check`, vitest completo, build.
- Teste SQL passa com 119, com rollback + 119 de novo.
- Fluxo no navegador: fechar 2 atendimentos de profissionais diferentes → comissões certas; mudar percentual → passado não muda; conferir caixa → diferença certa; tentar reabrir fechamento do dia fechado → bloqueado.
