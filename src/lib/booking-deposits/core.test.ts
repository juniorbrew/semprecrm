import { describe, expect, it } from 'vitest'

import {
  brl,
  decidePayment,
  depositCents,
  hashToken,
  newWebhookToken,
  outcomeOnCancel,
  tokenMatchesHash,
  validateDepositSettings,
  withinChangeWindow,
  type DepositRules,
} from './core'

const fixed = (cents: number): DepositRules => ({ deposit_mode: 'fixed', deposit_fixed_cents: cents, deposit_percent: null })
const percent = (p: number): DepositRules => ({ deposit_mode: 'percent', deposit_fixed_cents: null, deposit_percent: p })
const none: DepositRules = { deposit_mode: 'none', deposit_fixed_cents: null, deposit_percent: null }

describe('depositCents', () => {
  it('no deposit when the company chose none', () => {
    expect(depositCents(none, 8000)).toBe(0)
    expect(depositCents({ ...none, deposit_fixed_cents: 3000 }, 8000)).toBe(0)
  })

  it('fixed: the value, capped by the price when there is one', () => {
    expect(depositCents(fixed(3000), 8000)).toBe(3000)
    expect(depositCents(fixed(3000), 2000)).toBe(2000)
    expect(depositCents(fixed(3000), null)).toBe(3000)
    expect(depositCents(fixed(3000), 0)).toBe(3000)
  })

  it('percent: of the price, rounded to the cent', () => {
    expect(depositCents(percent(30), 8000)).toBe(2400)
    expect(depositCents(percent(33), 1001)).toBe(330) // 330.33
    expect(depositCents(percent(50), 1999)).toBe(1000) // 999.5 -> 1000 (round half up)
    expect(depositCents(percent(100), 4500)).toBe(4500)
  })

  it('percent of a service without a price is no deposit', () => {
    expect(depositCents(percent(30), null)).toBe(0)
    expect(depositCents(percent(30), 0)).toBe(0)
    expect(depositCents(percent(30), undefined)).toBe(0)
  })

  it('under R$ 1,00 is not worth a charge', () => {
    expect(depositCents(percent(1), 5000)).toBe(0) // 50 cents
    expect(depositCents(percent(2), 5000)).toBe(100) // exactly R$ 1,00
    expect(depositCents(fixed(100), 99)).toBe(0)
  })

  it('a broken setting never yields a charge', () => {
    expect(depositCents({ deposit_mode: 'fixed', deposit_fixed_cents: null, deposit_percent: null }, 8000)).toBe(0)
    expect(depositCents({ deposit_mode: 'percent', deposit_fixed_cents: null, deposit_percent: null }, 8000)).toBe(0)
    expect(depositCents(percent(30), Number.NaN)).toBe(0)
  })
})

describe('refund windows', () => {
  const start = '2030-01-07T15:00:00Z'
  it('inside the window up to change_limit_hours before the start, outside after it', () => {
    expect(withinChangeWindow(start, new Date('2030-01-07T12:00:00Z'), 2)).toBe(true) // 3 h before
    expect(withinChangeWindow(start, new Date('2030-01-07T13:00:00Z'), 2)).toBe(true) // exactly 2 h
    expect(withinChangeWindow(start, new Date('2030-01-07T13:00:01Z'), 2)).toBe(false)
    expect(withinChangeWindow(start, new Date('2030-01-07T16:00:00Z'), 2)).toBe(false) // already started
  })

  it('a zero-hour window is open until the start', () => {
    expect(withinChangeWindow(start, new Date('2030-01-07T14:59:59Z'), 0)).toBe(true)
    expect(withinChangeWindow(start, new Date('2030-01-07T15:00:01Z'), 0)).toBe(false)
  })
})

describe('outcomeOnCancel', () => {
  it('a deposit nobody paid is voided', () => {
    expect(outcomeOnCancel('pending', 'client', true)).toBe('void')
    expect(outcomeOnCancel('pending', 'client', false)).toBe('void')
    expect(outcomeOnCancel('pending', 'company', false)).toBe('void')
  })

  it('the customer cancels inside the window: back; outside it: the company keeps it', () => {
    expect(outcomeOnCancel('paid', 'client', true)).toBe('refund')
    expect(outcomeOnCancel('paid', 'client', false)).toBe('keep')
  })

  it('the company cancels: always back, even outside the window', () => {
    expect(outcomeOnCancel('paid', 'company', true)).toBe('refund')
    expect(outcomeOnCancel('paid', 'company', false)).toBe('refund')
  })

  it('an already settled deposit is left alone', () => {
    for (const s of ['refunded', 'kept', 'expired'] as const) {
      expect(outcomeOnCancel(s, 'company', true)).toBe('none')
      expect(outcomeOnCancel(s, 'client', false)).toBe('none')
    }
  })
})

describe('decidePayment', () => {
  const dep = { asaas_payment_id: 'pay_1', asaas_customer_id: 'cus_1', cents: 2400 }
  const pay = (over: Record<string, unknown> = {}) => ({ id: 'pay_1', customer: 'cus_1', value: 24, status: 'PENDING', ...over })

  it('pending is unpaid', () => {
    expect(decidePayment(dep, pay())).toEqual({ kind: 'unpaid' })
    expect(decidePayment(dep, pay({ status: 'OVERDUE' }))).toEqual({ kind: 'unpaid' })
  })

  it('Pix received and confirmed are paid', () => {
    expect(decidePayment(dep, pay({ status: 'RECEIVED' }))).toEqual({ kind: 'paid' })
    expect(decidePayment(dep, pay({ status: 'CONFIRMED' }))).toEqual({ kind: 'paid' })
  })

  it('"received in cash" (marked by hand in the company\'s Asaas) is not our Pix', () => {
    expect(decidePayment(dep, pay({ status: 'RECEIVED_IN_CASH' }))).toEqual({ kind: 'unpaid' })
  })

  it('a deleted charge is gone even when it still says PENDING (Asaas answers 200 with deleted: true)', () => {
    expect(decidePayment(dep, pay({ deleted: true }))).toEqual({ kind: 'gone' })
    expect(decidePayment(dep, pay({ deleted: true, status: 'RECEIVED' }))).toEqual({ kind: 'gone' })
    expect(decidePayment(dep, null)).toEqual({ kind: 'gone' })
  })

  it('refund states', () => {
    expect(decidePayment(dep, pay({ status: 'REFUNDED' }))).toEqual({ kind: 'refunded' })
    expect(decidePayment(dep, pay({ status: 'REFUND_REQUESTED' }))).toEqual({ kind: 'refunding' })
    expect(decidePayment(dep, pay({ status: 'REFUND_IN_PROGRESS' }))).toEqual({ kind: 'refunding' })
  })

  it('a refund waiting in the refunds list (e.g. for the company to authorize it in Asaas) is refunding, though the charge still says RECEIVED', () => {
    // Seen in the sandbox: status RECEIVED + refunds[{status: AWAITING_CRITICAL_ACTION_AUTHORIZATION}].
    expect(decidePayment(dep, pay({ status: 'RECEIVED', refundInProgress: true }))).toEqual({ kind: 'refunding' })
    expect(decidePayment(dep, pay({ status: 'RECEIVED', refundInProgress: false }))).toEqual({ kind: 'paid' })
  })

  it('a different id, customer or value is never believed, even when it says RECEIVED', () => {
    expect(decidePayment(dep, pay({ status: 'RECEIVED', id: 'pay_2' }))).toEqual({ kind: 'mismatch', field: 'id' })
    expect(decidePayment(dep, pay({ status: 'RECEIVED', customer: 'cus_2' }))).toEqual({ kind: 'mismatch', field: 'customer' })
    expect(decidePayment(dep, pay({ status: 'RECEIVED', customer: undefined }))).toEqual({ kind: 'mismatch', field: 'customer' })
    expect(decidePayment(dep, pay({ status: 'RECEIVED', value: 1 }))).toEqual({ kind: 'mismatch', field: 'value' })
    expect(decidePayment(dep, pay({ status: 'RECEIVED', value: 24.01 }))).toEqual({ kind: 'mismatch', field: 'value' })
    expect(decidePayment(dep, pay({ status: 'RECEIVED', value: '24' as unknown as number }))).toEqual({ kind: 'mismatch', field: 'value' })
  })

  it('compares the value in cents, so 0.1 + 0.2 style floats still match', () => {
    expect(decidePayment({ ...dep, cents: 1010 }, pay({ value: 10.1, status: 'RECEIVED' }))).toEqual({ kind: 'paid' })
    expect(decidePayment({ ...dep, cents: 30 }, pay({ value: 0.1 + 0.2, status: 'RECEIVED' }))).toEqual({ kind: 'paid' })
  })
})

describe('webhook token', () => {
  it('is 64 hex chars and stored only as its SHA-256', () => {
    const token = newWebhookToken()
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/)
    expect(hashToken(token)).not.toBe(token)
    expect(newWebhookToken()).not.toBe(token)
  })

  it('matches its own hash and nothing else', () => {
    const token = newWebhookToken()
    const hash = hashToken(token)
    expect(tokenMatchesHash(token, hash)).toBe(true)
    expect(tokenMatchesHash(newWebhookToken(), hash)).toBe(false)
    expect(tokenMatchesHash(hash, hash)).toBe(false) // the hash itself is not the token
  })

  it('refuses malformed or missing input without throwing', () => {
    const hash = hashToken(newWebhookToken())
    for (const bad of [null, undefined, '', 'abc', 'g'.repeat(64), 'A'.repeat(64), 'a'.repeat(63)]) {
      expect(tokenMatchesHash(bad as string, hash)).toBe(false)
    }
    expect(tokenMatchesHash(newWebhookToken(), null)).toBe(false)
    expect(tokenMatchesHash(newWebhookToken(), 'not-a-hash')).toBe(false)
  })
})

describe('validateDepositSettings', () => {
  const ok = { deposit_mode: 'none', deposit_fixed_cents: null, deposit_percent: null, hold_minutes: 30 }

  it('accepts the three modes and drops the field that does not apply', () => {
    expect(validateDepositSettings(ok)).toEqual({ ok: true, value: ok })
    expect(validateDepositSettings({ ...ok, deposit_mode: 'fixed', deposit_fixed_cents: 3000, deposit_percent: 50 })).toEqual({
      ok: true,
      value: { deposit_mode: 'fixed', deposit_fixed_cents: 3000, deposit_percent: null, hold_minutes: 30 },
    })
    expect(validateDepositSettings({ ...ok, deposit_mode: 'percent', deposit_fixed_cents: 3000, deposit_percent: 30, hold_minutes: 120 })).toEqual({
      ok: true,
      value: { deposit_mode: 'percent', deposit_fixed_cents: null, deposit_percent: 30, hold_minutes: 120 },
    })
  })

  it('refuses out-of-range values with a Portuguese message', () => {
    const bad = (over: Record<string, unknown>) => validateDepositSettings({ ...ok, ...over })
    expect(bad({ hold_minutes: 9 }).ok).toBe(false)
    expect(bad({ hold_minutes: 121 }).ok).toBe(false)
    expect(bad({ hold_minutes: 30.5 }).ok).toBe(false)
    expect(bad({ deposit_mode: 'fixed', deposit_fixed_cents: 99 }).ok).toBe(false)
    expect(bad({ deposit_mode: 'fixed', deposit_fixed_cents: null }).ok).toBe(false)
    expect(bad({ deposit_mode: 'fixed', deposit_fixed_cents: 10_000_001 }).ok).toBe(false)
    expect(bad({ deposit_mode: 'percent', deposit_percent: 0 }).ok).toBe(false)
    expect(bad({ deposit_mode: 'percent', deposit_percent: 101 }).ok).toBe(false)
    expect(bad({ deposit_mode: 'crypto' }).ok).toBe(false)
    const r = bad({ hold_minutes: 5 })
    expect(r.ok === false && r.message).toMatch(/minutos/)
  })
})

describe('brl', () => {
  it('formats cents as R$', () => {
    expect(brl(0)).toBe('R$ 0,00')
    expect(brl(5)).toBe('R$ 0,05')
    expect(brl(2400)).toBe('R$ 24,00')
    expect(brl(123456789)).toBe('R$ 1.234.567,89')
  })
})
