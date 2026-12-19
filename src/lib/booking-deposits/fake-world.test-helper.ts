// Test-only: an in-memory company Asaas, an in-memory database and the agenda port, wired like
// production, so the money timelines can be played end to end without any network.

import { makeFakeDb } from '@/lib/lgpd/fake-db.test-helper'

import { TenantAsaasError, type TenantAsaas } from './asaas'
import { hashToken } from './core'
import type { DepositDeps, PaymentSettings } from './service'

export interface FakePayment {
  id: string
  customer: string
  value: number
  status: string
  deleted?: boolean
  externalReference?: string
  subscription?: string
}

export const ACC = '00000000-0000-4000-8000-00000000000a'
export const OTHER_ACC = '00000000-0000-4000-8000-00000000000b'
export const EVENT = '00000000-0000-4000-8000-0000000000e1'
export const CONTACT = '00000000-0000-4000-8000-0000000000c1'
export const TOKEN = 'a'.repeat(64)
export const OTHER_TOKEN = 'b'.repeat(64)
export const PATH_ID = '1'.repeat(32)
export const OTHER_PATH_ID = '2'.repeat(32)
export const NOW = new Date('2030-01-07T12:00:00.000Z')

type Row = Record<string, unknown>

/** One company's Asaas. `calls` is what the SempreCRM asked it, in order. */
export function makeFakeAsaas() {
  const payments = new Map<string, FakePayment>()
  const calls: string[] = []
  const state = {
    customers: 0,
    payments: 0,
    failCustomer: null as TenantAsaasError | null,
    failPayment: null as TenantAsaasError | null,
    failQr: null as TenantAsaasError | null,
    failRefund: null as TenantAsaasError | null,
    /** A delete that fails because the customer paid a second ago. */
    deleteFailsAndPays: false,
    /** Refunds stay in progress instead of completing. */
    refundStaysPending: false,
    customerArgs: [] as unknown[],
    dueDates: [] as string[],
    subscriptions: 0,
    failSubscription: null as TenantAsaasError | null,
    failDeleteSubscription: null as TenantAsaasError | null,
    subscriptionArgs: [] as unknown[],
  }
  /** Asaas subscriptions (migration 121); `deleted` ones refuse nothing, like the real thing. */
  const subscriptions = new Map<string, { id: string; customer: string; value: number; externalReference: string; deleted: boolean }>()
  /** The monthly charge Asaas makes after the first one: a new PENDING charge of the subscription. */
  const chargeNext = (subId: string): string => {
    const sub = subscriptions.get(subId)
    if (!sub) throw new Error(`no subscription ${subId}`)
    const id = `pay_${++state.payments}`
    payments.set(id, { id, customer: sub.customer, value: sub.value, status: 'PENDING', externalReference: sub.externalReference, subscription: subId })
    return id
  }
  const api: TenantAsaas = {
    async checkKey() {
      calls.push('checkKey')
    },
    async createCustomer(input) {
      calls.push('createCustomer')
      state.customerArgs.push(input)
      if (state.failCustomer) throw state.failCustomer
      return { id: `cus_${++state.customers}` }
    },
    async createPixPayment(input) {
      calls.push('createPixPayment')
      state.dueDates.push(input.dueDate)
      if (state.failPayment) throw state.failPayment
      const id = `pay_${++state.payments}`
      payments.set(id, { id, customer: input.customer, value: input.value, status: 'PENDING', externalReference: input.externalReference })
      return { id }
    },
    async getPixQrCode(id) {
      calls.push(`getPixQrCode:${id}`)
      if (state.failQr) throw state.failQr
      return { encodedImage: 'QUJD', payload: `000201pix${id}` }
    },
    async getPayment(id) {
      calls.push(`getPayment:${id}`)
      const p = payments.get(id)
      return p ? { ...p } : null
    },
    async deletePayment(id) {
      calls.push(`deletePayment:${id}`)
      const p = payments.get(id)
      if (!p) return
      if (state.deleteFailsAndPays) {
        p.status = 'RECEIVED'
        throw new TenantAsaasError('cannot delete a received payment', 400, ['Não é possível remover uma cobrança recebida'])
      }
      if (p.status === 'RECEIVED') throw new TenantAsaasError('cannot delete a received payment', 400)
      // Real Asaas: the charge is flagged deleted and may still say PENDING.
      p.deleted = true
    },
    async createSubscription(input) {
      calls.push('createSubscription')
      state.subscriptionArgs.push(input)
      if (state.failSubscription) throw state.failSubscription
      const id = `sub_${++state.subscriptions}`
      subscriptions.set(id, { id, customer: input.customer, value: input.value, externalReference: input.externalReference, deleted: false })
      chargeNext(id)
      return { id }
    },
    async listSubscriptionPayments(id) {
      calls.push(`listSubscriptionPayments:${id}`)
      return [...payments.values()].filter((p) => p.subscription === id).map((p) => ({ id: p.id }))
    },
    async deleteSubscription(id) {
      calls.push(`deleteSubscription:${id}`)
      if (state.failDeleteSubscription) throw state.failDeleteSubscription
      const sub = subscriptions.get(id)
      if (!sub) return
      sub.deleted = true
      // Asaas drops the charges not paid yet along with the subscription.
      for (const p of payments.values()) if (p.subscription === id && p.status === 'PENDING') p.deleted = true
    },
    async refundPayment(id) {
      calls.push(`refundPayment:${id}`)
      if (state.failRefund) throw state.failRefund
      const p = payments.get(id)
      if (!p || p.status !== 'RECEIVED') throw new TenantAsaasError('only paid charges are refunded', 400)
      p.status = state.refundStaysPending ? 'REFUND_IN_PROGRESS' : 'REFUNDED'
    },
    async createWebhook() {
      calls.push('createWebhook')
      return { id: 'wh_1' }
    },
    async deleteWebhook() {
      calls.push('deleteWebhook')
    },
  }
  return { api, payments, calls, state, subscriptions, chargeNext }
}

export function makeWorld(over: { settings?: Partial<PaymentSettings>; eventStatus?: string; holdMinutes?: number } = {}) {
  const asaas = makeFakeAsaas()
  const settings: Row = {
    account_id: ACC,
    asaas_env: 'sandbox',
    asaas_key_enc: 'enc',
    webhook_token_hash: hashToken(TOKEN),
    webhook_path_id: PATH_ID,
    version: 0,
    asaas_webhook_id: 'wh_1',
    deposit_mode: 'percent',
    deposit_fixed_cents: null,
    deposit_percent: 30,
    hold_minutes: over.holdMinutes ?? 30,
    ...over.settings,
  }
  const tables: Record<string, Row[]> = {
    booking_payment_settings: [
      settings,
      { account_id: OTHER_ACC, asaas_env: 'sandbox', asaas_key_enc: 'enc2', webhook_token_hash: hashToken(OTHER_TOKEN), webhook_path_id: OTHER_PATH_ID, version: 0, deposit_mode: 'none', hold_minutes: 30 },
    ],
    booking_deposits: [],
    booking_asaas_customers: [],
    booking_closings: [],
    audit_log: [],
    contacts: [{ id: CONTACT, account_id: ACC, name: 'Ana Souza', phone: '+5511987654321' }],
    agenda_services: [{ id: 'svc1', account_id: ACC, name: 'Corte', price_cents: 8000 }],
    calendar_events: [{ id: EVENT, account_id: ACC, status: over.eventStatus ?? 'scheduled' }],
  }
  const clock = { now: new Date(NOW) }
  const statusCalls: string[] = []

  /** The sweep list, as booking_deposits_to_settle computes it in SQL. */
  const toSettle = () => {
    const out: { id: string; account_id: string; event_id: string; reason: string }[] = []
    for (const d of tables.booking_deposits) {
      const ev = tables.calendar_events.find((e) => e.id === d.event_id)
      if (!ev) continue
      let reason: string | null = null
      const requested = d.refund_requested_at ? Date.parse(d.refund_requested_at as string) : null
      const openClosing = tables.booking_closings.some((c) => c.event_id === d.event_id && !c.reopened_at)
      const firstReq = d.refund_first_requested_at ? Date.parse(d.refund_first_requested_at as string) : null
      if (d.status === 'paid' && firstReq && firstReq <= clock.now.getTime() - 24 * 3_600_000) reason = 'refund_failed'
      else if (d.status === 'pending' && Date.parse(d.expires_at as string) <= clock.now.getTime()) reason = 'expired'
      else if (d.status === 'pending' && !['scheduled', 'confirmed'].includes(ev.status as string)) reason = 'orphan'
      else if (d.status === 'paid' && !requested && ev.status === 'cancelled' && !openClosing && d.cancel_decision === 'keep') reason = 'keep'
      else if (d.status === 'paid' && !requested && ev.status === 'cancelled' && !openClosing) reason = 'refund'
      else if (d.status === 'paid' && !requested && ev.status === 'no_show') reason = 'keep'
      else if (d.status === 'paid' && !requested && ev.status === 'scheduled') reason = 'confirm'
      else if (d.status === 'paid' && requested && !openClosing && requested <= clock.now.getTime() - 60_000) reason = 'refund_check'
      if (reason) out.push({ id: d.id as string, account_id: d.account_id as string, event_id: d.event_id as string, reason })
    }
    return [...out, ...extraSettle]
  }
  const extraSettle: { id: string; account_id: string; event_id: string; reason: string }[] = []

  /** booking_deposit_insert: the version check and the unique keys, as in SQL. */
  const insertDeposit = (args: Record<string, unknown>) => {
    const row = args.p_row as Row
    const st = tables.booking_payment_settings.find((x) => x.account_id === row.account_id)
    if (!st || !st.asaas_key_enc || st.version !== args.p_expected_version) return { data: null, error: { code: 'AG017', message: 'booking_payments_changed' } }
    if (tables.booking_deposits.some((d) => d.event_id === row.event_id || (d.account_id === row.account_id && d.asaas_payment_id === row.asaas_payment_id))) {
      return { data: null, error: { code: '23505', message: 'duplicate key' } }
    }
    tables.booking_deposits.push({ ...row, status: 'pending', paid_at: null, refund_requested_at: null, refund_first_requested_at: null, refunded_at: null, cancel_decision: null, last_checked_at: null })
    return { data: row, error: null }
  }

  const fake = makeFakeDb(tables, {
    rpc: (fn, args) => {
      if (fn === 'booking_deposits_to_settle') return { data: toSettle(), error: null }
      if (fn === 'booking_deposit_insert') return insertDeposit(args)
      return { data: null, error: { message: `no rpc ${fn}` } }
    },
  })

  const deps: DepositDeps = {
    client: () => asaas.api,
    event: async (_db, accountId, eventId) => {
      const e = tables.calendar_events.find((x) => x.id === eventId && x.account_id === accountId)
      return e ? { status: e.status as string } : null
    },
    setStatus: async (_db, accountId, eventId, status) => {
      const e = tables.calendar_events.find((x) => x.id === eventId && x.account_id === accountId)
      if (!e) throw new Error('not found')
      statusCalls.push(`${eventId}:${status}`)
      e.status = status
    },
    now: () => new Date(clock.now),
  }
  const settingsRow = settings as unknown as PaymentSettings
  const deposit = () => tables.booking_deposits[0] as Row | undefined
  const event = () => tables.calendar_events[0] as Row
  return { db: fake.db, tables, asaas, deps, clock, statusCalls, settings: settingsRow, deposit, event, rpcCalls: fake.rpcCalls, extraSettle }
}

/** A pending deposit already charged (as chargeDeposit leaves it). */
export function seedPending(w: ReturnType<typeof makeWorld>, over: Row = {}) {
  w.asaas.payments.set('pay_1', { id: 'pay_1', customer: 'cus_1', value: 24, status: 'PENDING' })
  w.tables.booking_deposits.push({
    id: 'dep1',
    account_id: ACC,
    event_id: EVENT,
    contact_id: CONTACT,
    asaas_payment_id: 'pay_1',
    asaas_customer_id: 'cus_1',
    cents: 2400,
    status: 'pending',
    pix_payload: '000201',
    pix_qr: 'QUJD',
    expires_at: new Date(NOW.getTime() + 30 * 60_000).toISOString(),
    paid_at: null,
    refund_requested_at: null,
    refund_first_requested_at: null,
    refunded_at: null,
    cancel_decision: null,
    last_checked_at: null,
    ...over,
  })
}
