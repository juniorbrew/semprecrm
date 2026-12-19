// ============================================================
// Fechar conta (migration 117) — the bill of one appointment.
//
//   items       the service (price filled in) plus free lines (product, extra)
//   discount    in cents, off the items
//   deposit     the paid deposit, taken off by itself (never typed by the person closing)
//   payments    how the rest was paid at the counter (cash, card, Pix, other); they add up to the total
//
// total = items - discount - deposit. This money is received at the counter: it does not go through Asaas.
// The database re-checks every sum (CHECKs + booking_close_appointment); this file is the pure rule the
// route and the screen share, so the person sees the same numbers the database will accept.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { checkClosing, type ClosingInput, type PaymentMethod } from './closing-math'

export { checkClosing, closingSchema, closingTotals, discountLimitFor, AGENT_DISCOUNT_LIMIT_PCT, MAX_ITEMS, MAX_LINE_CENTS, MAX_PAYMENTS, PAYMENT_METHODS } from './closing-math'
export type { ClosingInput, ClosingTotals, PaymentMethod } from './closing-math'

export interface ClosingRow {
  id: string
  event_id: string
  items: { label: string; cents: number }[]
  discount_cents: number
  deposit_cents: number
  total_cents: number
  payments: { method: PaymentMethod; cents: number }[]
  closed_by: string | null
  closed_at: string
  reopened_at: string | null
}

const CLOSING_COLUMNS = 'id, event_id, items, discount_cents, deposit_cents, total_cents, payments, closed_by, closed_at, reopened_at'

/** Postgres error codes of the closing functions -> what to tell the person. */
export const CLOSING_ERRORS: Record<string, { status: number; message: string }> = {
  '42501': { status: 403, message: 'Você não tem permissão para esta ação.' },
  AG009: { status: 404, message: 'Agendamento não encontrado.' },
  AG013: { status: 409, message: 'Este agendamento não pode ser fechado na situação em que está.' },
  AG014: { status: 409, message: 'O sinal ainda está aguardando pagamento. Espere o pagamento ou o vencimento.' },
  AG015: { status: 400, message: 'Os valores do fechamento não conferem. Revise itens, desconto e formas de pagamento.' },
  AG016: { status: 409, message: 'A situação do fechamento mudou. Atualize a tela.' },
  AG019: { status: 409, message: 'O caixa deste dia já foi conferido. Peça a um administrador para reabrir o dia.' },
  AG018: { status: 403, message: 'O desconto passa do limite do atendente (20% dos itens). Peça a um administrador.' },
  AG024: { status: 400, message: 'Com a sessão do pacote, o serviço coberto não pode ser cobrado: a linha da sessão fica em R$ 0.' },
  AG025: { status: 409, message: 'O sinal deste atendimento já foi pago: a sessão do pacote não pode ser usada aqui.' },
  AG021: { status: 409, message: 'O pacote não pode ser usado neste atendimento (cancelado, vencido, de outro cliente ou de outro serviço).' },
  AG022: { status: 409, message: 'Este pacote não tem mais sessões.' },
}

/**
 * The database returns the whole row, commission included (migration 119). Whoever closes or reopens a bill may be an
 * agent closing another professional's appointment, so those columns never leave the server.
 */
export function publicClosing(row: ClosingRow & Record<string, unknown>): ClosingRow {
  const { resource_id: _r, commission_percent: _p, commission_cents: _c, ...rest } = row
  void _r
  void _p
  void _c
  return rest as unknown as ClosingRow
}

export class ClosingError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'ClosingError'
  }
}

function asClosingError(err: { code?: string | null; message?: string | null }): ClosingError {
  const known = err.code ? CLOSING_ERRORS[err.code] : undefined
  if (known) {
    // The read-only message of 094 keeps its own text.
    if (err.code === '42501' && /read_only_account/.test(err.message ?? '')) {
      return new ClosingError('A conta está em modo somente leitura.', 402)
    }
    return new ClosingError(known.message, known.status)
  }
  return new ClosingError('Não foi possível concluir. Tente novamente.', 500)
}

export async function paidDepositCents(db: SupabaseClient, accountId: string, eventId: string): Promise<number> {
  const res = await db
    .from('booking_deposits')
    .select('cents, status, refund_requested_at')
    .eq('account_id', accountId)
    .eq('event_id', eventId)
    .maybeSingle()
  if (res.error) throw new ClosingError('Não foi possível concluir. Tente novamente.', 500)
  const d = res.data as { cents: number; status: string; refund_requested_at: string | null } | null
  return d && d.status === 'paid' && !d.refund_requested_at ? d.cents : 0
}

/** The open closing of an appointment, or null. */
export async function openClosing(db: SupabaseClient, accountId: string, eventId: string): Promise<ClosingRow | null> {
  const res = await db
    .from('booking_closings')
    .select(CLOSING_COLUMNS)
    .eq('account_id', accountId)
    .eq('event_id', eventId)
    .is('reopened_at', null)
    .maybeSingle()
  if (res.error) throw new ClosingError('Não foi possível concluir. Tente novamente.', 500)
  return (res.data as ClosingRow | null) ?? null
}

/** Checks the sums (friendly message), then closes through the database function that re-checks permission and sums. */
export async function closeAppointment(
  db: SupabaseClient,
  input: { accountId: string; eventId: string; actorId: string; body: ClosingInput; maxDiscountPct?: number | null },
): Promise<ClosingRow> {
  const deposit = await paidDepositCents(db, input.accountId, input.eventId)
  const bad = checkClosing(input.body, deposit, input.maxDiscountPct ?? null)
  if (bad) throw new ClosingError(bad, 400)
  const res = await db.rpc('booking_close_appointment', {
    p_account_id: input.accountId,
    p_event_id: input.eventId,
    p_actor_id: input.actorId,
    p_items: input.body.items,
    p_discount_cents: input.body.discount_cents,
    p_payments: input.body.payments,
    p_package_item_ids: input.body.package_item_ids ?? [],
  })
  if (res.error) throw asClosingError(res.error)
  return publicClosing(res.data as ClosingRow & Record<string, unknown>)
}

export async function reopenClosing(db: SupabaseClient, input: { accountId: string; eventId: string; actorId: string }): Promise<ClosingRow> {
  const res = await db.rpc('booking_reopen_closing', {
    p_account_id: input.accountId,
    p_event_id: input.eventId,
    p_actor_id: input.actorId,
  })
  if (res.error) throw asClosingError(res.error)
  return publicClosing(res.data as ClosingRow & Record<string, unknown>)
}
