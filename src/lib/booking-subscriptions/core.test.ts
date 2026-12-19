import { describe, expect, it } from 'vitest'

import {
  cancelSubscriptionSchema,
  decideSubscriptionPayment,
  nextMonthDate,
  planInputSchema,
  sellSubscriptionSchema,
  subscriptionReference,
  subscriptionState,
} from './core'

const SVC = '00000000-0000-4000-8000-0000000000a1'
const ID = '00000000-0000-4000-8000-0000000000b1'
const row = { id: ID, asaas_subscription_id: 'sub_1', asaas_customer_id: 'cus_1', price_cents: 12000 }
const charge = { id: 'pay_9', customer: 'cus_1', value: 120, status: 'RECEIVED', subscription: 'sub_1', externalReference: subscriptionReference(ID) }

describe('plan input', () => {
  const plan = { name: ' Mensal ', price_cents: 12000, items: [{ service_id: SVC, qty: 4 }], on_page: true, active: true }
  it('accepts a plan and trims the name', () => {
    expect(planInputSchema.parse(plan).name).toBe('Mensal')
  })
  it('refuses a price under R$ 1,00, no items, eleven items, a repeated service and a quantity over 100', () => {
    expect(planInputSchema.safeParse({ ...plan, price_cents: 99 }).success).toBe(false)
    expect(planInputSchema.safeParse({ ...plan, items: [] }).success).toBe(false)
    const eleven = Array.from({ length: 11 }, (_, i) => ({ service_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, qty: 1 }))
    expect(planInputSchema.safeParse({ ...plan, items: eleven }).success).toBe(false)
    expect(planInputSchema.safeParse({ ...plan, items: [{ service_id: SVC, qty: 1 }, { service_id: SVC, qty: 2 }] }).success).toBe(false)
    expect(planInputSchema.safeParse({ ...plan, items: [{ service_id: SVC, qty: 101 }] }).success).toBe(false)
  })
})

describe('sale and cancel input', () => {
  it('a counter sale needs the client, the plan, the CPF and payments', () => {
    const ok = { contact_id: ID, plan_id: SVC, cpf: '529.982.247-25', payments: [{ method: 'cash', cents: 12000 }] }
    expect(sellSubscriptionSchema.safeParse(ok).success).toBe(true)
    expect(sellSubscriptionSchema.safeParse({ ...ok, payments: [] }).success).toBe(false)
    expect(sellSubscriptionSchema.safeParse({ ...ok, payments: [{ method: 'gold', cents: 1 }] }).success).toBe(false)
    expect(sellSubscriptionSchema.safeParse({ ...ok, cpf: undefined }).success).toBe(false)
  })
  it('a cancel needs a reason of 1 to 200 characters', () => {
    expect(cancelSubscriptionSchema.safeParse({ reason: ' ' }).success).toBe(false)
    expect(cancelSubscriptionSchema.safeParse({ reason: 'x'.repeat(201) }).success).toBe(false)
    expect(cancelSubscriptionSchema.parse({ reason: ' mudou ' }).reason).toBe('mudou')
  })
})

describe('nextMonthDate (the day the Asaas subscription starts for a counter sale)', () => {
  it('adds one calendar month', () => {
    expect(nextMonthDate('2030-01-07')).toBe('2030-02-07')
    expect(nextMonthDate('2030-12-15')).toBe('2031-01-15')
  })
  it('clamps to the end of a shorter month, like the database', () => {
    expect(nextMonthDate('2030-01-31')).toBe('2030-02-28')
    expect(nextMonthDate('2032-01-31')).toBe('2032-02-29')
    expect(nextMonthDate('2030-03-31')).toBe('2030-04-30')
  })
})

describe('decideSubscriptionPayment: nothing is believed until the charge read from Asaas matches the contract', () => {
  it('a received charge of this subscription, customer and value is paid', () => {
    expect(decideSubscriptionPayment(row, charge)).toEqual({ kind: 'paid' })
    expect(decideSubscriptionPayment(row, { ...charge, status: 'CONFIRMED' })).toEqual({ kind: 'paid' })
  })
  it('a charge that Asaas does not know is gone', () => {
    expect(decideSubscriptionPayment(row, null)).toEqual({ kind: 'gone' })
    expect(decideSubscriptionPayment(row, { ...charge, deleted: true })).toEqual({ kind: 'gone' })
  })
  it('another subscription, customer or value is a mismatch', () => {
    expect(decideSubscriptionPayment(row, { ...charge, subscription: 'sub_2' })).toEqual({ kind: 'mismatch', field: 'subscription' })
    const { subscription: _s, ...oneOff } = charge
    void _s
    expect(decideSubscriptionPayment(row, oneOff)).toEqual({ kind: 'mismatch', field: 'subscription' })
    expect(decideSubscriptionPayment(row, { ...charge, customer: 'cus_2' })).toEqual({ kind: 'mismatch', field: 'customer' })
    expect(decideSubscriptionPayment(row, { ...charge, value: 1.2 })).toEqual({ kind: 'mismatch', field: 'value' })
  })
  it('a reference of another contract is a mismatch; an absent one is accepted (the subscription id already binds it)', () => {
    expect(decideSubscriptionPayment(row, { ...charge, externalReference: 'sub:other' })).toEqual({ kind: 'mismatch', field: 'reference' })
    const { externalReference: _r, ...noRef } = charge
    void _r
    expect(decideSubscriptionPayment(row, noRef)).toEqual({ kind: 'paid' })
  })
  it('unpaid, refunded and refunding are told apart', () => {
    expect(decideSubscriptionPayment(row, { ...charge, status: 'PENDING' })).toEqual({ kind: 'unpaid' })
    expect(decideSubscriptionPayment(row, { ...charge, status: 'REFUNDED' })).toEqual({ kind: 'refunded' })
    expect(decideSubscriptionPayment(row, { ...charge, refundInProgress: true })).toEqual({ kind: 'refunding' })
  })
})

describe('subscriptionState: what the person sees', () => {
  const now = new Date('2030-01-15T12:00:00Z')
  const future = '2030-02-01T00:00:00Z'
  const past = '2030-01-01T00:00:00Z'
  it('pending while the first Pix is open', () => {
    expect(subscriptionState({ status: 'pending', current_period_end: null }, now)).toBe('pending')
  })
  it('active while the paid month is running, late when it ended without the next payment', () => {
    expect(subscriptionState({ status: 'active', current_period_end: future }, now)).toBe('active')
    expect(subscriptionState({ status: 'active', current_period_end: past }, now)).toBe('late')
  })
  it('a cancelled contract still shows the paid month until it ends', () => {
    expect(subscriptionState({ status: 'cancel_pending', current_period_end: future }, now)).toBe('cancelling')
    expect(subscriptionState({ status: 'cancel_pending', current_period_end: past }, now)).toBe('cancelling')
    expect(subscriptionState({ status: 'cancelled', current_period_end: future }, now)).toBe('ending')
    expect(subscriptionState({ status: 'cancelled', current_period_end: past }, now)).toBe('cancelled')
    expect(subscriptionState({ status: 'cancelled', current_period_end: null }, now)).toBe('cancelled')
  })
})
