// ============================================================
// Pacotes de sessões (migration 120) — server side, no Asaas here (that is payments.ts).
//
// Staff reads go through the USER's client (RLS: agent+ of the account, no Pix columns). Every write, and the reads of the
// public booking page, use the service-role client AFTER the route checked the role / the signed session: the account and
// the actor always come from the session or from a row we already trust, never from the request body. The database
// functions check the role again and keep the sums honest (see 120_booking_packages.sql).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { packageState, PACKAGE_ERRORS, type PackageInput, type PackageState } from './core'

export class PackageError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'PackageError'
  }
}

export function asPackageError(err: { code?: string | null; message?: string | null }): PackageError {
  const known = err.code ? PACKAGE_ERRORS[err.code] : undefined
  if (known) {
    if (err.code === '42501' && /read_only_account/.test(err.message ?? '')) return new PackageError('A conta está em modo somente leitura.', 402)
    return new PackageError(known.message, known.status)
  }
  // 23514: a CHECK / trigger of the catalog (a service of another company, a repeated service...).
  if (err.code === '23514') return new PackageError('Dados inválidos. Revise os serviços e as quantidades do pacote.', 400)
  return new PackageError('Não foi possível concluir. Tente novamente.', 500)
}

type Db = SupabaseClient

// ------------------------------------------------------------
// Catalog
// ------------------------------------------------------------

export interface CatalogRow {
  id: string
  name: string
  price_cents: number
  validity_days: number | null
  items: { service_id: string; qty: number }[]
  on_page: boolean
  active: boolean
}
const CATALOG_COLUMNS = 'id, name, price_cents, validity_days, items, on_page, active'

export async function listCatalog(db: Db, accountId: string, opts: { onlyActive?: boolean } = {}): Promise<CatalogRow[]> {
  let q = db.from('booking_packages').select(CATALOG_COLUMNS).eq('account_id', accountId).order('created_at', { ascending: false }).limit(200)
  if (opts.onlyActive) q = q.eq('active', true)
  const res = await q
  if (res.error) throw asPackageError(res.error)
  return (res.data ?? []) as unknown as CatalogRow[]
}

export async function createCatalogPackage(db: Db, accountId: string, input: PackageInput): Promise<CatalogRow> {
  const res = await db.from('booking_packages').insert({ ...input, account_id: accountId }).select(CATALOG_COLUMNS).single()
  if (res.error) throw asPackageError(res.error)
  return res.data as unknown as CatalogRow
}

export async function updateCatalogPackage(db: Db, accountId: string, id: string, patch: Partial<PackageInput>): Promise<CatalogRow> {
  if (Object.keys(patch).length === 0) throw new PackageError('Nada para alterar.', 400)
  const res = await db.from('booking_packages').update(patch).eq('id', id).eq('account_id', accountId).select(CATALOG_COLUMNS).maybeSingle()
  if (res.error) throw asPackageError(res.error)
  if (!res.data) throw new PackageError('Pacote não encontrado.', 404)
  return res.data as unknown as CatalogRow
}

// ------------------------------------------------------------
// Sold packages (staff view: no Pix text, no Asaas ids)
// ------------------------------------------------------------

export interface SoldItem {
  id: string
  service_id: string
  service: string
  qty: number
  used: number
  session_value_cents: number
}
export interface SoldPackage {
  id: string
  contact_id: string | null
  contact_name: string | null
  contact_phone: string | null
  name: string
  price_cents: number
  status: PackageState
  source: 'counter' | 'pix'
  sold_at: string
  expires_at: string | null
  cancel_reason: string | null
  items: SoldItem[]
}

interface SoldRow {
  id: string
  contact_id: string | null
  name: string
  price_cents: number
  status: 'pending' | 'active' | 'cancelled'
  source: 'counter' | 'pix'
  sold_at: string
  expires_at: string | null
  cancel_reason: string | null
}

/** `ilike` wildcards typed by a person are plain text here. */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)

export async function listSold(db: Db, accountId: string, opts: { q?: string; now?: Date; limit?: number } = {}): Promise<SoldPackage[]> {
  const now = opts.now ?? new Date()
  let contactIds: string[] | null = null
  // The search text goes inside a PostgREST filter string: its separators are plain spaces here.
  const q = (opts.q ?? '').replace(/[,()"]/g, ' ').trim().slice(0, 60)
  if (q) {
    const found = await db
      .from('contacts')
      .select('id')
      .eq('account_id', accountId)
      .or(`name.ilike.%${escapeLike(q)}%,phone.ilike.%${escapeLike(q)}%`)
      .limit(100)
    if (found.error) throw asPackageError(found.error)
    contactIds = ((found.data ?? []) as { id: string }[]).map((c) => c.id)
    if (!contactIds.length) return []
  }
  let query = db
    .from('booking_client_packages')
    .select('id, contact_id, name, price_cents, status, source, sold_at, expires_at, cancel_reason')
    .eq('account_id', accountId)
    // The monthly packages of a subscription are shown with the subscription, not as sales.
    .neq('source', 'subscription')
    .order('sold_at', { ascending: false })
    .limit(opts.limit ?? 100)
  if (contactIds) query = query.in('contact_id', contactIds)
  const res = await query
  if (res.error) throw asPackageError(res.error)
  const rows = (res.data ?? []) as unknown as SoldRow[]
  if (!rows.length) return []

  const ids = rows.map((r) => r.id)
  const contacts = [...new Set(rows.map((r) => r.contact_id).filter((x): x is string => !!x))]
  const [items, people, services] = await Promise.all([
    db.from('booking_client_package_items').select('id, client_package_id, service_id, qty, used, session_value_cents').eq('account_id', accountId).in('client_package_id', ids),
    contacts.length ? db.from('contacts').select('id, name, phone').eq('account_id', accountId).in('id', contacts) : Promise.resolve({ data: [], error: null }),
    db.from('agenda_services').select('id, name').eq('account_id', accountId),
  ])
  if (items.error) throw asPackageError(items.error)
  if (people.error) throw asPackageError(people.error)
  if (services.error) throw asPackageError(services.error)
  const serviceName = new Map(((services.data ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]))
  const person = new Map(((people.data ?? []) as { id: string; name: string | null; phone: string | null }[]).map((p) => [p.id, p]))
  const byPackage = new Map<string, (SoldItem & { client_package_id: string })[]>()
  for (const i of (items.data ?? []) as unknown as { id: string; client_package_id: string; service_id: string; qty: number; used: number; session_value_cents: number }[]) {
    const list = byPackage.get(i.client_package_id) ?? []
    list.push({ ...i, service: serviceName.get(i.service_id) ?? 'Serviço' })
    byPackage.set(i.client_package_id, list)
  }
  return rows.map((r) => {
    const list = byPackage.get(r.id) ?? []
    const who = r.contact_id ? person.get(r.contact_id) : undefined
    return {
      id: r.id,
      contact_id: r.contact_id,
      contact_name: who?.name ?? null,
      contact_phone: who?.phone ?? null,
      name: r.name,
      price_cents: r.price_cents,
      status: packageState(r, list, now),
      source: r.source,
      sold_at: r.sold_at,
      expires_at: r.expires_at,
      cancel_reason: r.cancel_reason,
      items: list.map(({ client_package_id: _c, ...i }) => {
        void _c
        return i
      }),
    }
  })
}

// ------------------------------------------------------------
// Writes (service role, after the route checked the role)
// ------------------------------------------------------------

export interface PackageSaleRow {
  id: string
  status: string
  price_cents: number
}

export async function sellAtCounter(
  db: Db,
  input: { accountId: string; actorId: string; contactId: string; packageId: string; payments: { method: string; cents: number }[] },
): Promise<PackageSaleRow> {
  const res = await db.rpc('booking_package_sell_counter', {
    p_account_id: input.accountId,
    p_actor_id: input.actorId,
    p_contact_id: input.contactId,
    p_package_id: input.packageId,
    p_payments: input.payments,
  })
  if (res.error) throw asPackageError(res.error)
  const row = res.data as PackageSaleRow
  return { id: row.id, status: row.status, price_cents: row.price_cents }
}

/** Cancels an ACTIVE package (the money goes back outside). A pending Pix goes through payments.cancelPackage first. */
export async function cancelActive(db: Db, input: { accountId: string; actorId: string; id: string; reason: string }): Promise<void> {
  const res = await db.rpc('booking_package_cancel', {
    p_account_id: input.accountId,
    p_actor_id: input.actorId,
    p_id: input.id,
    p_reason: input.reason,
  })
  if (res.error) throw asPackageError(res.error)
}

// ------------------------------------------------------------
// Sessions a client can use (closing, booking page)
// ------------------------------------------------------------

export interface UsableItem {
  item_id: string
  client_package_id: string
  package_name: string
  qty: number
  used: number
  remaining: number
  expires_at: string | null
  session_value_cents: number
}

/** The sessions this client may use for this service now. The first one is the package that expires first. */
export async function usableItems(db: Db, accountId: string, contactId: string | null, serviceId: string | null): Promise<UsableItem[]> {
  if (!contactId || !serviceId) return []
  const res = await db.rpc('booking_contact_package_items', { p_account_id: accountId, p_contact_id: contactId, p_service_id: serviceId })
  if (res.error) throw asPackageError(res.error)
  return ((res.data ?? []) as UsableItem[]).map((r) => ({ ...r, qty: Number(r.qty), used: Number(r.used), remaining: Number(r.remaining), session_value_cents: Number(r.session_value_cents) }))
}

// ------------------------------------------------------------
// What the customer sees (booking page): no ids of Asaas, the Pix text only while pending
// ------------------------------------------------------------

export interface PublicPackage {
  id: string
  name: string
  price_cents: number
  validity_days: number | null
  items: { service: string; qty: number }[]
}

export async function publicCatalog(db: Db, accountId: string): Promise<PublicPackage[]> {
  const list = (await listCatalog(db, accountId, { onlyActive: true })).filter((p) => p.on_page)
  if (!list.length) return []
  const services = await db.from('agenda_services').select('id, name').eq('account_id', accountId)
  if (services.error) throw asPackageError(services.error)
  const name = new Map(((services.data ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]))
  return list.map((p) => ({
    id: p.id,
    name: p.name,
    price_cents: p.price_cents,
    validity_days: p.validity_days,
    items: p.items.map((i) => ({ service: name.get(i.service_id) ?? 'Serviço', qty: i.qty })),
  }))
}

export interface MyPackage {
  id: string
  name: string
  status: PackageState
  expires_at: string | null
  pay_expires_at: string | null
  items: { service: string; qty: number; used: number; remaining: number }[]
}

/** The customer's own packages: active (with what is left), waiting for the Pix, and the last expired / used up ones. */
export async function listMyPackages(db: Db, accountId: string, contactId: string, now: Date = new Date()): Promise<MyPackage[]> {
  const res = await db
    .from('booking_client_packages')
    .select('id, name, status, expires_at, pay_expires_at')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .neq('source', 'subscription')
    .in('status', ['pending', 'active'])
    .order('sold_at', { ascending: false })
    .limit(30)
  if (res.error) throw asPackageError(res.error)
  const rows = (res.data ?? []) as unknown as { id: string; name: string; status: 'pending' | 'active'; expires_at: string | null; pay_expires_at: string | null }[]
  if (!rows.length) return []
  const [items, services] = await Promise.all([
    db.from('booking_client_package_items').select('client_package_id, service_id, qty, used').eq('account_id', accountId).in('client_package_id', rows.map((r) => r.id)),
    db.from('agenda_services').select('id, name').eq('account_id', accountId),
  ])
  if (items.error) throw asPackageError(items.error)
  if (services.error) throw asPackageError(services.error)
  const name = new Map(((services.data ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]))
  const by = new Map<string, { service: string; qty: number; used: number; remaining: number }[]>()
  for (const i of (items.data ?? []) as { client_package_id: string; service_id: string; qty: number; used: number }[]) {
    const list = by.get(i.client_package_id) ?? []
    list.push({ service: name.get(i.service_id) ?? 'Serviço', qty: i.qty, used: i.used, remaining: i.qty - i.used })
    by.set(i.client_package_id, list)
  }
  return rows
    .map((r) => ({ ...r, items: by.get(r.id) ?? [] }))
    .map((r) => ({ id: r.id, name: r.name, status: packageState(r, r.items, now), expires_at: r.expires_at, pay_expires_at: r.pay_expires_at, items: r.items }))
    // A pending Pix whose time ran out is cancelled by the sweep within a minute: do not show it meanwhile.
    .filter((r) => r.status !== 'pending' || !r.pay_expires_at || Date.parse(r.pay_expires_at) > now.getTime())
}

/**
 * The services this client's valid packages cover right now: sessions left MINUS the client's future scheduled / confirmed
 * bookings of that service that have no deposit (each one already holds a session) must be above zero. So 1 session and 2
 * bookings: the second one is not covered and asks for the deposit. SQL (booking_deposits_to_settle) applies the same rule.
 */
export async function coveredServiceIds(db: Db, accountId: string, contactId: string | null, now: Date = new Date()): Promise<string[]> {
  if (!contactId) return []
  const pk = await db.from('booking_client_packages').select('id, expires_at').eq('account_id', accountId).eq('contact_id', contactId).eq('status', 'active')
  if (pk.error) throw asPackageError(pk.error)
  const live = ((pk.data ?? []) as { id: string; expires_at: string | null }[]).filter((p) => !p.expires_at || Date.parse(p.expires_at) > now.getTime()).map((p) => p.id)
  if (!live.length) return []
  const items = await db.from('booking_client_package_items').select('service_id, qty, used').eq('account_id', accountId).in('client_package_id', live)
  if (items.error) throw asPackageError(items.error)
  const left = new Map<string, number>()
  for (const i of (items.data ?? []) as { service_id: string; qty: number; used: number }[]) left.set(i.service_id, (left.get(i.service_id) ?? 0) + Math.max(0, i.qty - i.used))
  const services = [...left.keys()]
  if (!services.length) return []

  const evs = await db
    .from('calendar_events')
    .select('id, service_id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .in('service_id', services)
    .in('status', ['scheduled', 'confirmed'])
    .gt('starts_at', now.toISOString())
  if (evs.error) throw asPackageError(evs.error)
  const events = (evs.data ?? []) as { id: string; service_id: string }[]
  const withDeposit = new Set<string>()
  if (events.length) {
    const deps = await db.from('booking_deposits').select('event_id').eq('account_id', accountId).in('event_id', events.map((e) => e.id))
    if (deps.error) throw asPackageError(deps.error)
    for (const d of (deps.data ?? []) as { event_id: string }[]) withDeposit.add(d.event_id)
  }
  const held = new Map<string, number>()
  for (const e of events) if (!withDeposit.has(e.id)) held.set(e.service_id, (held.get(e.service_id) ?? 0) + 1)
  return services.filter((id) => (left.get(id) ?? 0) > (held.get(id) ?? 0))
}
