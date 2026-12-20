// ============================================================
// Assinatura mensal, cobrança pelo Asaas da empresa (migration 121) — same rules as the deposit (part 2) and the package (4a):
//
//   * the subscription lives in the company's OWN Asaas (cycle MONTHLY, billingType PIX) and carries externalReference
//     `sub:<contract id>`. A charge read back from Asaas must report OUR subscription id, our customer and our value before
//     anything changes. Nothing in a webhook body is believed: the body only says WHICH charge to look at, and the account comes
//     from the webhook token.
//   * every state change is ONE database function (record_payment is idempotent by the Asaas charge id and by the period), so a
//     replayed webhook, the customer's poll and the sweep can all run and the month is granted once.
//   * the first mensalidade of an online contract not paid in SUBSCRIPTION_PIX_MINUTES expires: the charge is read first (a
//     payment that landed wins), then the charge and the subscription are deleted in the company's Asaas, then the contract is
//     cancelled. Cancelling an active contract keeps the month already paid; if Asaas fails the contract stays cancel_pending
//     and the sweep tries again (up to CANCEL_MAX_ATTEMPTS).
// The company's key is decrypted only inside the deposits client factory and never leaves it.
// ============================================================

import { randomUUID } from 'node:crypto'

import type { SupabaseClient } from '@supabase/supabase-js'

import { loadTimezone } from '@/lib/agenda/data'
import { todayIn } from '@/lib/agenda/ui'
import { isValidCpf, normalizeTaxId } from '@/lib/br/documents'
import { describeDepositFailure, type TenantAsaas } from '@/lib/booking-deposits/asaas'
import type { AsaasPaymentView } from '@/lib/booking-deposits/core'
import { CHECK_GAP_MS, ensureCustomer, loadSettings, settingsFor, type DepositDeps, type PaymentSettings, type Reconciled } from '@/lib/booking-deposits/service'
import type { PackagePixView } from '@/lib/booking-packages/payments'

import {
  CANCEL_MAX_ATTEMPTS,
  decideSubscriptionPayment,
  nextMonthDate,
  SUBSCRIPTION_PIX_MINUTES,
  subscriptionReference,
  type SubscriptionVerdict,
} from './core'
import { asSubscriptionError, SubscriptionError } from './service'

type Db = SupabaseClient

export interface SubscriptionPayRow {
  id: string
  account_id: string
  contact_id: string | null
  plan_id: string | null
  name: string
  price_cents: number
  status: 'pending' | 'active' | 'cancel_pending' | 'cancelled'
  source: 'counter' | 'pix'
  asaas_subscription_id: string
  asaas_customer_id: string
  asaas_payment_id: string | null
  pix_payload: string | null
  pix_qr: string | null
  first_pay_expires_at: string | null
  current_period_end: string | null
  last_checked_at: string | null
  cancel_attempts: number
}
const PAY_COLUMNS =
  'id, account_id, contact_id, plan_id, name, price_cents, status, source, asaas_subscription_id, asaas_customer_id, asaas_payment_id, pix_payload, pix_qr, first_pay_expires_at, current_period_end, last_checked_at, cancel_attempts'

const fail = (what: string, err: { code?: string } | null): never => {
  throw new Error(`${what} failed: ${err?.code ?? 'unknown'}`)
}

const UNAVAILABLE = 'A assinatura online deste plano está indisponível no momento. Fale com a empresa.'

async function rowById(db: Db, id: string): Promise<SubscriptionPayRow | null> {
  const res = await db.from('booking_subscriptions').select(PAY_COLUMNS).eq('id', id).maybeSingle()
  if (res.error) fail('subscription read', res.error)
  return (res.data as SubscriptionPayRow | null) ?? null
}

async function rowByAsaasSubscription(db: Db, accountId: string, asaasSubscriptionId: string): Promise<SubscriptionPayRow | null> {
  const res = await db.from('booking_subscriptions').select(PAY_COLUMNS).eq('account_id', accountId).eq('asaas_subscription_id', asaasSubscriptionId).maybeSingle()
  if (res.error) fail('subscription lookup', res.error)
  return (res.data as SubscriptionPayRow | null) ?? null
}

/** A failed attempt moves the row to the back of the sweep queue (updated_at) so it cannot block the others. */
async function touch(db: Db, id: string): Promise<void> {
  await db.from('booking_subscriptions').update({ updated_at: new Date().toISOString() }).eq('id', id)
}

// ------------------------------------------------------------
// Reading a charge and applying it
// ------------------------------------------------------------

/** What the database did with a charge: the month was granted, or nothing changed (a repeat, or a contract already cancelled). */
type Outcome = 'activated' | 'renewed' | 'duplicate' | 'ignored'

async function recordPayment(db: Db, row: SubscriptionPayRow, paymentId: string, dueDate?: string): Promise<Outcome> {
  const res = await db.rpc('booking_subscription_record_payment', {
    p_account_id: row.account_id,
    p_subscription_id: row.id,
    p_asaas_payment_id: paymentId,
    p_cents: row.price_cents,
    p_due_date: dueDate ?? null,
  })
  if (res.error) fail('subscription payment', res.error)
  return (res.data as { outcome: Outcome }).outcome
}

/**
 * Applies a charge ALREADY read from the company's Asaas. Used by the webhook, the customer's poll and the sweep.
 * A refund or a deleted charge of a month already granted changes nothing here: the company cancels the contract itself
 * (the money goes back outside).
 */
export async function reconcileCharge(db: Db, row: SubscriptionPayRow, payment: AsaasPaymentView | null): Promise<Reconciled> {
  const verdict: SubscriptionVerdict = decideSubscriptionPayment(row, payment)
  switch (verdict.kind) {
    case 'mismatch':
      console.error('[booking-subscriptions] charge does not match the contract:', verdict.field, row.id)
      return 'mismatch'
    case 'paid': {
      // The first charge of a pending contract is THE charge we made for it; any other one waits for the contract to be active.
      if (row.status === 'pending' && payment?.id !== row.asaas_payment_id) {
        console.error('[booking-subscriptions] charge is not the first one of the contract:', row.id)
        return 'mismatch'
      }
      const outcome = await recordPayment(db, row, payment!.id, payment!.dueDate)
      return outcome === 'activated' || outcome === 'renewed' ? 'paid' : 'none'
    }
    case 'gone':
      return 'gone'
    case 'refunded':
    case 'refunding':
      return 'none'
    default:
      return 'unpaid'
  }
}

async function readFirstCharge(api: TenantAsaas, row: SubscriptionPayRow): Promise<AsaasPaymentView | null> {
  return row.asaas_payment_id ? api.getPayment(row.asaas_payment_id) : null
}

// ------------------------------------------------------------
// The webhook (through handlePaymentWebhook's otherPayments)
// ------------------------------------------------------------

/**
 * A charge of a subscription is NEW every month, so it is not in our tables: it is read from the company's Asaas and the
 * subscription id Asaas reports finds our contract. The account is the one the webhook TOKEN identified.
 */
export function subscriptionWebhookHandler(db: Db, deps: DepositDeps) {
  return async (accountId: string, paymentId: string): Promise<Reconciled | 'unknown'> => {
    const api = deps.client(await settingsFor(db, accountId))
    const payment = await api.getPayment(paymentId)
    if (!payment?.subscription) return 'unknown'
    if (payment.id !== paymentId) return 'mismatch'
    const row = await rowByAsaasSubscription(db, accountId, payment.subscription)
    if (!row) return 'unknown'
    return reconcileCharge(db, row, payment)
  }
}

// ------------------------------------------------------------
// Voiding a first Pix that will not be paid
// ------------------------------------------------------------

/**
 * Pending contract that will not be paid: delete the charge and the subscription in Asaas, then cancel. A payment that landed
 * meanwhile wins (the contract becomes active instead).
 */
export async function voidSubscription(
  db: Db,
  deps: DepositDeps,
  row: SubscriptionPayRow,
  by?: { actorId?: string; reason: string },
): Promise<'voided' | 'paid' | 'skipped'> {
  const api = deps.client(await settingsFor(db, row.account_id))
  const settle = async (): Promise<'paid' | 'skipped' | null> => {
    const verdict = decideSubscriptionPayment(row, await readFirstCharge(api, row))
    if (verdict.kind === 'mismatch') {
      console.error('[booking-subscriptions] charge does not match the contract:', verdict.field, row.id)
      return 'skipped'
    }
    if (verdict.kind === 'paid') {
      const outcome = await recordPayment(db, row, row.asaas_payment_id as string)
      return outcome === 'activated' ? 'paid' : 'skipped'
    }
    return null
  }
  const before = await settle()
  if (before) return before
  try {
    if (row.asaas_payment_id) await api.deletePayment(row.asaas_payment_id)
    await api.deleteSubscription(row.asaas_subscription_id)
  } catch (err) {
    const after = await settle().catch(() => null)
    if (after) return after
    throw err
  }
  const res = await db.rpc('booking_subscription_void_pending', {
    p_account_id: row.account_id,
    p_id: row.id,
    // The admin: who and why stay on record, with an audit row. The customer giving up: only the reason. The sweep passes nothing.
    ...(by ? { p_actor_id: by.actorId ?? null, p_reason: by.reason } : {}),
  })
  if (res.error) fail('subscription void', res.error)
  return res.data === true ? 'voided' : 'skipped'
}

// ------------------------------------------------------------
// Cancelling
// ------------------------------------------------------------

/**
 * The Asaas half of a cancel: delete the subscription there, then mark the contract cancelled. A failure leaves cancel_pending
 * (the sweep retries). Returns whether the contract is now cancelled.
 */
async function finishCancel(db: Db, deps: DepositDeps, row: SubscriptionPayRow): Promise<boolean> {
  try {
    await deps.client(await settingsFor(db, row.account_id)).deleteSubscription(row.asaas_subscription_id)
  } catch (err) {
    const counted = await db.rpc('booking_subscription_cancel_failed', { p_account_id: row.account_id, p_id: row.id })
    const attempts = typeof counted.data === 'number' ? counted.data : null
    console.error('[booking-subscriptions] Asaas cancel failed:', err instanceof Error ? err.name : 'error', row.id, attempts)
    if (attempts !== null && attempts >= CANCEL_MAX_ATTEMPTS) {
      // Not swallowed: the sweep stops here, and the customer is still being charged in Asaas until someone cancels it there.
      console.error('[booking-subscriptions] CANCEL-AT-ASAAS GAVE UP after', attempts, 'attempts; cancel it in the Asaas panel:', row.id)
    }
    return false
  }
  const res = await db.rpc('booking_subscription_mark_cancelled', { p_account_id: row.account_id, p_id: row.id })
  if (res.error) fail('subscription cancelled', res.error)
  return true
}

export interface CancelInput {
  accountId: string
  id: string
  /** Admin cancelling: the person and the reason. */
  actorId?: string
  reason?: string
  /** The customer cancelling his own (from the signed session). */
  contactId?: string
}

/**
 * Cancels a contract (admin with a reason, or the customer). The month already paid keeps its sessions. A first Pix still
 * waiting is voided instead. Returns 'cancelled', or 'pending' when Asaas has not confirmed yet (the sweep finishes it).
 */
export async function cancelSubscription(db: Db, deps: DepositDeps, input: CancelInput): Promise<'cancelled' | 'pending'> {
  const row = await rowById(db, input.id)
  if (!row || row.account_id !== input.accountId || (input.contactId && row.contact_id !== input.contactId)) throw new SubscriptionError('Assinatura não encontrada.', 404)
  if (row.status === 'pending') {
    const by = input.actorId ? { actorId: input.actorId, reason: input.reason ?? '' } : { reason: 'Cancelada pelo cliente' }
    const r = await voidSubscription(db, deps, row, by)
    if (r === 'voided') return 'cancelled'
    if (r === 'skipped') throw new SubscriptionError('A situação da assinatura mudou. Atualize a tela.', 409)
    // 'paid': it just became active, so it is cancelled like any active one below.
  }
  const res = await db.rpc('booking_subscription_cancel', {
    p_account_id: input.accountId,
    p_id: input.id,
    p_actor_id: input.actorId ?? null,
    p_contact_id: input.actorId ? null : (input.contactId ?? null),
    p_reason: input.reason ?? null,
  })
  if (res.error) throw asSubscriptionError(res.error)
  const cancelled = await rowById(db, input.id)
  return cancelled && (await finishCancel(db, deps, cancelled)) ? 'cancelled' : 'pending'
}

// ------------------------------------------------------------
// The sweep (every tick, next to the deposit and package sweeps)
// ------------------------------------------------------------

export interface SubscriptionSweepResult {
  subscriptions_expired: number
  subscriptions_paid: number
  subscriptions_cancelled: number
  subscription_errors: number
}

/** The charges looked at when a contract has no payment for its month: only the newest ones, a year of history is not re-read. */
const RECONCILE_CHARGES = 3

async function claimReconcile(db: Db, row: SubscriptionPayRow, now: Date): Promise<void> {
  await db.from('booking_subscriptions').update({ last_checked_at: now.toISOString() }).eq('id', row.id)
}

export async function sweepSubscriptions(db: Db, deps: DepositDeps, limit = 50, budgetMs = 15_000): Promise<SubscriptionSweepResult> {
  const started = Date.now()
  const out: SubscriptionSweepResult = { subscriptions_expired: 0, subscriptions_paid: 0, subscriptions_cancelled: 0, subscription_errors: 0 }
  const list = await db.rpc('booking_subscriptions_to_settle', { p_limit: limit })
  if (list.error) fail('subscription sweep list', list.error)
  for (const item of (list.data ?? []) as { id: string; account_id: string; reason: string }[]) {
    if (Date.now() - started > budgetMs) break
    try {
      const row = await rowById(db, item.id)
      if (!row || row.account_id !== item.account_id) continue
      if (item.reason === 'expired' && row.status === 'pending') {
        const r = await voidSubscription(db, deps, row)
        if (r === 'voided') out.subscriptions_expired += 1
        else if (r === 'paid') out.subscriptions_paid += 1
        else await touch(db, row.id)
      } else if (item.reason === 'cancel_retry' && row.status === 'cancel_pending') {
        if (await finishCancel(db, deps, row)) out.subscriptions_cancelled += 1
        else await touch(db, row.id)
      } else if (item.reason === 'reconcile' && row.status === 'active') {
        // A mensalidade the webhook may have missed: ask Asaas about the newest charges of this subscription (a charge already
        // applied is a no-op in the database).
        await claimReconcile(db, row, deps.now())
        const api = deps.client(await settingsFor(db, row.account_id))
        // shortcut: only the 3 newest charges are looked at, in the order Asaas lists them; a gap longer than that needs the Asaas panel.
        for (const c of (await api.listSubscriptionPayments(row.asaas_subscription_id)).slice(0, RECONCILE_CHARGES)) {
          if ((await reconcileCharge(db, row, await api.getPayment(c.id))) === 'paid') out.subscriptions_paid += 1
        }
      }
    } catch (err) {
      out.subscription_errors += 1
      console.error('[booking-subscriptions] sweep failed:', item.reason, err instanceof Error ? err.name : 'error')
      await touch(db, item.id).catch(() => undefined)
    }
  }
  return out
}

// ------------------------------------------------------------
// What the customer is shown while the first Pix is open
// ------------------------------------------------------------

export function subscriptionPixView(row: SubscriptionPayRow): PackagePixView {
  const pending = row.status === 'pending'
  return {
    id: row.id,
    // The screen understands pending / active (paid) / cancelled (expired): a contract cancelled after being paid is still paid.
    status: pending ? 'pending' : row.status === 'cancelled' && !row.current_period_end ? 'cancelled' : 'active',
    name: row.name,
    price_cents: row.price_cents,
    pay_expires_at: row.first_pay_expires_at,
    pix_payload: pending ? row.pix_payload : null,
    pix_qr: pending ? row.pix_qr : null,
  }
}

/** At most one read of Asaas per contract every 8 s from the customer's screen (compare-and-swap on last_checked_at). */
async function claimCheck(db: Db, row: SubscriptionPayRow, now: Date): Promise<boolean> {
  if (row.last_checked_at && now.getTime() - Date.parse(row.last_checked_at) < CHECK_GAP_MS) return false
  const q = db.from('booking_subscriptions').update({ last_checked_at: now.toISOString() }).eq('id', row.id).eq('status', 'pending')
  const res = await (row.last_checked_at ? q.eq('last_checked_at', row.last_checked_at) : q.is('last_checked_at', null)).select('id').maybeSingle()
  if (res.error) fail('subscription update', res.error)
  return !!res.data
}

/** The customer's own contract (contact from the session), for the Pix screen. While pending the first charge is read again. */
export async function ownSubscriptionStatus(db: Db, deps: DepositDeps, input: { accountId: string; contactId: string; id: string }): Promise<PackagePixView | null> {
  let row = await rowById(db, input.id)
  if (!row || row.account_id !== input.accountId || row.contact_id !== input.contactId) return null
  if (row.status === 'pending' && (await claimCheck(db, row, deps.now()))) {
    try {
      const api = deps.client(await settingsFor(db, row.account_id))
      await reconcileCharge(db, row, await readFirstCharge(api, row))
    } catch (err) {
      console.error('[agendar] subscription check failed:', err instanceof Error ? err.name : 'error')
    }
    row = (await rowById(db, input.id)) ?? row
  }
  return subscriptionPixView(row)
}

// ------------------------------------------------------------
// Buying with Pix (the booking page)
// ------------------------------------------------------------

export type SubscribeResult =
  | { ok: true; subscription: PackagePixView }
  | { ok: false; kind: 'cpf' | 'unavailable' | 'exists' | 'charge'; message: string }

class SaveError extends Error {
  constructor(readonly code: string | null) {
    super(`subscription save failed: ${code ?? 'unknown'}`)
  }
}

const cpfOf = (raw: unknown) => (typeof raw === 'string' ? normalizeTaxId(raw.slice(0, 20)) : '')

/** Best effort: a charge or subscription that was made but not saved must not stay alive in the company's Asaas. */
async function dropSubscription(api: TenantAsaas, id: string | null): Promise<void> {
  if (id) await api.deleteSubscription(id).catch((e: unknown) => console.error('[booking-subscriptions] subscription not deleted:', e instanceof Error ? e.name : 'error'))
}

/**
 * Creates the monthly subscription in the company's Asaas and the Pix of the first mensalidade. The name, the price and the
 * sessions come from the plan (never the request); the CPF goes only to the company's Asaas. Asking again for the same plan
 * returns the Pix that is open; two calls racing keep ONE contract (the loser deletes only its own).
 */
export async function subscribeWithPix(
  db: Db,
  deps: DepositDeps,
  input: { accountId: string; contactId: string; planId: string; cpf: unknown },
): Promise<SubscribeResult> {
  const cpf = cpfOf(input.cpf)
  if (!isValidCpf(cpf)) return { ok: false, kind: 'cpf', message: 'Informe um CPF válido para pagar a assinatura.' }

  const found = await db
    .from('booking_subscription_plans')
    .select('id, name, price_cents')
    .eq('account_id', input.accountId)
    .eq('id', input.planId)
    .eq('active', true)
    .eq('on_page', true)
    .maybeSingle()
  if (found.error) fail('plan read', found.error)
  const plan = found.data as { id: string; name: string; price_cents: number } | null
  const settings: PaymentSettings | null = plan ? await loadSettings(db, input.accountId) : null
  if (!plan || !settings?.asaas_key_enc) return { ok: false, kind: 'unavailable', message: UNAVAILABLE }

  const mine = await db.from('booking_subscriptions').select(PAY_COLUMNS).eq('account_id', input.accountId).eq('contact_id', input.contactId).eq('plan_id', plan.id).in('status', ['pending', 'active', 'cancel_pending'])
  if (mine.error) fail('subscription read', mine.error)
  const live = (mine.data ?? []) as SubscriptionPayRow[]
  if (live.some((r) => r.status !== 'pending')) return { ok: false, kind: 'exists', message: 'Você já tem esta assinatura.' }
  // The Pix already open for this customer and plan is the answer (the customer clicked twice).
  const openRow = live[0]
  if (openRow) {
    if (openRow.first_pay_expires_at && Date.parse(openRow.first_pay_expires_at) > deps.now().getTime()) return { ok: true, subscription: subscriptionPixView(openRow) }
    // An expired Pix still pending (the sweep has not got to it): void it now, or it would block this purchase.
    const voided = await voidSubscription(db, deps, openRow)
    if (voided === 'skipped') return { ok: false, kind: 'unavailable', message: UNAVAILABLE }
    if (voided === 'paid') return { ok: false, kind: 'exists', message: 'Você já tem esta assinatura.' }
  }

  const api = deps.client(settings)
  const now = deps.now()
  const id = randomUUID()
  let subscriptionId: string | null = null
  let stage: 'customer' | 'charge' | 'qr' = 'customer'
  try {
    const customer = await ensureCustomer(db, api, input.accountId, input.contactId, cpf)
    stage = 'charge'
    const expiresAt = new Date(now.getTime() + SUBSCRIPTION_PIX_MINUTES * 60_000)
    const tz = await loadTimezone(db, input.accountId)
    const created = await api.createSubscription({
      customer,
      value: plan.price_cents / 100,
      // Due the day the Pix ENDS in the company's timezone: one that crosses midnight must not be due "yesterday". The next ones
      // follow the same day of the month.
      nextDueDate: todayIn(tz, expiresAt),
      description: `Assinatura - ${plan.name}`.slice(0, 200),
      externalReference: subscriptionReference(id),
    })
    subscriptionId = created.id
    const first = (await api.listSubscriptionPayments(created.id))[0]
    if (!first) throw new Error('subscription made no charge')
    stage = 'qr'
    const qr = await api.getPixQrCode(first.id)
    const row = {
      id,
      account_id: input.accountId,
      contact_id: input.contactId,
      plan_id: plan.id,
      price_cents: plan.price_cents,
      asaas_subscription_id: created.id,
      asaas_customer_id: customer,
      asaas_payment_id: first.id,
      pix_payload: qr.payload,
      pix_qr: qr.encodedImage,
      first_pay_expires_at: expiresAt.toISOString(),
    }
    // Saved only if the company's Asaas connection is still the one this subscription was made on and the price did not change.
    const saved = await db.rpc('booking_subscription_create_pix', { p_row: row, p_expected_version: settings.version })
    if (saved.error) throw new SaveError(saved.error.code ?? null)
    return {
      ok: true,
      subscription: subscriptionPixView({
        ...row,
        name: plan.name,
        status: 'pending',
        source: 'pix',
        current_period_end: null,
        last_checked_at: null,
        cancel_attempts: 0,
      }),
    }
  } catch (err) {
    await dropSubscription(api, subscriptionId)
    if (err instanceof SaveError && err.code === '23505') {
      // A parallel request created the contract for the same plan: keep theirs.
      const winner = await db.from('booking_subscriptions').select(PAY_COLUMNS).eq('account_id', input.accountId).eq('contact_id', input.contactId).eq('plan_id', plan.id).eq('status', 'pending').maybeSingle()
      const w = winner.data as SubscriptionPayRow | null
      // Only a Pix that can still be paid is a winner: an expired one is never handed out as ok.
      if (w && w.first_pay_expires_at && Date.parse(w.first_pay_expires_at) > deps.now().getTime()) return { ok: true, subscription: subscriptionPixView(w) }
    }
    console.error('[booking-subscriptions] charge failed at', stage, err instanceof Error ? err.name : 'error')
    if (err instanceof SaveError && (err.code === 'AG017' || err.code === 'AG021')) return { ok: false, kind: 'unavailable', message: UNAVAILABLE }
    const why = describeDepositFailure(err, stage)
    return {
      ok: false,
      kind: 'charge',
      message: why.pixKey ? 'A empresa ainda não tem uma chave Pix cadastrada no Asaas, então não consegue receber o pagamento. Avise a empresa.' : why.message,
    }
  }
}

// ------------------------------------------------------------
// Selling at the counter (staff)
// ------------------------------------------------------------

export interface CounterSaleRow {
  id: string
  status: string
  price_cents: number
}

/**
 * The first mensalidade is received at the counter (it goes into the cash register by payment method) and period 1 starts at
 * once. The subscription in Asaas starts charging from the end of period 1 (nextDueDate = one month from today in the company's
 * timezone). The customer is created in Asaas with the CPF the staff typed (sent there, not kept).
 */
export async function sellSubscriptionAtCounter(
  db: Db,
  deps: DepositDeps,
  input: { accountId: string; actorId: string; contactId: string; planId: string; cpf: unknown; payments: { method: string; cents: number }[] },
): Promise<CounterSaleRow> {
  const cpf = cpfOf(input.cpf)
  if (!isValidCpf(cpf)) throw new SubscriptionError('Informe um CPF válido do cliente: o Asaas precisa dele para cobrar as próximas mensalidades.', 400)

  const found = await db.from('booking_subscription_plans').select('id, name, price_cents').eq('account_id', input.accountId).eq('id', input.planId).eq('active', true).maybeSingle()
  if (found.error) fail('plan read', found.error)
  const plan = found.data as { id: string; name: string; price_cents: number } | null
  const settings: PaymentSettings | null = plan ? await loadSettings(db, input.accountId) : null
  if (!plan) throw new SubscriptionError('Assinatura ou cliente não encontrado, ou o plano não está disponível.', 404)
  if (!settings?.asaas_key_enc) throw new SubscriptionError('Conecte o Asaas da empresa para vender assinaturas: as próximas mensalidades são cobradas por lá.', 409)

  const api = deps.client(settings)
  const id = randomUUID()
  let subscriptionId: string | null = null
  try {
    const customer = await ensureCustomer(db, api, input.accountId, input.contactId, cpf)
    const tz = await loadTimezone(db, input.accountId)
    const created = await api.createSubscription({
      customer,
      value: plan.price_cents / 100,
      nextDueDate: nextMonthDate(todayIn(tz, deps.now())),
      description: `Assinatura - ${plan.name}`.slice(0, 200),
      externalReference: subscriptionReference(id),
    })
    subscriptionId = created.id
    const saved = await db.rpc('booking_subscription_sell_counter', {
      p_account_id: input.accountId,
      p_actor_id: input.actorId,
      p_row: { id, contact_id: input.contactId, plan_id: plan.id, price_cents: plan.price_cents, asaas_subscription_id: created.id, asaas_customer_id: customer },
      p_payments: input.payments,
      p_expected_version: settings.version,
    })
    if (saved.error) throw saved.error
    const row = saved.data as CounterSaleRow
    // The first charge Asaas made for this subscription is the one due at the end of period 1: it is not the customer's to pay now.
    return { id: row.id, status: row.status, price_cents: row.price_cents }
  } catch (err) {
    await dropSubscription(api, subscriptionId)
    if (err instanceof SubscriptionError) throw err
    const e = err as { code?: string; message?: string }
    // A database refusal (role, cash day, a contract already live...) has a code; an Asaas failure does not.
    if (typeof e?.code === 'string') throw asSubscriptionError(e)
    console.error('[booking-subscriptions] counter sale failed:', err instanceof Error ? err.name : 'error')
    throw new SubscriptionError(describeDepositFailure(err, 'charge').message, 422)
  }
}
