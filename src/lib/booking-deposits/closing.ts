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
import { z } from 'zod'

import { brl } from './core'

export const PAYMENT_METHODS = ['cash', 'card', 'pix', 'other'] as const
export type PaymentMethod = (typeof PAYMENT_METHODS)[number]

export const MAX_ITEMS = 30
export const MAX_PAYMENTS = 8
/** One line: up to R$ 99.999,99 (7 digits in cents), same as the SQL check. */
export const MAX_LINE_CENTS = 9_999_999

const cents = z.number().int().min(0).max(MAX_LINE_CENTS)

export const closingSchema = z.object({
  items: z
    .array(z.object({ label: z.string().trim().min(1).max(80), cents }))
    .min(1)
    .max(MAX_ITEMS),
  discount_cents: z.number().int().min(0).max(MAX_LINE_CENTS * MAX_ITEMS),
  payments: z
    .array(z.object({ method: z.enum(PAYMENT_METHODS), cents: z.number().int().min(1).max(MAX_LINE_CENTS) }))
    .max(MAX_PAYMENTS),
})
export type ClosingInput = z.infer<typeof closingSchema>

export interface ClosingTotals {
  subtotal_cents: number
  discount_cents: number
  deposit_cents: number
  total_cents: number
  paid_cents: number
  /** What is still to be paid across the methods (0 when the payment lines add up). */
  missing_cents: number
}

const sum = (lines: { cents: number }[]) => lines.reduce((a, l) => a + l.cents, 0)

export function closingTotals(input: Pick<ClosingInput, 'items' | 'discount_cents' | 'payments'>, depositCents: number): ClosingTotals {
  const subtotal = sum(input.items)
  const total = subtotal - input.discount_cents - depositCents
  const paid = sum(input.payments)
  return {
    subtotal_cents: subtotal,
    discount_cents: input.discount_cents,
    deposit_cents: depositCents,
    total_cents: total,
    paid_cents: paid,
    missing_cents: total - paid,
  }
}

/** The first thing wrong with a bill, in Portuguese, or null when the database will take it. */
export function checkClosing(input: ClosingInput, depositCents: number): string | null {
  const t = closingTotals(input, depositCents)
  if (t.total_cents < 0) {
    return depositCents > 0 && t.subtotal_cents - input.discount_cents >= 0
      ? `O sinal pago (${brl(depositCents)}) é maior que o total. Some os itens que faltam.`
      : 'O desconto é maior que o total dos itens.'
  }
  if (t.missing_cents > 0) return `Faltam ${brl(t.missing_cents)} nas formas de pagamento.`
  if (t.missing_cents < 0) return `As formas de pagamento passam do total em ${brl(-t.missing_cents)}.`
  return null
}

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
  input: { accountId: string; eventId: string; actorId: string; body: ClosingInput },
): Promise<ClosingRow> {
  const deposit = await paidDepositCents(db, input.accountId, input.eventId)
  const bad = checkClosing(input.body, deposit)
  if (bad) throw new ClosingError(bad, 400)
  const res = await db.rpc('booking_close_appointment', {
    p_account_id: input.accountId,
    p_event_id: input.eventId,
    p_actor_id: input.actorId,
    p_items: input.body.items,
    p_discount_cents: input.body.discount_cents,
    p_payments: input.body.payments,
  })
  if (res.error) throw asClosingError(res.error)
  return res.data as ClosingRow
}

export async function reopenClosing(db: SupabaseClient, input: { accountId: string; eventId: string; actorId: string }): Promise<ClosingRow> {
  const res = await db.rpc('booking_reopen_closing', {
    p_account_id: input.accountId,
    p_event_id: input.eventId,
    p_actor_id: input.actorId,
  })
  if (res.error) throw asClosingError(res.error)
  return res.data as ClosingRow
}
