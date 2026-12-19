// ============================================================
// Comissão e caixa do dia (migration 119). The database does the sums (SUM / GROUP BY inside the SQL
// functions) and checks who may read what; this file only calls those functions (service role: the route has
// already authenticated the session) and turns their errors into messages for the person.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'

import { zonedParts } from '@/lib/calendar/range'

export class CashError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'CashError'
  }
}

/** Postgres error codes of the 119 functions -> what to tell the person. */
export const CASH_ERRORS: Record<string, { status: number; message: string }> = {
  '42501': { status: 403, message: 'Você não tem permissão para ver isto.' },
  AG015: { status: 400, message: 'Dados inválidos. Revise o período, o dia e os valores.' },
  AG019: { status: 409, message: 'O caixa deste dia já foi conferido. Peça a um administrador para reabrir o dia.' },
  AG020: { status: 409, message: 'A situação do caixa deste dia mudou. Atualize a tela.' },
}

function asCashError(err: { code?: string | null; message?: string | null }): CashError {
  const known = err.code ? CASH_ERRORS[err.code] : undefined
  if (known) {
    if (err.code === '42501' && /read_only_account/.test(err.message ?? '')) return new CashError('A conta está em modo somente leitura.', 402)
    return new CashError(known.message, known.status)
  }
  return new CashError('Não foi possível concluir. Tente novamente.', 500)
}

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s)
export const dateString = z.string().refine((s) => {
  try {
    return isDate(s)
  } catch {
    return false
  }
}, { message: 'YYYY-MM-DD' })
const uuid = z.string().uuid()

export const commissionQuerySchema = z.object({ from: dateString, to: dateString, resource_id: uuid.optional() })
export const cashDayQuerySchema = z.object({ day: dateString })
export const cashCheckSchema = z.object({
  day: dateString,
  opening_cents: z.number().int().min(0).max(100_000_000),
  counted_cents: z.number().int().min(0).max(100_000_000),
  note: z.string().trim().max(200).nullish().transform((v) => v || null),
})

/** Today's local date ("YYYY-MM-DD") and the first day of the month, in the account time zone. */
export function localToday(tz: string, now: Date = new Date()): { today: string; monthStart: string } {
  const p = zonedParts(now, tz)
  const mm = String(p.month).padStart(2, '0')
  return { today: `${p.year}-${mm}-${String(p.day).padStart(2, '0')}`, monthStart: `${p.year}-${mm}-01` }
}

export interface CommissionRow {
  resource_id: string | null
  resource_name: string | null
  appointments: number
  base_cents: number
  commission_cents: number
}
export interface CommissionLine {
  closing_id: string
  event_id: string
  closed_at: string
  title: string
  base_cents: number
  commission_percent: number | null
  commission_cents: number
}
export interface CashSummary {
  day: string
  timezone: string
  closings: number
  discount_cents: number
  /** The bills closed that day only: the methods below add up to total_cents + packages_counter_cents + subscriptions_counter_cents. */
  total_cents: number
  cash_cents: number
  card_cents: number
  pix_cents: number
  other_cents: number
  /** Packages sold at the counter that day (migration 120): inside the methods above, not cancelled. */
  packages_counter_count: number
  packages_counter_cents: number
  /** Packages paid by Pix online that day: next to the deposits, not part of the counter. */
  packages_pix_count: number
  packages_pix_cents: number
  /** The first mensalidade of the subscriptions sold at the counter that day (migration 121): inside the methods above. */
  subscriptions_counter_count: number
  subscriptions_counter_cents: number
  /** Mensalidades received through the company's Asaas that day: next to the deposits, not part of the counter. */
  subscriptions_pix_count: number
  subscriptions_pix_cents: number
  deposits_paid_count: number
  deposits_paid_cents: number
  deposits_refunded_count: number
  deposits_refunded_cents: number
  cash_day: { id: string; opening_cents: number; counted_cents: number; cash_cents: number; difference_cents: number; note: string | null; closed_at: string } | null
}
export interface CashClosing {
  closing_id: string
  event_id: string
  closed_at: string
  title: string
  resource_name: string | null
  discount_cents: number
  deposit_cents: number
  total_cents: number
  payments: { method: string; cents: number }[]
}

type Db = SupabaseClient

async function call<T>(db: Db, fn: string, args: Record<string, unknown>): Promise<T> {
  const res = await db.rpc(fn, args)
  if (res.error) throw asCashError(res.error)
  return res.data as T
}

/** Postgres bigint may come back as a string; coerce defensively. */
const num = (v: unknown) => Number(v ?? 0)

export async function commissionSummary(db: Db, a: { accountId: string; actorId: string; from: string; to: string }): Promise<CommissionRow[]> {
  const rows = await call<CommissionRow[] | null>(db, 'booking_commission_summary', { p_account_id: a.accountId, p_actor_id: a.actorId, p_from: a.from, p_to: a.to })
  return (rows ?? []).map((r) => ({ ...r, appointments: num(r.appointments), base_cents: num(r.base_cents), commission_cents: num(r.commission_cents) }))
}

export async function commissionLines(db: Db, a: { accountId: string; actorId: string; from: string; to: string; resourceId: string }): Promise<CommissionLine[]> {
  const rows = await call<CommissionLine[] | null>(db, 'booking_commission_lines', {
    p_account_id: a.accountId,
    p_actor_id: a.actorId,
    p_from: a.from,
    p_to: a.to,
    p_resource_id: a.resourceId,
  })
  return (rows ?? []).map((r) => ({ ...r, base_cents: num(r.base_cents), commission_cents: num(r.commission_cents), commission_percent: r.commission_percent == null ? null : Number(r.commission_percent) }))
}

export async function cashSummary(db: Db, a: { accountId: string; actorId: string; day: string }): Promise<CashSummary> {
  return call<CashSummary>(db, 'booking_cash_summary', { p_account_id: a.accountId, p_actor_id: a.actorId, p_day: a.day })
}

export async function cashClosings(db: Db, a: { accountId: string; actorId: string; day: string }): Promise<CashClosing[]> {
  return (await call<CashClosing[] | null>(db, 'booking_cash_closings', { p_account_id: a.accountId, p_actor_id: a.actorId, p_day: a.day })) ?? []
}

export async function closeCashDay(
  db: Db,
  a: { accountId: string; actorId: string; day: string; openingCents: number; countedCents: number; note: string | null },
): Promise<unknown> {
  return call(db, 'booking_cash_close_day', {
    p_account_id: a.accountId,
    p_actor_id: a.actorId,
    p_day: a.day,
    p_opening_cents: a.openingCents,
    p_counted_cents: a.countedCents,
    p_note: a.note,
  })
}

export async function reopenCashDay(db: Db, a: { accountId: string; actorId: string; day: string }): Promise<unknown> {
  return call(db, 'booking_cash_reopen_day', { p_account_id: a.accountId, p_actor_id: a.actorId, p_day: a.day })
}
