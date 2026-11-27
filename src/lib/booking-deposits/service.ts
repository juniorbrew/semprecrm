// ============================================================
// Sinal por Pix (migration 117) — server side. Runs with the SERVICE-ROLE client: the public
// booking page and the Asaas webhook have no user session, so every query here is scoped by
// account_id taken from a row we already trust (the page, the settings found by the webhook
// token, the signed session), never from the request body.
//
// The rules (how much, who gets it back, what a charge read from Asaas means) are in core.ts.
// This file applies them, in an order that is safe to repeat:
//
//   every state change is ONE conditional UPDATE (… WHERE status = 'pending' …) that returns
//   the row it changed; whoever gets the row acts, everybody else stops. So a replayed webhook,
//   a poll and the sweep can run at the same time and the money moves once.
//
// The company's Asaas key is decrypted only inside `defaultDeps().client` and goes straight
// into the Asaas client; it is never returned, logged or put in an error.
// ============================================================

import { randomUUID } from 'node:crypto'

import type { SupabaseClient } from '@supabase/supabase-js'

import { getAppointment, setAppointmentStatus } from '@/lib/agenda/service'
import { todayIn } from '@/lib/agenda/ui'
import { decrypt } from '@/lib/whatsapp/encryption'

import {
  ASAAS_URLS,
  createTenantAsaas,
  describeDepositFailure,
  isAsaasEnv,
  type TenantAsaas,
} from './asaas'
import {
  decidePayment,
  depositCents,
  hashToken,
  outcomeOnCancel,
  tokenMatchesHash,
  TOKEN_RE,
  type CancelActor,
  type DepositMode,
  type DepositStatus,
  type PaymentVerdict,
} from './core'

// ------------------------------------------------------------
// Types and ports
// ------------------------------------------------------------

export interface PaymentSettings {
  account_id: string
  asaas_env: string | null
  asaas_key_enc: string | null
  webhook_token_hash: string | null
  asaas_webhook_id: string | null
  deposit_mode: DepositMode
  deposit_fixed_cents: number | null
  deposit_percent: number | null
  hold_minutes: number
}

export interface DepositRow {
  id: string
  account_id: string
  event_id: string
  contact_id: string | null
  asaas_payment_id: string
  asaas_customer_id: string
  cents: number
  status: DepositStatus
  pix_payload: string | null
  pix_qr: string | null
  expires_at: string
  paid_at: string | null
  refund_requested_at: string | null
  refunded_at: string | null
}

/** The few things this module needs from the outside; tests pass fakes. */
export interface DepositDeps {
  client(settings: PaymentSettings): TenantAsaas
  event(db: SupabaseClient, accountId: string, eventId: string): Promise<{ status: string } | null>
  setStatus(db: SupabaseClient, accountId: string, eventId: string, status: 'confirmed' | 'cancelled'): Promise<void>
  now(): Date
}

export function defaultDeps(): DepositDeps {
  return {
    client(settings) {
      if (!settings.asaas_key_enc || !isAsaasEnv(settings.asaas_env)) throw new Error('Asaas is not connected')
      return createTenantAsaas({ baseUrl: ASAAS_URLS[settings.asaas_env], apiKey: decrypt(settings.asaas_key_enc) })
    },
    event: (db, accountId, eventId) => getAppointment(db, accountId, eventId),
    setStatus: async (db, accountId, eventId, status) => {
      await setAppointmentStatus(db, { accountId, eventId, status }, db)
    },
    now: () => new Date(),
  }
}

const SETTINGS_COLUMNS =
  'account_id, asaas_env, asaas_key_enc, webhook_token_hash, asaas_webhook_id, deposit_mode, deposit_fixed_cents, deposit_percent, hold_minutes'
const DEPOSIT_COLUMNS =
  'id, account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, pix_payload, pix_qr, expires_at, paid_at, refund_requested_at, refunded_at'

const fail = (what: string, err: { code?: string } | null): never => {
  throw new Error(`${what} failed: ${err?.code ?? 'unknown'}`)
}

// ------------------------------------------------------------
// Reads
// ------------------------------------------------------------

export async function loadSettings(db: SupabaseClient, accountId: string): Promise<PaymentSettings | null> {
  const res = await db.from('booking_payment_settings').select(SETTINGS_COLUMNS).eq('account_id', accountId).maybeSingle()
  if (res.error) fail('payment settings read', res.error)
  return (res.data as PaymentSettings | null) ?? null
}

export async function getDeposit(db: SupabaseClient, accountId: string, eventId: string): Promise<DepositRow | null> {
  const res = await db.from('booking_deposits').select(DEPOSIT_COLUMNS).eq('account_id', accountId).eq('event_id', eventId).maybeSingle()
  if (res.error) fail('deposit read', res.error)
  return (res.data as DepositRow | null) ?? null
}

export async function getDepositsByEvent(db: SupabaseClient, accountId: string, eventIds: string[]): Promise<Map<string, DepositRow>> {
  const out = new Map<string, DepositRow>()
  if (!eventIds.length) return out
  const res = await db.from('booking_deposits').select(DEPOSIT_COLUMNS).eq('account_id', accountId).in('event_id', eventIds)
  if (res.error) fail('deposits read', res.error)
  for (const row of (res.data ?? []) as DepositRow[]) out.set(row.event_id, row)
  return out
}

/** The deposit a customer would pay for this service on this account: null when there is none. */
export async function quoteDeposit(
  db: SupabaseClient,
  accountId: string,
  serviceId: string,
): Promise<{ cents: number; settings: PaymentSettings; serviceName: string } | null> {
  const settings = await loadSettings(db, accountId)
  if (!settings?.asaas_key_enc || settings.deposit_mode === 'none') return null
  const svc = await db.from('agenda_services').select('name, price_cents').eq('account_id', accountId).eq('id', serviceId).maybeSingle()
  if (svc.error) fail('service read', svc.error)
  const row = svc.data as { name: string; price_cents: number | null } | null
  if (!row) return null
  const cents = depositCents(settings, row.price_cents)
  return cents > 0 ? { cents, settings, serviceName: row.name } : null
}

// ------------------------------------------------------------
// What the customer / staff are shown (no ids, no secrets)
// ------------------------------------------------------------

export interface DepositView {
  status: DepositStatus
  cents: number
  expires_at: string
  /** Only while pending: what the customer needs to pay. */
  pix_payload: string | null
  pix_qr: string | null
}

export function depositView(d: DepositRow): DepositView {
  const pending = d.status === 'pending'
  return {
    status: d.status,
    cents: d.cents,
    expires_at: d.expires_at,
    pix_payload: pending ? d.pix_payload : null,
    pix_qr: pending ? d.pix_qr : null,
  }
}

// ------------------------------------------------------------
// State changes (each one conditional, so it happens once)
// ------------------------------------------------------------

async function changeStatus(
  db: SupabaseClient,
  id: string,
  from: DepositStatus[],
  patch: Record<string, unknown>,
): Promise<boolean> {
  const res = await db.from('booking_deposits').update(patch).eq('id', id).in('status', from).select('id').maybeSingle()
  if (res.error) fail('deposit update', res.error)
  return !!res.data
}

/** A failed attempt moves the row to the back of the sweep queue (updated_at) so it cannot block the others. */
async function touch(db: SupabaseClient, id: string): Promise<void> {
  await db.from('booking_deposits').update({ updated_at: new Date().toISOString() }).eq('id', id)
}

async function settingsFor(db: SupabaseClient, accountId: string): Promise<PaymentSettings> {
  const s = await loadSettings(db, accountId)
  if (!s?.asaas_key_enc) throw new Error('Asaas is not connected')
  return s
}

/** The payment was made: pending (or expired by a late payment) -> paid, then the appointment. */
export async function markPaid(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<boolean> {
  const won = await changeStatus(db, dep.id, ['pending', 'expired'], { status: 'paid', paid_at: deps.now().toISOString() })
  if (!won) return false
  const ev = await deps.event(db, dep.account_id, dep.event_id)
  if (ev?.status === 'scheduled') {
    await deps.setStatus(db, dep.account_id, dep.event_id, 'confirmed')
  } else if (ev?.status === 'cancelled' || ev?.status === 'no_show' || !ev) {
    // Paid after the appointment was gone (a late payment of an expired hold): give it back.
    await refundDeposit(db, deps, { ...dep, status: 'paid', paid_at: deps.now().toISOString() })
  }
  return true
}

/** A paid deposit holds a confirmed appointment; confirms one that is still 'scheduled'. */
async function confirmIfScheduled(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<boolean> {
  const ev = await deps.event(db, dep.account_id, dep.event_id)
  if (ev?.status !== 'scheduled') return false
  await deps.setStatus(db, dep.account_id, dep.event_id, 'confirmed')
  return true
}

async function markRefunded(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<boolean> {
  return changeStatus(db, dep.id, ['paid'], { status: 'refunded', refunded_at: deps.now().toISOString() })
}

/** The company keeps a paid deposit (customer cancelled outside the window, or did not show up). */
export async function keepDeposit(db: SupabaseClient, dep: DepositRow): Promise<boolean> {
  const res = await db
    .from('booking_deposits')
    .update({ status: 'kept' })
    .eq('id', dep.id)
    .eq('status', 'paid')
    .is('refund_requested_at', null)
    .select('id')
    .maybeSingle()
  if (res.error) fail('deposit update', res.error)
  return !!res.data
}

/**
 * Asks Asaas to refund a paid deposit (Pix refund) and records it once Asaas says it is done.
 * The claim (refund_requested_at) is taken first, so two callers cannot both ask; if Asaas refuses,
 * the claim is dropped and the sweep tries again.
 */
export async function refundDeposit(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<'refunded' | 'requested' | 'skipped'> {
  const claim = await db
    .from('booking_deposits')
    .update({ refund_requested_at: deps.now().toISOString() })
    .eq('id', dep.id)
    .eq('status', 'paid')
    .is('refund_requested_at', null)
    .select('id')
    .maybeSingle()
  if (claim.error) fail('deposit update', claim.error)
  if (!claim.data) return 'skipped'

  const api = deps.client(await settingsFor(db, dep.account_id))
  try {
    await api.refundPayment(dep.asaas_payment_id, 'Devolução do sinal do agendamento')
  } catch (err) {
    // Maybe it was already refunded (a retry): read before giving up.
    const verdict = await readVerdict(api, dep).catch(() => null)
    if (verdict?.kind === 'refunded') {
      await markRefunded(db, deps, dep)
      return 'refunded'
    }
    if (verdict?.kind === 'refunding') return 'requested'
    await db.from('booking_deposits').update({ refund_requested_at: null }).eq('id', dep.id).eq('status', 'paid')
    throw err
  }
  const verdict = await readVerdict(api, dep)
  if (verdict.kind === 'refunded') {
    await markRefunded(db, deps, dep)
    return 'refunded'
  }
  return 'requested'
}

async function readVerdict(api: TenantAsaas, dep: DepositRow): Promise<PaymentVerdict> {
  return decidePayment(dep, await api.getPayment(dep.asaas_payment_id))
}

export type Reconciled = 'paid' | 'refunded' | 'unpaid' | 'gone' | 'mismatch' | 'none'

/**
 * Re-reads the charge from the company's own Asaas and applies what it says. This is the only door
 * the webhook, the customer's poll and the sweep use: nothing in a request body is believed.
 */
export async function reconcileDeposit(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<Reconciled> {
  const api = deps.client(await settingsFor(db, dep.account_id))
  const verdict = await readVerdict(api, dep)
  switch (verdict.kind) {
    case 'mismatch':
      console.error('[booking-deposits] charge does not match the deposit:', verdict.field, dep.id)
      return 'mismatch'
    case 'paid':
      if (dep.status === 'pending' || dep.status === 'expired') return (await markPaid(db, deps, dep)) ? 'paid' : 'none'
      // Already paid: make sure the appointment got confirmed (a failure after marking it paid is repaired here).
      if (dep.status === 'paid' && !dep.refund_requested_at) await confirmIfScheduled(db, deps, dep)
      return 'none'
    case 'refunded':
      if (dep.status === 'paid') return (await markRefunded(db, deps, dep)) ? 'refunded' : 'none'
      return 'none'
    case 'gone':
      return 'gone'
    default:
      return 'unpaid'
  }
}

/**
 * Pending deposit that will not be paid: delete the charge, then mark it expired. A payment that landed
 * in the meantime wins (Asaas refuses to delete a paid charge, and we read again before giving up).
 */
export async function voidDeposit(
  db: SupabaseClient,
  deps: DepositDeps,
  dep: DepositRow,
  /** Runs after the charge is gone and BEFORE the row is marked expired, so a failure here is retried by the next sweep. */
  beforeMark?: () => Promise<void>,
): Promise<'voided' | 'paid' | 'skipped'> {
  const api = deps.client(await settingsFor(db, dep.account_id))
  const before = await readVerdict(api, dep)
  if (before.kind === 'mismatch') {
    console.error('[booking-deposits] charge does not match the deposit:', before.field, dep.id)
    return 'skipped'
  }
  if (before.kind === 'paid') return (await markPaid(db, deps, dep)) ? 'paid' : 'skipped'
  try {
    await api.deletePayment(dep.asaas_payment_id)
  } catch (err) {
    const after = await readVerdict(api, dep).catch(() => null)
    if (after?.kind === 'paid') return (await markPaid(db, deps, dep)) ? 'paid' : 'skipped'
    throw err
  }
  if (beforeMark) await beforeMark()
  return (await changeStatus(db, dep.id, ['pending'], { status: 'expired' })) ? 'voided' : 'skipped'
}

/** The hold ran out: void the deposit and free the slot. */
export async function expireDeposit(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<'expired' | 'paid' | 'skipped'> {
  // The slot is freed BEFORE the deposit is marked expired: if freeing it fails, the deposit stays pending
  // and the next sweep tries again (an expired deposit of a still-scheduled appointment would never be looked at).
  const r = await voidDeposit(db, deps, dep, async () => {
    const ev = await deps.event(db, dep.account_id, dep.event_id)
    if (ev?.status === 'scheduled') await deps.setStatus(db, dep.account_id, dep.event_id, 'cancelled')
  })
  if (r !== 'voided') return r === 'paid' ? 'paid' : 'skipped'
  return 'expired'
}

/**
 * The appointment was cancelled: do what core.outcomeOnCancel says. The caller has cancelled the
 * appointment already (or, for 'keep', calls keepDeposit BEFORE cancelling, see cancelForClient).
 */
export async function settleOnCancel(
  db: SupabaseClient,
  deps: DepositDeps,
  input: { accountId: string; eventId: string; actor: CancelActor; withinWindow: boolean },
): Promise<'refund' | 'keep' | 'void' | 'none'> {
  const dep = await getDeposit(db, input.accountId, input.eventId)
  if (!dep) return 'none'
  const outcome = outcomeOnCancel(dep.status, input.actor, input.withinWindow)
  if (outcome === 'refund') await refundDeposit(db, deps, dep)
  else if (outcome === 'keep') await keepDeposit(db, dep)
  else if (outcome === 'void') await voidDeposit(db, deps, dep)
  return outcome
}

// ------------------------------------------------------------
// Charging at booking time
// ------------------------------------------------------------

function mobileFor(phone: string | null): string | null {
  const digits = (phone ?? '').replace(/\D/g, '')
  const local = digits.startsWith('55') && digits.length >= 12 ? digits.slice(2) : digits
  return /^[1-9][0-9]{9,10}$/.test(local) ? local : null
}

/** The customer's id in the COMPANY's Asaas: reused per (account, contact); the CPF is sent, never stored. */
async function ensureCustomer(
  db: SupabaseClient,
  api: TenantAsaas,
  accountId: string,
  contactId: string,
  cpf: string,
): Promise<string> {
  const known = await db.from('booking_asaas_customers').select('asaas_customer_id').eq('account_id', accountId).eq('contact_id', contactId).maybeSingle()
  if (known.error) fail('customer read', known.error)
  const existing = (known.data as { asaas_customer_id: string } | null)?.asaas_customer_id
  if (existing) return existing
  const contact = await db.from('contacts').select('name, phone').eq('account_id', accountId).eq('id', contactId).maybeSingle()
  if (contact.error) fail('contact read', contact.error)
  const c = contact.data as { name: string | null; phone: string | null } | null
  if (!c) throw new Error('contact not found')
  const created = await api.createCustomer({
    name: (c.name ?? '').trim().slice(0, 80) || 'Cliente',
    cpfCnpj: cpf,
    mobilePhone: mobileFor(c.phone),
    externalReference: contactId,
  })
  const saved = await db.from('booking_asaas_customers').upsert(
    { account_id: accountId, contact_id: contactId, asaas_customer_id: created.id },
    { onConflict: 'account_id,contact_id', ignoreDuplicates: true },
  )
  if (saved.error) fail('customer save', saved.error)
  return created.id
}

export type ChargeResult = { ok: true; deposit: DepositView } | { ok: false; message: string }

/**
 * Creates the Pix charge for a freshly booked appointment. On ANY failure the appointment is cancelled
 * at once (nothing stays reserved without its deposit) and the charge, if it was made, is deleted.
 * Calling it again for the same appointment returns the deposit that exists.
 */
export async function chargeDeposit(
  db: SupabaseClient,
  deps: DepositDeps,
  input: {
    accountId: string
    eventId: string
    contactId: string
    cents: number
    settings: PaymentSettings
    serviceName: string
    cpf: string
    timezone: string
  },
): Promise<ChargeResult> {
  const existing = await getDeposit(db, input.accountId, input.eventId)
  if (existing) return { ok: true, deposit: depositView(existing) }

  const api = deps.client(input.settings)
  const now = deps.now()
  let paymentId: string | null = null
  let stage: 'customer' | 'charge' | 'qr' = 'customer'
  try {
    const customer = await ensureCustomer(db, api, input.accountId, input.contactId, input.cpf)
    stage = 'charge'
    const payment = await api.createPixPayment({
      customer,
      value: input.cents / 100,
      dueDate: todayIn(input.timezone, now),
      description: `Sinal - ${input.serviceName}`.slice(0, 200),
      externalReference: input.eventId,
    })
    paymentId = payment.id
    stage = 'qr'
    const qr = await api.getPixQrCode(payment.id)
    const row: DepositRow = {
      id: randomUUID(),
      account_id: input.accountId,
      event_id: input.eventId,
      contact_id: input.contactId,
      asaas_payment_id: payment.id,
      asaas_customer_id: customer,
      cents: input.cents,
      status: 'pending',
      pix_payload: qr.payload,
      pix_qr: qr.encodedImage,
      expires_at: new Date(now.getTime() + input.settings.hold_minutes * 60_000).toISOString(),
      paid_at: null,
      refund_requested_at: null,
      refunded_at: null,
    }
    const saved = await db.from('booking_deposits').insert(row)
    if (saved.error) throw new Error(`deposit save failed: ${saved.error.code ?? 'unknown'}`)
    return { ok: true, deposit: depositView(row) }
  } catch (err) {
    if (paymentId) await api.deletePayment(paymentId).catch(() => undefined)
    await deps.setStatus(db, input.accountId, input.eventId, 'cancelled').catch(() => undefined)
    // No key, no CPF and no body in the log: only where it failed.
    console.error('[booking-deposits] charge failed at', stage, err instanceof Error ? err.name : 'error')
    return { ok: false, message: describeDepositFailure(err, stage).message }
  }
}

// ------------------------------------------------------------
// The sweep (every tick)
// ------------------------------------------------------------

export interface SweepResult {
  expired: number
  deposits_paid: number
  refunded: number
  kept: number
  deposit_errors: number
}

/** The tick has 55 s; each Asaas call can take 15, so the sweep stops starting new work after `budgetMs`. */
export async function sweepDeposits(db: SupabaseClient, deps: DepositDeps, limit = 50, budgetMs = 35_000): Promise<SweepResult> {
  const started = Date.now()
  const out: SweepResult = { expired: 0, deposits_paid: 0, refunded: 0, kept: 0, deposit_errors: 0 }
  const list = await db.rpc('booking_deposits_to_settle', { p_limit: limit })
  if (list.error) fail('sweep list', list.error)
  const rows = (list.data ?? []) as { id: string; account_id: string; reason: string }[]
  for (const item of rows) {
    if (Date.now() - started > budgetMs) break
    try {
      const res = await db.from('booking_deposits').select(DEPOSIT_COLUMNS).eq('id', item.id).eq('account_id', item.account_id).maybeSingle()
      if (res.error) fail('deposit read', res.error)
      const dep = res.data as DepositRow | null
      if (!dep) continue
      if (item.reason === 'expired') {
        const r = await expireDeposit(db, deps, dep)
        if (r === 'expired') out.expired += 1
        else if (r === 'paid') out.deposits_paid += 1
        else await touch(db, dep.id)
      } else if (item.reason === 'orphan') {
        const r = await voidDeposit(db, deps, dep)
        if (r === 'voided') out.expired += 1
        else if (r === 'paid') out.deposits_paid += 1
        else await touch(db, dep.id)
      } else if (item.reason === 'refund') {
        const r = await refundDeposit(db, deps, dep)
        if (r === 'refunded') out.refunded += 1
      } else if (item.reason === 'keep') {
        if (await keepDeposit(db, dep)) out.kept += 1
      } else if (item.reason === 'confirm') {
        if (await confirmIfScheduled(db, deps, dep)) out.deposits_paid += 1
      } else if (item.reason === 'refund_check') {
        if ((await reconcileDeposit(db, deps, dep)) === 'refunded') out.refunded += 1
        else await touch(db, dep.id)
      }
    } catch (err) {
      out.deposit_errors += 1
      console.error('[booking-deposits] sweep failed:', item.reason, err instanceof Error ? err.name : 'error')
      await touch(db, item.id).catch(() => undefined)
    }
  }
  return out
}

// ------------------------------------------------------------
// The webhook (POST /api/agendar/pagamento/[token])
// ------------------------------------------------------------

const PAYMENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export type WebhookOutcome = { status: 200; body: { ok: true; action?: Reconciled; ignored?: true } } | { status: 401 | 500; body: { error: string } }

/**
 * `urlToken` is the path segment, `headerToken` the `asaas-access-token` header. Both must be the account's
 * token (compared as SHA-256 in constant time). The body only says WHICH charge to look at; the charge is
 * read again from that company's own Asaas and must match our deposit before anything changes.
 */
export async function handlePaymentWebhook(
  db: SupabaseClient,
  deps: DepositDeps,
  input: { urlToken: string | null; headerToken: string | null; body: unknown },
): Promise<WebhookOutcome> {
  const unauthorized: WebhookOutcome = { status: 401, body: { error: 'unauthorized' } }
  if (!input.urlToken || !TOKEN_RE.test(input.urlToken)) return unauthorized
  const found = await db.from('booking_payment_settings').select('account_id, webhook_token_hash').eq('webhook_token_hash', hashToken(input.urlToken)).maybeSingle()
  if (found.error) return { status: 500, body: { error: 'lookup failed' } }
  const settings = found.data as { account_id: string; webhook_token_hash: string } | null
  if (!settings || !tokenMatchesHash(input.urlToken, settings.webhook_token_hash) || !tokenMatchesHash(input.headerToken, settings.webhook_token_hash)) {
    return unauthorized
  }

  const payment = (input.body as { payment?: { id?: unknown } } | null)?.payment
  const paymentId = typeof payment?.id === 'string' && PAYMENT_ID_RE.test(payment.id) ? payment.id : null
  if (!paymentId) return { status: 200, body: { ok: true, ignored: true } }

  try {
    const res = await db
      .from('booking_deposits')
      .select(DEPOSIT_COLUMNS)
      .eq('account_id', settings.account_id)
      .eq('asaas_payment_id', paymentId)
      .maybeSingle()
    if (res.error) return { status: 500, body: { error: 'lookup failed' } }
    if (!res.data) return { status: 200, body: { ok: true, ignored: true } }
    const action = await reconcileDeposit(db, deps, res.data as DepositRow)
    return { status: 200, body: { ok: true, action } }
  } catch (err) {
    // Asaas retries a 500; a charge that does not match answers 200 above (it would fail the same way again).
    console.error('[booking-deposits] webhook failed:', err instanceof Error ? err.name : 'error')
    return { status: 500, body: { error: 'processing failed' } }
  }
}
