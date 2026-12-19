// ============================================================
// Assinatura mensal (migration 121) — server side, no Asaas here (that is payments.ts).
//
// Staff reads go through the USER's client (RLS: agent+ of the account, no Pix columns, no Asaas ids). Every write, and the
// reads of the public booking page, use the service-role client AFTER the route checked the role / the signed session: the
// account and the actor always come from the session or from a row we already trust, never from the request body. The database
// functions check the role again and keep the sums honest (see 121_booking_subscriptions.sql).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { SUBSCRIPTION_ERRORS, subscriptionState, type PlanInput, type SubscriptionState, type SubscriptionStatus } from './core'

export class SubscriptionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'SubscriptionError'
  }
}

export function asSubscriptionError(err: { code?: string | null; message?: string | null }): SubscriptionError {
  const known = err.code ? SUBSCRIPTION_ERRORS[err.code] : undefined
  if (known) {
    if (err.code === '42501' && /read_only_account/.test(err.message ?? '')) return new SubscriptionError('A conta está em modo somente leitura.', 402)
    return new SubscriptionError(known.message, known.status)
  }
  // 23514: a CHECK / trigger of the catalog (a service of another company, a repeated service...).
  if (err.code === '23514') return new SubscriptionError('Dados inválidos. Revise os serviços e as quantidades do plano.', 400)
  return new SubscriptionError('Não foi possível concluir. Tente novamente.', 500)
}

type Db = SupabaseClient
type Item = { service_id: string; qty: number }

// ------------------------------------------------------------
// Catalog
// ------------------------------------------------------------

export interface PlanRow {
  id: string
  name: string
  price_cents: number
  items: Item[]
  on_page: boolean
  active: boolean
}
const PLAN_COLUMNS = 'id, name, price_cents, items, on_page, active'

export async function listPlans(db: Db, accountId: string, opts: { onlyActive?: boolean } = {}): Promise<PlanRow[]> {
  let q = db.from('booking_subscription_plans').select(PLAN_COLUMNS).eq('account_id', accountId).order('created_at', { ascending: false }).limit(200)
  if (opts.onlyActive) q = q.eq('active', true)
  const res = await q
  if (res.error) throw asSubscriptionError(res.error)
  return (res.data ?? []) as unknown as PlanRow[]
}

export async function createPlan(db: Db, accountId: string, input: PlanInput): Promise<PlanRow> {
  const res = await db.from('booking_subscription_plans').insert({ ...input, account_id: accountId }).select(PLAN_COLUMNS).single()
  if (res.error) throw asSubscriptionError(res.error)
  return res.data as unknown as PlanRow
}

export async function updatePlan(db: Db, accountId: string, id: string, patch: Partial<PlanInput>): Promise<PlanRow> {
  if (Object.keys(patch).length === 0) throw new SubscriptionError('Nada para alterar.', 400)
  const res = await db.from('booking_subscription_plans').update(patch).eq('id', id).eq('account_id', accountId).select(PLAN_COLUMNS).maybeSingle()
  if (res.error) throw asSubscriptionError(res.error)
  if (!res.data) throw new SubscriptionError('Plano não encontrado.', 404)
  return res.data as unknown as PlanRow
}

// ------------------------------------------------------------
// This month's sessions of some contracts: the package whose period is running now
// ------------------------------------------------------------

export interface MonthItem {
  service: string
  qty: number
  used: number
  remaining: number
}

async function currentMonthItems(db: Db, accountId: string, subscriptionIds: string[], now: Date): Promise<Map<string, MonthItem[]>> {
  const out = new Map<string, MonthItem[]>()
  if (!subscriptionIds.length) return out
  const pk = await db
    .from('booking_client_packages')
    .select('id, subscription_id, period_start, expires_at')
    .eq('account_id', accountId)
    .eq('status', 'active')
    .in('subscription_id', subscriptionIds)
  if (pk.error) throw asSubscriptionError(pk.error)
  const running = ((pk.data ?? []) as { id: string; subscription_id: string; period_start: string | null; expires_at: string | null }[]).filter(
    (p) => p.expires_at && Date.parse(p.expires_at) > now.getTime() && (!p.period_start || Date.parse(p.period_start) <= now.getTime()),
  )
  if (!running.length) return out
  const [items, services] = await Promise.all([
    db.from('booking_client_package_items').select('client_package_id, service_id, qty, used').eq('account_id', accountId).in('client_package_id', running.map((p) => p.id)),
    db.from('agenda_services').select('id, name').eq('account_id', accountId),
  ])
  if (items.error) throw asSubscriptionError(items.error)
  if (services.error) throw asSubscriptionError(services.error)
  const name = new Map(((services.data ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]))
  const subOf = new Map(running.map((p) => [p.id, p.subscription_id]))
  for (const i of (items.data ?? []) as { client_package_id: string; service_id: string; qty: number; used: number }[]) {
    const sub = subOf.get(i.client_package_id)
    if (!sub) continue
    const list = out.get(sub) ?? []
    list.push({ service: name.get(i.service_id) ?? 'Serviço', qty: i.qty, used: i.used, remaining: i.qty - i.used })
    out.set(sub, list)
  }
  return out
}

// ------------------------------------------------------------
// Subscribers (staff view: no Pix text, no Asaas ids)
// ------------------------------------------------------------

export interface SubscriberRow {
  id: string
  contact_id: string | null
  contact_name: string | null
  contact_phone: string | null
  name: string
  price_cents: number
  source: 'counter' | 'pix'
  status: SubscriptionStatus
  state: SubscriptionState
  sold_at: string
  /** The next due date: the end of the period already paid. */
  current_period_end: string | null
  cancel_reason: string | null
  /** This month's sessions. */
  items: MonthItem[]
}

interface SubscriberDb {
  id: string
  contact_id: string | null
  name: string
  price_cents: number
  source: 'counter' | 'pix'
  status: SubscriptionStatus
  sold_at: string
  current_period_end: string | null
  cancel_reason: string | null
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)

export async function listSubscribers(db: Db, accountId: string, opts: { q?: string; now?: Date; limit?: number } = {}): Promise<SubscriberRow[]> {
  const now = opts.now ?? new Date()
  let contactIds: string[] | null = null
  // The search text goes inside a PostgREST filter string: its separators are plain spaces here.
  const q = (opts.q ?? '').replace(/[,()"]/g, ' ').trim().slice(0, 60)
  if (q) {
    const found = await db.from('contacts').select('id').eq('account_id', accountId).or(`name.ilike.%${escapeLike(q)}%,phone.ilike.%${escapeLike(q)}%`).limit(100)
    if (found.error) throw asSubscriptionError(found.error)
    contactIds = ((found.data ?? []) as { id: string }[]).map((c) => c.id)
    if (!contactIds.length) return []
  }
  let query = db
    .from('booking_subscriptions')
    .select('id, contact_id, name, price_cents, source, status, sold_at, current_period_end, cancel_reason')
    .eq('account_id', accountId)
    .order('sold_at', { ascending: false })
    .limit(opts.limit ?? 100)
  if (contactIds) query = query.in('contact_id', contactIds)
  const res = await query
  if (res.error) throw asSubscriptionError(res.error)
  const rows = (res.data ?? []) as unknown as SubscriberDb[]
  if (!rows.length) return []
  const contacts = [...new Set(rows.map((r) => r.contact_id).filter((x): x is string => !!x))]
  const [people, month] = await Promise.all([
    contacts.length ? db.from('contacts').select('id, name, phone').eq('account_id', accountId).in('id', contacts) : Promise.resolve({ data: [], error: null }),
    currentMonthItems(db, accountId, rows.map((r) => r.id), now),
  ])
  if (people.error) throw asSubscriptionError(people.error)
  const person = new Map(((people.data ?? []) as { id: string; name: string | null; phone: string | null }[]).map((p) => [p.id, p]))
  return rows.map((r) => {
    const who = r.contact_id ? person.get(r.contact_id) : undefined
    return {
      ...r,
      contact_name: who?.name ?? null,
      contact_phone: who?.phone ?? null,
      state: subscriptionState(r, now),
      items: month.get(r.id) ?? [],
    }
  })
}

// ------------------------------------------------------------
// What the customer sees (booking page): no ids of Asaas, the Pix text only while pending
// ------------------------------------------------------------

export interface PublicPlan {
  id: string
  name: string
  price_cents: number
  items: { service: string; qty: number }[]
}

export async function publicPlans(db: Db, accountId: string): Promise<PublicPlan[]> {
  const list = (await listPlans(db, accountId, { onlyActive: true })).filter((p) => p.on_page)
  if (!list.length) return []
  const services = await db.from('agenda_services').select('id, name').eq('account_id', accountId)
  if (services.error) throw asSubscriptionError(services.error)
  const name = new Map(((services.data ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]))
  return list.map((p) => ({ id: p.id, name: p.name, price_cents: p.price_cents, items: p.items.map((i) => ({ service: name.get(i.service_id) ?? 'Serviço', qty: i.qty })) }))
}

export interface MySubscription {
  id: string
  name: string
  price_cents: number
  state: SubscriptionState
  current_period_end: string | null
  first_pay_expires_at: string | null
  /** This month's sessions. */
  items: MonthItem[]
}

/** The customer's own contracts: the open ones, those waiting for the first Pix and the cancelled ones whose month still runs. */
export async function listMySubscriptions(db: Db, accountId: string, contactId: string, now: Date = new Date()): Promise<MySubscription[]> {
  const res = await db
    .from('booking_subscriptions')
    .select('id, name, price_cents, status, current_period_end, first_pay_expires_at')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .in('status', ['pending', 'active', 'cancel_pending', 'cancelled'])
    .order('sold_at', { ascending: false })
    .limit(30)
  if (res.error) throw asSubscriptionError(res.error)
  const rows = (res.data ?? []) as unknown as { id: string; name: string; price_cents: number; status: SubscriptionStatus; current_period_end: string | null; first_pay_expires_at: string | null }[]
  const visible = rows
    .map((r) => ({ ...r, state: subscriptionState(r, now) }))
    // A Pix whose time ran out is cancelled by the sweep within a minute: do not show it meanwhile. Old cancelled contracts are history.
    .filter((r) => r.state !== 'cancelled' && (r.state !== 'pending' || !r.first_pay_expires_at || Date.parse(r.first_pay_expires_at) > now.getTime()))
  if (!visible.length) return []
  const month = await currentMonthItems(db, accountId, visible.map((r) => r.id), now)
  return visible.map((r) => ({
    id: r.id,
    name: r.name,
    price_cents: r.price_cents,
    state: r.state,
    current_period_end: r.current_period_end,
    first_pay_expires_at: r.first_pay_expires_at,
    items: month.get(r.id) ?? [],
  }))
}
