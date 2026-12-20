import { describe, expect, it, vi } from 'vitest'

import { TenantAsaasError } from '@/lib/booking-deposits/asaas'
import { hashToken } from '@/lib/booking-deposits/core'
import { ACC, CONTACT, makeFakeAsaas, NOW, OTHER_ACC, PATH_ID, TOKEN } from '@/lib/booking-deposits/fake-world.test-helper'
import { handlePaymentWebhook, type DepositDeps, type PaymentSettings } from '@/lib/booking-deposits/service'
import { makeFakeDb } from '@/lib/lgpd/fake-db.test-helper'

import { subscriptionReference } from './core'
import {
  cancelSubscription,
  ownSubscriptionStatus,
  sellSubscriptionAtCounter,
  subscribeWithPix,
  subscriptionWebhookHandler,
  sweepSubscriptions,
} from './payments'

type Row = Record<string, unknown>
const CPF = '52998224725'
const PLAN = '00000000-0000-4000-8000-0000000000f1'
const ACTOR = '00000000-0000-4000-8000-0000000000d1'
const OTHER_CONTACT = '00000000-0000-4000-8000-0000000000c2'
const DAY = 86_400_000

/** The database functions of 121, reduced to the rules the TypeScript relies on (the real ones run in supabase/tests/booking_subscriptions.sql). */
function makeWorld(over: { settings?: Partial<PaymentSettings>; plan?: Row } = {}) {
  const asaas = makeFakeAsaas()
  const clock = { now: new Date(NOW) }
  const tables: Record<string, Row[]> = {
    booking_payment_settings: [
      { account_id: ACC, asaas_env: 'sandbox', asaas_key_enc: 'enc', webhook_token_hash: hashToken(TOKEN), webhook_path_id: PATH_ID, version: 0, deposit_mode: 'none', hold_minutes: 30, ...over.settings },
    ],
    booking_subscription_plans: [{ id: PLAN, account_id: ACC, name: 'Mensal 4 cortes', price_cents: 12000, active: true, on_page: true, ...over.plan }],
    booking_subscriptions: [],
    booking_subscription_payments: [],
    booking_client_packages: [],
    booking_asaas_customers: [],
    contacts: [
      { id: CONTACT, account_id: ACC, name: 'Ana Souza', phone: '+5511987654321' },
      { id: OTHER_CONTACT, account_id: ACC, name: 'Bia Lima', phone: '+5511987654322' },
    ],
    accounts: [{ id: ACC, preferences: {} }],
    audit_log: [],
  }
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = []
  const subs = () => tables.booking_subscriptions
  const find = (account: unknown, id: unknown) => subs().find((x) => x.id === id && x.account_id === account)
  const err = (code: string) => ({ data: null, error: { code, message: code } })
  const rpc = (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args })
    if (fn === 'booking_subscription_create_pix' || fn === 'booking_subscription_sell_counter') {
      const counter = fn === 'booking_subscription_sell_counter'
      const row = (counter ? { ...(args.p_row as Row), account_id: args.p_account_id } : (args.p_row as Row)) as Row
      const st = tables.booking_payment_settings.find((s) => s.account_id === row.account_id)
      if (!st || st.version !== args.p_expected_version) return err('AG017')
      const plan = tables.booking_subscription_plans.find((p) => p.id === row.plan_id && p.account_id === row.account_id && p.active && (counter || p.on_page))
      if (!plan) return err('AG021')
      if (!counter && plan.price_cents !== row.price_cents) return err('AG017')
      if (subs().some((r) => ['pending', 'active', 'cancel_pending'].includes(r.status as string) && r.contact_id === row.contact_id && r.plan_id === row.plan_id)) return err('23505')
      if (counter && (args.p_actor_id === 'viewer' || (args.p_payments as { cents: number }[]).reduce((n, p) => n + p.cents, 0) !== plan.price_cents)) return err(args.p_actor_id === 'viewer' ? '42501' : 'AG015')
      const made = counter
        ? { ...row, name: plan.name, price_cents: plan.price_cents, status: 'active', source: 'counter', current_period_end: new Date(clock.now.getTime() + 30 * DAY).toISOString(), last_checked_at: null, cancel_attempts: 0 }
        : { ...row, name: plan.name, status: 'pending', source: 'pix', current_period_end: null, last_checked_at: null, cancel_attempts: 0 }
      subs().push(made)
      return { data: made, error: null }
    }
    if (fn === 'booking_subscription_record_payment') {
      const s = find(args.p_account_id, args.p_subscription_id)
      if (!s) return err('AG021')
      if (args.p_cents !== s.price_cents) return err('AG015')
      if (tables.booking_subscription_payments.some((p) => p.account_id === args.p_account_id && p.asaas_payment_id === args.p_asaas_payment_id)) return { data: { outcome: 'duplicate' }, error: null }
      tables.booking_subscription_payments.push({ account_id: args.p_account_id, asaas_payment_id: args.p_asaas_payment_id })
      if (s.status === 'cancelled') return { data: { outcome: 'ignored' }, error: null }
      if (s.status === 'pending' && s.asaas_payment_id !== args.p_asaas_payment_id) return err('AG023')
      const outcome = s.status === 'pending' ? 'activated' : 'renewed'
      const start = s.current_period_end ? Date.parse(s.current_period_end as string) : clock.now.getTime()
      Object.assign(s, { status: s.status === 'pending' ? 'active' : s.status, current_period_end: new Date(start + 30 * DAY).toISOString() })
      tables.booking_client_packages.push({ subscription_id: s.id, period_start: new Date(start).toISOString() })
      return { data: { outcome }, error: null }
    }
    if (fn === 'booking_subscription_void_pending') {
      const s = find(args.p_account_id, args.p_id)
      if (!s || s.status !== 'pending') return { data: false, error: null }
      Object.assign(s, { status: 'cancelled', cancel_reason: args.p_actor_id ? args.p_reason : (args.p_reason || 'Pix não pago no prazo'), cancelled_by: args.p_actor_id ?? null })
      return { data: true, error: null }
    }
    if (fn === 'booking_subscription_cancel') {
      const s = find(args.p_account_id, args.p_id)
      if (!s || (args.p_contact_id && s.contact_id !== args.p_contact_id)) return err('AG021')
      if (s.status !== 'active') return err('AG023')
      Object.assign(s, { status: 'cancel_pending', cancelled_by: args.p_actor_id, cancel_reason: args.p_reason ?? 'Cancelada pelo cliente', cancel_attempts: 0 })
      return { data: s, error: null }
    }
    if (fn === 'booking_subscription_mark_cancelled') {
      const s = find(args.p_account_id, args.p_id)
      if (s?.status === 'cancel_pending') s.status = 'cancelled'
      return { data: s?.status === 'cancelled', error: null }
    }
    if (fn === 'booking_subscription_cancel_failed') {
      const s = find(args.p_account_id, args.p_id)
      if (!s || s.status !== 'cancel_pending') return { data: null, error: null }
      s.cancel_attempts = (s.cancel_attempts as number) + 1
      return { data: s.cancel_attempts, error: null }
    }
    if (fn === 'booking_subscriptions_to_settle') {
      const now = clock.now.getTime()
      const out: { id: unknown; account_id: unknown; reason: string }[] = []
      for (const s of subs()) {
        const end = s.current_period_end ? Date.parse(s.current_period_end as string) : null
        const checked = s.last_checked_at ? Date.parse(s.last_checked_at as string) : null
        if (s.status === 'pending' && Date.parse(s.first_pay_expires_at as string) <= now) out.push({ id: s.id, account_id: s.account_id, reason: 'expired' })
        else if (s.status === 'cancel_pending' && (s.cancel_attempts as number) < 24) out.push({ id: s.id, account_id: s.account_id, reason: 'cancel_retry' })
        else if (s.status === 'active' && end !== null && end <= now && end > now - 60 * DAY && (checked === null || checked <= now - 3_600_000)) out.push({ id: s.id, account_id: s.account_id, reason: 'reconcile' })
      }
      return { data: out, error: null }
    }
    return { data: null, error: { message: `no rpc ${fn}` } }
  }
  const fake = makeFakeDb(tables, { rpc: (fn, args) => rpc(fn, args) })
  const deps: DepositDeps = { client: () => asaas.api, event: async () => null, setStatus: async () => undefined, now: () => new Date(clock.now) }
  const settings = tables.booking_payment_settings[0] as unknown as PaymentSettings
  const sub = () => subs()[0] as Row | undefined
  const rpcNames = () => rpcCalls.map((c) => c.fn)
  return { db: fake.db, tables, asaas, deps, clock, rpcCalls, rpcNames, settings, sub }
}
type World = ReturnType<typeof makeWorld>

const subscribe = (w: World, over: Partial<Parameters<typeof subscribeWithPix>[2]> = {}) =>
  subscribeWithPix(w.db, w.deps, { accountId: ACC, contactId: CONTACT, planId: PLAN, cpf: CPF, ...over })

/** The webhook body Asaas sends: only says WHICH charge. */
const webhook = (w: World, paymentId: string, token = TOKEN) =>
  handlePaymentWebhook(w.db, w.deps, {
    pathId: PATH_ID,
    headerToken: token,
    body: { event: 'PAYMENT_RECEIVED', payment: { id: paymentId } },
    otherPayments: subscriptionWebhookHandler(w.db, w.deps),
  })

/** The customer pays the first Pix in the sandbox. */
const pay = (w: World, paymentId: string) => {
  const p = w.asaas.payments.get(paymentId)
  if (!p) throw new Error(`no charge ${paymentId}`)
  p.status = 'RECEIVED'
}

async function activeWorld() {
  const w = makeWorld()
  const r = await subscribe(w)
  if (!r.ok) throw new Error('setup')
  pay(w, 'pay_1')
  await webhook(w, 'pay_1')
  return w
}

describe('subscribing with Pix', () => {
  it('creates a monthly subscription in the company Asaas with the sub: reference, 30 minutes to pay, saved pending', async () => {
    const w = makeWorld()
    const r = await subscribe(w)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.subscription.status).toBe('pending')
    expect(r.subscription.price_cents).toBe(12000)
    expect(r.subscription.pix_payload).toContain('pay_1')
    expect(Date.parse(r.subscription.pay_expires_at as string) - NOW.getTime()).toBe(30 * 60_000)
    expect(w.asaas.subscriptions.get('sub_1')).toMatchObject({ value: 120, externalReference: subscriptionReference(r.subscription.id), deleted: false })
    expect(w.asaas.state.subscriptionArgs[0]).toMatchObject({ value: 120, nextDueDate: '2030-01-07', description: 'Assinatura - Mensal 4 cortes' })
    expect(w.asaas.state.customerArgs[0]).toMatchObject({ cpfCnpj: CPF })
    // The CPF is sent to Asaas and never stored here.
    expect(JSON.stringify(w.tables)).not.toContain(CPF)
    expect(w.sub()).toMatchObject({ status: 'pending', contact_id: CONTACT, plan_id: PLAN, asaas_subscription_id: 'sub_1', asaas_payment_id: 'pay_1' })
  })

  it('the price comes from the plan, never from the request', async () => {
    const w = makeWorld({ plan: { price_cents: 4500 } })
    await subscribe(w, { ...({ price_cents: 1 } as object) })
    expect(w.asaas.subscriptions.get('sub_1')?.value).toBe(45)
  })

  it('refuses an invalid CPF before touching Asaas', async () => {
    const w = makeWorld()
    for (const cpf of ['', '123', '11111111111', 42, null]) expect(await subscribe(w, { cpf })).toMatchObject({ ok: false, kind: 'cpf' })
    expect(w.asaas.calls).toEqual([])
  })

  it('a plan that is off, off the page or of another company is unavailable; so is a company without Asaas', async () => {
    for (const plan of [{ active: false }, { on_page: false }, { account_id: OTHER_ACC }]) {
      const w = makeWorld({ plan })
      expect(await subscribe(w)).toMatchObject({ ok: false, kind: 'unavailable' })
      expect(w.asaas.calls).toEqual([])
    }
    expect(await subscribe(makeWorld({ settings: { asaas_key_enc: null } }))).toMatchObject({ ok: false, kind: 'unavailable' })
  })

  it('asking again returns the Pix that is open (one subscription), and a new one once it ran out', async () => {
    const w = makeWorld()
    const a = await subscribe(w)
    const b = await subscribe(w)
    expect(a.ok && b.ok && a.subscription.id === b.subscription.id).toBe(true)
    expect(w.asaas.state.subscriptions).toBe(1)
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    const c = await subscribe(w)
    expect(c.ok && a.ok && c.subscription.id !== a.subscription.id).toBe(true)
    // The expired one was voided: its charge and its subscription are gone in Asaas.
    expect(w.asaas.subscriptions.get('sub_1')?.deleted).toBe(true)
    expect(w.asaas.payments.get('pay_1')?.deleted).toBe(true)
  })

  it('a customer who already has the plan is told so and nothing is charged', async () => {
    const w = await activeWorld()
    const before = w.asaas.calls.length
    expect(await subscribe(w)).toMatchObject({ ok: false, kind: 'exists' })
    expect(w.asaas.calls.length).toBe(before)
  })

  it('a failed charge or QR deletes the subscription it made, and says why', async () => {
    const w = makeWorld()
    w.asaas.state.failQr = new TenantAsaasError('no pix key', 400)
    const r = await subscribe(w)
    expect(r).toMatchObject({ ok: false, kind: 'charge' })
    expect(w.asaas.subscriptions.get('sub_1')?.deleted).toBe(true)
    expect(w.tables.booking_subscriptions).toHaveLength(0)
    const w2 = makeWorld()
    w2.asaas.state.failSubscription = new TenantAsaasError('boom', 500)
    expect(await subscribe(w2)).toMatchObject({ ok: false, kind: 'charge' })
  })

  it('the Asaas connection changing meanwhile discards the subscription it made', async () => {
    const w = makeWorld()
    const spy = vi.spyOn(w.asaas.api, 'getPixQrCode').mockImplementation(async () => {
      w.settings.version += 1
      return { encodedImage: 'QUJD', payload: '000201pix' }
    })
    expect(await subscribe(w)).toMatchObject({ ok: false, kind: 'unavailable' })
    spy.mockRestore()
    expect(w.asaas.subscriptions.get('sub_1')?.deleted).toBe(true)
  })
})

describe('the webhook: the body only says WHICH charge, the charge is read again from Asaas', () => {
  it('the first charge paid activates the contract; the same webhook again changes nothing', async () => {
    const w = makeWorld()
    await subscribe(w)
    pay(w, 'pay_1')
    expect((await webhook(w, 'pay_1')).body).toEqual({ ok: true, action: 'paid' })
    expect(w.sub()).toMatchObject({ status: 'active' })
    expect((await webhook(w, 'pay_1')).body).toEqual({ ok: true, action: 'none' })
    expect((await webhook(w, 'pay_1')).body).toEqual({ ok: true, action: 'none' })
    expect(w.tables.booking_client_packages).toHaveLength(1)
  })

  it('a webhook for a charge that is not paid in Asaas changes nothing, whatever the body says', async () => {
    const w = makeWorld()
    await subscribe(w)
    expect((await webhook(w, 'pay_1')).body).toEqual({ ok: true, action: 'unpaid' })
    expect(w.sub()).toMatchObject({ status: 'pending' })
    expect(w.rpcNames()).not.toContain('booking_subscription_record_payment')
  })

  it('the next months are new charges of the same subscription, each granting one month', async () => {
    const w = await activeWorld()
    const m2 = w.asaas.chargeNext('sub_1')
    pay(w, m2)
    expect((await webhook(w, m2)).body).toEqual({ ok: true, action: 'paid' })
    expect((await webhook(w, m2)).body).toEqual({ ok: true, action: 'none' })
    expect(w.tables.booking_client_packages).toHaveLength(2)
    expect(w.rpcCalls.filter((c) => c.fn === 'booking_subscription_record_payment').every((c) => c.args.p_cents === 12000)).toBe(true)
  })

  it('a charge whose value, customer or subscription is not ours is not believed', async () => {
    const w = await activeWorld()
    const m2 = w.asaas.chargeNext('sub_1')
    pay(w, m2)
    w.asaas.payments.get(m2)!.value = 1
    expect((await webhook(w, m2)).body).toEqual({ ok: true, action: 'mismatch' })
    w.asaas.payments.get(m2)!.value = 120
    w.asaas.payments.get(m2)!.customer = 'cus_other'
    expect((await webhook(w, m2)).body).toEqual({ ok: true, action: 'mismatch' })
    w.asaas.payments.get(m2)!.customer = 'cus_1'
    w.asaas.payments.get(m2)!.externalReference = 'sub:other'
    expect((await webhook(w, m2)).body).toEqual({ ok: true, action: 'mismatch' })
    expect(w.tables.booking_client_packages).toHaveLength(1)
  })

  it('the first month of a pending contract is only THE charge made for it', async () => {
    const w = makeWorld()
    await subscribe(w)
    const other = w.asaas.chargeNext('sub_1')
    pay(w, other)
    expect((await webhook(w, other)).body).toEqual({ ok: true, action: 'mismatch' })
    expect(w.sub()).toMatchObject({ status: 'pending' })
  })

  it('a charge Asaas does not know, or that is not of a subscription of ours, is ignored with a 200', async () => {
    const w = await activeWorld()
    expect((await webhook(w, 'pay_nope')).body).toEqual({ ok: true, ignored: true })
    w.asaas.payments.set('pay_oneoff', { id: 'pay_oneoff', customer: 'cus_1', value: 120, status: 'RECEIVED' })
    expect((await webhook(w, 'pay_oneoff')).body).toEqual({ ok: true, ignored: true })
    w.asaas.payments.set('pay_foreign', { id: 'pay_foreign', customer: 'cus_1', value: 120, status: 'RECEIVED', subscription: 'sub_of_another_company' })
    expect((await webhook(w, 'pay_foreign')).body).toEqual({ ok: true, ignored: true })
  })

  it('a wrong token does nothing and does not even read the charge', async () => {
    const w = makeWorld()
    await subscribe(w)
    pay(w, 'pay_1')
    const calls = w.asaas.calls.length
    expect((await webhook(w, 'pay_1', 'b'.repeat(64))).status).toBe(401)
    expect(w.asaas.calls.length).toBe(calls)
    expect(w.sub()).toMatchObject({ status: 'pending' })
  })

  it('a charge paid after the contract was cancelled is recorded for the refund, not granted', async () => {
    const w = await activeWorld()
    Object.assign(w.sub()!, { status: 'cancelled' })
    const m2 = w.asaas.chargeNext('sub_1')
    pay(w, m2)
    expect((await webhook(w, m2)).body).toEqual({ ok: true, action: 'none' })
    expect(w.tables.booking_client_packages).toHaveLength(1)
  })

  it('an Asaas failure answers 500 so that Asaas delivers it again', async () => {
    const w = makeWorld()
    await subscribe(w)
    vi.spyOn(w.asaas.api, 'getPayment').mockRejectedValueOnce(new TenantAsaasError('down', 503))
    expect((await webhook(w, 'pay_1')).status).toBe(500)
  })
})

describe("the customer's own screen", () => {
  it('flips to paid by reading Asaas (at most every 8 seconds), and only for the owner', async () => {
    const w = makeWorld()
    const r = await subscribe(w)
    if (!r.ok) throw new Error('setup')
    const id = r.subscription.id
    const look = () => ownSubscriptionStatus(w.db, w.deps, { accountId: ACC, contactId: CONTACT, id })
    expect(await look()).toMatchObject({ status: 'pending' })
    pay(w, 'pay_1')
    const reads = w.asaas.calls.length
    expect(await look()).toMatchObject({ status: 'pending' })
    expect(w.asaas.calls.length).toBe(reads)
    w.clock.now = new Date(NOW.getTime() + 9_000)
    expect(await look()).toMatchObject({ status: 'active', pix_payload: null, pix_qr: null })
    expect(await ownSubscriptionStatus(w.db, w.deps, { accountId: ACC, contactId: OTHER_CONTACT, id })).toBeNull()
    expect(await ownSubscriptionStatus(w.db, w.deps, { accountId: OTHER_ACC, contactId: CONTACT, id })).toBeNull()
  })
})

describe('the sweep', () => {
  it('a first Pix not paid in time: the charge and the subscription are deleted in Asaas and the contract is cancelled', async () => {
    const w = makeWorld()
    await subscribe(w)
    expect(await sweepSubscriptions(w.db, w.deps)).toMatchObject({ subscriptions_expired: 0 })
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    expect(await sweepSubscriptions(w.db, w.deps)).toMatchObject({ subscriptions_expired: 1 })
    expect(w.asaas.payments.get('pay_1')?.deleted).toBe(true)
    expect(w.asaas.subscriptions.get('sub_1')?.deleted).toBe(true)
    expect(w.sub()).toMatchObject({ status: 'cancelled', cancel_reason: 'Pix não pago no prazo' })
  })

  it('a Pix paid just before the sweep wins: the contract becomes active and nothing is deleted', async () => {
    const w = makeWorld()
    await subscribe(w)
    pay(w, 'pay_1')
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    expect(await sweepSubscriptions(w.db, w.deps)).toMatchObject({ subscriptions_expired: 0, subscriptions_paid: 1 })
    expect(w.sub()).toMatchObject({ status: 'active' })
    expect(w.asaas.subscriptions.get('sub_1')?.deleted).toBe(false)
  })

  it('a charge paid while the delete runs wins too', async () => {
    const w = makeWorld()
    await subscribe(w)
    w.asaas.state.deleteFailsAndPays = true
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    expect(await sweepSubscriptions(w.db, w.deps)).toMatchObject({ subscriptions_paid: 1, subscription_errors: 0 })
    expect(w.sub()).toMatchObject({ status: 'active' })
  })

  it('an Asaas failure is counted and retried by the next tick, never stuck', async () => {
    const w = makeWorld()
    await subscribe(w)
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    w.asaas.state.failDeleteSubscription = new TenantAsaasError('down', 503)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await sweepSubscriptions(w.db, w.deps)).toMatchObject({ subscription_errors: 1, subscriptions_expired: 0 })
    spy.mockRestore()
    w.asaas.state.failDeleteSubscription = null
    expect(await sweepSubscriptions(w.db, w.deps)).toMatchObject({ subscriptions_expired: 1 })
  })

  it('finds a mensalidade the webhook missed, and asks Asaas at most once an hour', async () => {
    const w = await activeWorld()
    // The paid month ends; Asaas made the next charge and the customer paid it, but the webhook never came.
    w.clock.now = new Date(Date.parse(w.sub()!.current_period_end as string) + DAY)
    pay(w, w.asaas.chargeNext('sub_1'))
    expect(await sweepSubscriptions(w.db, w.deps)).toMatchObject({ subscriptions_paid: 1 })
    expect(w.tables.booking_client_packages).toHaveLength(2)
    // The renewed contract is not asked about again; and a contract with nothing new waits an hour.
    w.clock.now = new Date(Date.parse(w.sub()!.current_period_end as string) + DAY)
    expect(await sweepSubscriptions(w.db, w.deps)).toMatchObject({ subscriptions_paid: 0 })
    const calls = w.asaas.calls.length
    w.clock.now = new Date(w.clock.now.getTime() + 30 * 60_000)
    await sweepSubscriptions(w.db, w.deps)
    expect(w.asaas.calls.length).toBe(calls)
  })
})

describe('cancelling', () => {
  it('an admin cancels: Asaas is cancelled, the contract is cancelled, the month already paid is untouched', async () => {
    const w = await activeWorld()
    expect(await cancelSubscription(w.db, w.deps, { accountId: ACC, id: w.sub()!.id as string, actorId: ACTOR, reason: 'Mudou de cidade' })).toBe('cancelled')
    expect(w.asaas.subscriptions.get('sub_1')?.deleted).toBe(true)
    expect(w.sub()).toMatchObject({ status: 'cancelled', cancel_reason: 'Mudou de cidade', cancelled_by: ACTOR })
    expect(w.tables.booking_client_packages).toHaveLength(1)
  })

  it('a customer giving up an unpaid first Pix records why, not "Pix não pago no prazo"', async () => {
    const w = makeWorld()
    await subscribe(w)
    expect(await cancelSubscription(w.db, w.deps, { accountId: ACC, id: w.sub()!.id as string, contactId: CONTACT })).toBe('cancelled')
    expect(w.sub()).toMatchObject({ status: 'cancelled', cancel_reason: 'Cancelada pelo cliente' })
    expect(w.asaas.subscriptions.get('sub_1')?.deleted).toBe(true)
  })

  it('the customer cancels only his own', async () => {
    const w = await activeWorld()
    const id = w.sub()!.id as string
    await expect(cancelSubscription(w.db, w.deps, { accountId: ACC, id, contactId: OTHER_CONTACT })).rejects.toMatchObject({ status: 404 })
    await expect(cancelSubscription(w.db, w.deps, { accountId: OTHER_ACC, id, contactId: CONTACT })).rejects.toMatchObject({ status: 404 })
    expect(w.sub()).toMatchObject({ status: 'active' })
    expect(await cancelSubscription(w.db, w.deps, { accountId: ACC, id, contactId: CONTACT })).toBe('cancelled')
    expect(w.sub()).toMatchObject({ cancel_reason: 'Cancelada pelo cliente', cancelled_by: null })
  })

  it('cancelling twice is refused', async () => {
    const w = await activeWorld()
    const input = { accountId: ACC, id: w.sub()!.id as string, actorId: ACTOR, reason: 'x' }
    await cancelSubscription(w.db, w.deps, input)
    await expect(cancelSubscription(w.db, w.deps, input)).rejects.toMatchObject({ status: 409 })
  })

  it('when Asaas fails the contract stays cancel_pending and the sweep finishes it', async () => {
    const w = await activeWorld()
    w.asaas.state.failDeleteSubscription = new TenantAsaasError('down', 503)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await cancelSubscription(w.db, w.deps, { accountId: ACC, id: w.sub()!.id as string, actorId: ACTOR, reason: 'x' })).toBe('pending')
    expect(w.sub()).toMatchObject({ status: 'cancel_pending', cancel_attempts: 1 })
    w.asaas.state.failDeleteSubscription = null
    expect(await sweepSubscriptions(w.db, w.deps)).toMatchObject({ subscriptions_cancelled: 1 })
    spy.mockRestore()
    expect(w.sub()).toMatchObject({ status: 'cancelled' })
  })

  it('after 24 failed attempts it stops and says so in the log', async () => {
    const w = await activeWorld()
    w.asaas.state.failDeleteSubscription = new TenantAsaasError('down', 503)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await cancelSubscription(w.db, w.deps, { accountId: ACC, id: w.sub()!.id as string, actorId: ACTOR, reason: 'x' })
    for (let i = 0; i < 30; i++) await sweepSubscriptions(w.db, w.deps)
    expect(w.sub()).toMatchObject({ status: 'cancel_pending', cancel_attempts: 24 })
    expect(spy.mock.calls.filter((c) => String(c[0]).includes('GAVE UP'))).toHaveLength(1)
    spy.mockRestore()
  })

  it('an unpaid first Pix is voided (with the admin and the reason on record)', async () => {
    const w = makeWorld()
    await subscribe(w)
    expect(await cancelSubscription(w.db, w.deps, { accountId: ACC, id: w.sub()!.id as string, actorId: ACTOR, reason: 'Desistiu' })).toBe('cancelled')
    expect(w.sub()).toMatchObject({ status: 'cancelled', cancel_reason: 'Desistiu', cancelled_by: ACTOR })
    expect(w.asaas.subscriptions.get('sub_1')?.deleted).toBe(true)
  })

  it('a Pix paid while the admin cancels becomes active and is then cancelled like any paid contract', async () => {
    const w = makeWorld()
    await subscribe(w)
    pay(w, 'pay_1')
    expect(await cancelSubscription(w.db, w.deps, { accountId: ACC, id: w.sub()!.id as string, actorId: ACTOR, reason: 'x' })).toBe('cancelled')
    expect(w.tables.booking_client_packages).toHaveLength(1)
  })
})

describe('selling at the counter', () => {
  const sell = (w: World, over: Partial<Parameters<typeof sellSubscriptionAtCounter>[2]> = {}) =>
    sellSubscriptionAtCounter(w.db, w.deps, { accountId: ACC, actorId: ACTOR, contactId: CONTACT, planId: PLAN, cpf: CPF, payments: [{ method: 'cash', cents: 12000 }], ...over })

  it('creates the Asaas subscription starting one month from today and saves the first month as paid at the counter', async () => {
    const w = makeWorld()
    const r = await sell(w)
    expect(r).toMatchObject({ status: 'active', price_cents: 12000 })
    // 2030-01-07 + one month: the subscription in Asaas starts charging at the end of period 1.
    expect(w.asaas.state.subscriptionArgs[0]).toMatchObject({ value: 120, nextDueDate: '2030-02-07' })
    expect(w.asaas.state.customerArgs[0]).toMatchObject({ cpfCnpj: CPF })
    expect(JSON.stringify(w.tables)).not.toContain(CPF)
    const call = w.rpcCalls.find((c) => c.fn === 'booking_subscription_sell_counter')!
    expect(call.args).toMatchObject({ p_account_id: ACC, p_actor_id: ACTOR, p_expected_version: 0, p_payments: [{ method: 'cash', cents: 12000 }] })
    expect(call.args.p_row).toMatchObject({ contact_id: CONTACT, plan_id: PLAN, asaas_subscription_id: 'sub_1' })
    expect(w.sub()).toMatchObject({ source: 'counter', status: 'active' })
  })

  it('needs a valid CPF (Asaas charges the next months) and a connected Asaas', async () => {
    const w = makeWorld()
    await expect(sell(w, { cpf: '123' })).rejects.toMatchObject({ status: 400 })
    expect(w.asaas.calls).toEqual([])
    await expect(sell(makeWorld({ settings: { asaas_key_enc: null } }))).rejects.toMatchObject({ status: 409 })
    await expect(sell(makeWorld({ plan: { active: false } }))).rejects.toMatchObject({ status: 404 })
  })

  it('when the database refuses (payments off, a viewer, a live contract), the Asaas subscription is deleted again', async () => {
    const w = makeWorld()
    await expect(sell(w, { payments: [{ method: 'cash', cents: 11999 }] })).rejects.toMatchObject({ status: 400 })
    expect(w.asaas.subscriptions.get('sub_1')?.deleted).toBe(true)
    await expect(sell(w, { actorId: 'viewer' })).rejects.toMatchObject({ status: 403 })
    expect(w.asaas.subscriptions.get('sub_2')?.deleted).toBe(true)
    await sell(w)
    await expect(sell(w)).rejects.toMatchObject({ status: 409 })
    expect(w.asaas.subscriptions.get('sub_4')?.deleted).toBe(true)
    expect(w.tables.booking_subscriptions).toHaveLength(1)
  })

  it('an Asaas failure is reported in Portuguese and leaves nothing behind', async () => {
    const w = makeWorld()
    w.asaas.state.failSubscription = new TenantAsaasError('boom', 500)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(sell(w)).rejects.toMatchObject({ status: 422 })
    spy.mockRestore()
    expect(w.tables.booking_subscriptions).toHaveLength(0)
  })
})
