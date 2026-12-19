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
import { AUDIT_ACTIONS, logAudit } from '@/lib/audit'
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
  outcomeOnCancel,
  PATH_ID_RE,
  tokenMatchesHash,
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
  webhook_path_id: string | null
  version: number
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
  refund_first_requested_at: string | null
  refunded_at: string | null
  cancel_decision: 'refund' | 'keep' | null
  last_checked_at: string | null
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
  'account_id, asaas_env, asaas_key_enc, webhook_token_hash, webhook_path_id, version, asaas_webhook_id, deposit_mode, deposit_fixed_cents, deposit_percent, hold_minutes'
const DEPOSIT_COLUMNS =
  'id, account_id, event_id, contact_id, asaas_payment_id, asaas_customer_id, cents, status, pix_payload, pix_qr, expires_at, paid_at, refund_requested_at, refund_first_requested_at, refunded_at, cancel_decision, last_checked_at'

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

export async function settingsFor(db: SupabaseClient, accountId: string): Promise<PaymentSettings> {
  const s = await loadSettings(db, accountId)
  if (!s?.asaas_key_enc) throw new Error('Asaas is not connected')
  return s
}

async function getDepositById(db: SupabaseClient, id: string): Promise<DepositRow | null> {
  const res = await db.from('booking_deposits').select(DEPOSIT_COLUMNS).eq('id', id).maybeSingle()
  if (res.error) fail('deposit read', res.error)
  return (res.data as DepositRow | null) ?? null
}

/** A closed bill (completed + open closing) is settled at the counter: no refund moves behind it. Reopen first. */
export async function hasOpenClosing(db: SupabaseClient, accountId: string, eventId: string): Promise<boolean> {
  const res = await db.from('booking_closings').select('id').eq('account_id', accountId).eq('event_id', eventId).is('reopened_at', null).limit(1)
  if (res.error) fail('closing read', res.error)
  return (res.data ?? []).length > 0
}

/** Who cancelled decides the money BEFORE the appointment is cancelled, so no retry or sweep can undo it. */
export async function setDecision(db: SupabaseClient, depId: string, decision: 'refund' | 'keep' | null): Promise<void> {
  const res = await db.from('booking_deposits').update({ cancel_decision: decision }).eq('id', depId)
  if (res.error) fail('deposit update', res.error)
}

/** 42501 read_only_account (trial ended / payment overdue): the agenda cannot be changed until the account is paid. */
export function isReadOnlyError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null
  return e?.code === 'read_only' || (typeof e?.message === 'string' && /read_only/.test(e.message))
}

export const CHECK_GAP_MS = 8_000

/**
 * At most one read of Asaas per deposit every 8 s from the customer's screen. The claim is a compare-and-swap on
 * last_checked_at, so parallel polls cannot both read. (The webhook and the sweep do not use it.)
 */
export async function claimCheck(db: SupabaseClient, dep: DepositRow, now: Date): Promise<boolean> {
  if (dep.last_checked_at && now.getTime() - Date.parse(dep.last_checked_at) < CHECK_GAP_MS) return false
  const q = db.from('booking_deposits').update({ last_checked_at: now.toISOString() }).eq('id', dep.id).eq('status', 'pending')
  const res = await (dep.last_checked_at ? q.eq('last_checked_at', dep.last_checked_at) : q.is('last_checked_at', null)).select('id').maybeSingle()
  if (res.error) fail('deposit update', res.error)
  return !!res.data
}

/**
 * The payment was made: pending (or expired by a late payment) -> paid, then the appointment: confirmed while it
 * is open; if it was cancelled meanwhile the deposit follows the decision recorded by whoever cancelled
 * (client outside the window = the company keeps it, anything else = it goes back).
 * A read-only account cannot confirm: the deposit stays paid and the sweep confirms it once the account is writable.
 */
export async function markPaid(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<boolean> {
  const won = await changeStatus(db, dep.id, ['pending', 'expired'], { status: 'paid', paid_at: deps.now().toISOString() })
  if (!won) return false
  const fresh = (await getDepositById(db, dep.id)) ?? { ...dep, status: 'paid' as const }
  try {
    const ev = await deps.event(db, dep.account_id, dep.event_id)
    if (ev?.status === 'scheduled') {
      await deps.setStatus(db, dep.account_id, dep.event_id, 'confirmed')
    } else if (ev?.status === 'cancelled' || ev?.status === 'no_show' || !ev) {
      if (fresh.cancel_decision === 'keep' || ev?.status === 'no_show') await keepDeposit(db, fresh)
      else await refundDeposit(db, deps, fresh)
    }
  } catch (err) {
    if (!isReadOnlyError(err)) throw err
    console.error('[booking-deposits] read-only account: deposit stays paid, the sweep confirms it later')
  }
  return true
}

/** A paid deposit holds a confirmed appointment; confirms one that is still 'scheduled'. */
async function confirmIfScheduled(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<boolean> {
  const ev = await deps.event(db, dep.account_id, dep.event_id)
  if (ev?.status !== 'scheduled') return false
  try {
    await deps.setStatus(db, dep.account_id, dep.event_id, 'confirmed')
  } catch (err) {
    if (isReadOnlyError(err)) return false
    throw err
  }
  return true
}

/** Asaas says the money went back. Also after the 24 h alert: the company may authorize a waiting refund later. */
async function markRefunded(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<boolean> {
  return changeStatus(db, dep.id, ['paid', 'refund_failed'], { status: 'refunded', refunded_at: deps.now().toISOString() })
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
 * The settings and the client are resolved BEFORE the claim, so a missing key can never leave a claim behind.
 * The claim (refund_requested_at) is taken once, so two callers cannot both ask; if Asaas refuses, or anything
 * after the claim fails before the call was made, the claim is released and the sweep tries again.
 * Never refunds a deposit decided as 'keep' (customer cancelled outside the window) or behind an open closing.
 */
export async function refundDeposit(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<'refunded' | 'requested' | 'skipped'> {
  const fresh = await getDepositById(db, dep.id)
  if (!fresh || fresh.status !== 'paid' || fresh.refund_requested_at || fresh.cancel_decision === 'keep') return 'skipped'
  if (await hasOpenClosing(db, fresh.account_id, fresh.event_id)) return 'skipped'

  const api = deps.client(await settingsFor(db, dep.account_id))
  const now = deps.now().toISOString()
  const claim = await db
    .from('booking_deposits')
    .update({ refund_requested_at: now, refund_first_requested_at: fresh.refund_first_requested_at ?? now })
    .eq('id', dep.id)
    .eq('status', 'paid')
    .is('refund_requested_at', null)
    .select('id')
    .maybeSingle()
  if (claim.error) fail('deposit update', claim.error)
  if (!claim.data) return 'skipped'

  const release = () => db.from('booking_deposits').update({ refund_requested_at: null }).eq('id', dep.id).eq('status', 'paid')
  let asked = false
  try {
    try {
      asked = true
      await api.refundPayment(dep.asaas_payment_id, 'Devolução do sinal do agendamento')
    } catch (err) {
      // Maybe it was already refunded (a retry): read before giving up.
      const verdict = await readVerdict(api, dep).catch(() => null)
      if (verdict?.kind === 'refunded') {
        await markRefunded(db, deps, dep)
        return 'refunded'
      }
      if (verdict?.kind === 'refunding') return 'requested'
      await release()
      throw err
    }
    const verdict = await readVerdict(api, dep)
    if (verdict.kind === 'refunded') {
      await markRefunded(db, deps, dep)
      return 'refunded'
    }
    return 'requested'
  } catch (err) {
    if (!asked) await release()
    throw err
  }
}

/** Retries a refund Asaas never finished: still paid 10 minutes after the request means the request got lost. */
export const REFUND_RETRY_MS = 10 * 60_000

export async function recheckRefund(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<'refunded' | 'requested' | 'none'> {
  const api = deps.client(await settingsFor(db, dep.account_id))
  const verdict = await readVerdict(api, dep)
  if (verdict.kind === 'refunded') return (await markRefunded(db, deps, dep)) ? 'refunded' : 'none'
  if (verdict.kind === 'paid' && dep.refund_requested_at && deps.now().getTime() - Date.parse(dep.refund_requested_at) > REFUND_RETRY_MS) {
    const released = await db
      .from('booking_deposits')
      .update({ refund_requested_at: null })
      .eq('id', dep.id)
      .eq('status', 'paid')
      .eq('refund_requested_at', dep.refund_requested_at)
      .select('id')
      .maybeSingle()
    if (released.error) fail('deposit update', released.error)
    if (released.data) return (await refundDeposit(db, deps, { ...dep, refund_requested_at: null })) === 'refunded' ? 'refunded' : 'requested'
  }
  return 'none'
}

/** 24 h after the first try the refund is a terminal state: staff see it and return the money by hand. */
export async function failRefund(db: SupabaseClient, deps: DepositDeps, dep: DepositRow): Promise<boolean> {
  const won = await changeStatus(db, dep.id, ['paid'], { status: 'refund_failed' })
  if (!won) return false
  await logAudit(db, {
    accountId: dep.account_id,
    actorUserId: null,
    actorName: 'Sistema',
    action: AUDIT_ACTIONS.BOOKING_DEPOSIT_REFUND_FAILED,
    entityType: 'appointment',
    entityId: dep.event_id,
    metadata: { cents: dep.cents },
  })
  return true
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
      if (dep.status === 'paid' || dep.status === 'refund_failed') return (await markRefunded(db, deps, dep)) ? 'refunded' : 'none'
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
  // A closed bill was settled at the counter: nothing moves until an admin reopens it.
  if (await hasOpenClosing(db, input.accountId, input.eventId)) return 'none'
  const outcome = outcomeOnCancel(dep.status, input.actor, input.withinWindow)
  if (outcome === 'refund') {
    await setDecision(db, dep.id, 'refund')
    await refundDeposit(db, deps, dep)
  } else if (outcome === 'keep') {
    await setDecision(db, dep.id, 'keep')
    await keepDeposit(db, dep)
  } else if (outcome === 'void') {
    await voidDeposit(db, deps, dep)
  }
  return outcome
}

/**
 * The TEAM cancelled (or marked a no-show): cancelled = the deposit goes back (an unpaid charge is removed); no-show =
 * the company keeps it. Writes the audit record of every move of money, with the actor. Never throws: the status is
 * already saved and the one-minute sweep finishes anything this could not.
 */
export async function settleAfterStaffStatus(
  db: SupabaseClient,
  deps: DepositDeps,
  input: { accountId: string; eventId: string; status: string; actorUserId: string },
): Promise<'refund' | 'keep' | 'void' | 'none'> {
  if (input.status !== 'cancelled' && input.status !== 'no_show') return 'none'
  try {
    let outcome: 'refund' | 'keep' | 'void' | 'none'
    if (input.status === 'cancelled') {
      outcome = await settleOnCancel(db, deps, { accountId: input.accountId, eventId: input.eventId, actor: 'company', withinWindow: false })
    } else {
      const dep = await getDeposit(db, input.accountId, input.eventId)
      outcome = dep && !(await hasOpenClosing(db, input.accountId, input.eventId)) && (await keepDeposit(db, dep)) ? 'keep' : 'none'
    }
    if (outcome === 'refund' || outcome === 'keep') {
      await logAudit(db, {
        accountId: input.accountId,
        actorUserId: input.actorUserId,
        action: outcome === 'refund' ? AUDIT_ACTIONS.BOOKING_DEPOSIT_REFUNDED : AUDIT_ACTIONS.BOOKING_DEPOSIT_KEPT,
        entityType: 'appointment',
        entityId: input.eventId,
        metadata: { status: input.status },
      })
    }
    return outcome
  } catch (err) {
    console.error('[agenda] deposit settle failed (the sweep retries):', err instanceof Error ? err.name : 'error')
    return 'none'
  }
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
export async function ensureCustomer(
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

class DepositSaveError extends Error {
  constructor(readonly code: string | null) {
    super(`deposit save failed: ${code ?? 'unknown'}`)
  }
}

/**
 * Creates the Pix charge for a freshly booked appointment. On a real failure the appointment is cancelled
 * at once (nothing stays reserved without its deposit) and the charge, if it was made, is deleted. If even
 * that cancel fails it is logged loudly and the sweep (`no_deposit`) cancels it a few minutes later.
 * Calling it again for the same appointment returns the deposit that exists; two calls racing on the same
 * appointment keep ONE charge: the loser deletes only its own charge and returns the winner's deposit,
 * and never cancels the appointment.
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
    const expiresAt = new Date(now.getTime() + input.settings.hold_minutes * 60_000)
    const payment = await api.createPixPayment({
      customer,
      value: input.cents / 100,
      // The day the hold ENDS in the company's timezone: a hold that crosses midnight must not be due "yesterday".
      dueDate: todayIn(input.timezone, expiresAt),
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
      expires_at: expiresAt.toISOString(),
      paid_at: null,
      refund_requested_at: null,
      refund_first_requested_at: null,
      refunded_at: null,
      cancel_decision: null,
      last_checked_at: null,
    }
    // Saved only if the company's Asaas connection is still the one this charge was made on.
    const saved = await db.rpc('booking_deposit_insert', { p_row: row, p_expected_version: input.settings.version })
    if (saved.error) throw new DepositSaveError(saved.error.code ?? null)
    return { ok: true, deposit: depositView(row) }
  } catch (err) {
    if (err instanceof DepositSaveError && err.code === '23505') {
      // The same appointment was charged by a parallel request: keep theirs, drop only our extra charge.
      if (paymentId) await api.deletePayment(paymentId).catch((e: unknown) => console.error('[booking-deposits] extra charge not deleted:', e instanceof Error ? e.name : 'error'))
      const winner = await getDeposit(db, input.accountId, input.eventId)
      if (winner) return { ok: true, deposit: depositView(winner) }
    }
    if (paymentId) await api.deletePayment(paymentId).catch((e: unknown) => console.error('[booking-deposits] charge not deleted:', e instanceof Error ? e.name : 'error'))
    await deps.setStatus(db, input.accountId, input.eventId, 'cancelled').catch((e: unknown) =>
      // Not swallowed: the appointment stays reserved without a deposit until the sweep (`no_deposit`) cancels it.
      console.error('[booking-deposits] CANCEL-AFTER-FAILED-CHARGE failed, the sweep will retry:', e instanceof Error ? e.name : 'error'),
    )
    // No key, no CPF and no body in the log: only where it failed.
    console.error('[booking-deposits] charge failed at', stage, err instanceof Error ? err.name : 'error')
    const changed = err instanceof DepositSaveError && err.code === 'AG017'
    return {
      ok: false,
      message: changed ? 'O pagamento do sinal está indisponível no momento. Fale com a empresa.' : describeDepositFailure(err, stage).message,
    }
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
  refund_failed: number
  deposit_errors: number
}

/** The tick has 55 s; each Asaas call can take 15, so the sweep stops starting new work after `budgetMs`. */
export async function sweepDeposits(db: SupabaseClient, deps: DepositDeps, limit = 50, budgetMs = 20_000): Promise<SweepResult> {
  const started = Date.now()
  const out: SweepResult = { expired: 0, deposits_paid: 0, refunded: 0, kept: 0, refund_failed: 0, deposit_errors: 0 }
  const list = await db.rpc('booking_deposits_to_settle', { p_limit: limit })
  if (list.error) fail('sweep list', list.error)
  const rows = (list.data ?? []) as { id: string; account_id: string; event_id: string; reason: string }[]
  for (const item of rows) {
    if (Date.now() - started > budgetMs) break
    try {
      if (item.reason === 'no_deposit') {
        // A client booking that needed a deposit and never got one: nothing may stay reserved without it.
        if (await getDeposit(db, item.account_id, item.event_id)) continue
        const ev = await deps.event(db, item.account_id, item.event_id)
        if (ev?.status === 'scheduled') {
          await deps.setStatus(db, item.account_id, item.event_id, 'cancelled')
          out.expired += 1
        }
        continue
      }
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
        if ((await recheckRefund(db, deps, dep)) === 'refunded') out.refunded += 1
        else await touch(db, dep.id)
      } else if (item.reason === 'refund_failed') {
        if (await failRefund(db, deps, dep)) out.refund_failed += 1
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
// The webhook (POST /api/agendar/pagamento/[id])
// ------------------------------------------------------------

const PAYMENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export type WebhookOutcome = { status: 200; body: { ok: true; action?: Reconciled; ignored?: true } } | { status: 401 | 500; body: { error: string } }

/**
 * `pathId` is the random per-account id in the URL (it appears in logs, so it is only an address); the secret
 * is the `asaas-access-token` header, compared as SHA-256 in constant time against the stored hash. The body only
 * says WHICH charge to look at; the charge is read again from that company's own Asaas and must match our
 * deposit (id, customer, value) before anything changes.
 */
export async function handlePaymentWebhook(
  db: SupabaseClient,
  deps: DepositDeps,
  input: {
    pathId: string | null
    headerToken: string | null
    body: unknown
    /**
     * A charge that is not a deposit of ours: the package payments (migration 120) look it up in their own table, with the
     * account the TOKEN identified (never one from the body). Returns null when it does not know the charge either.
     */
    otherPayments?: (accountId: string, paymentId: string) => Promise<Reconciled | 'unknown'>
  },
): Promise<WebhookOutcome> {
  const unauthorized: WebhookOutcome = { status: 401, body: { error: 'unauthorized' } }
  if (!input.pathId || !PATH_ID_RE.test(input.pathId)) return unauthorized
  const found = await db.from('booking_payment_settings').select('account_id, webhook_token_hash').eq('webhook_path_id', input.pathId).maybeSingle()
  if (found.error) return { status: 500, body: { error: 'lookup failed' } }
  const settings = found.data as { account_id: string; webhook_token_hash: string } | null
  if (!settings || !tokenMatchesHash(input.headerToken, settings.webhook_token_hash)) return unauthorized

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
    if (!res.data) {
      const other = input.otherPayments ? await input.otherPayments(settings.account_id, paymentId) : 'unknown'
      return other === 'unknown' ? { status: 200, body: { ok: true, ignored: true } } : { status: 200, body: { ok: true, action: other } }
    }
    const action = await reconcileDeposit(db, deps, res.data as DepositRow)
    return { status: 200, body: { ok: true, action } }
  } catch (err) {
    // Asaas retries a 500; a charge that does not match answers 200 above (it would fail the same way again).
    console.error('[booking-deposits] webhook failed:', err instanceof Error ? err.name : 'error')
    return { status: 500, body: { error: 'processing failed' } }
  }
}
