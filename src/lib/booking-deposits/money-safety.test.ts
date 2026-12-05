import { afterEach, describe, expect, it, vi } from 'vitest'

import { TenantAsaasError } from './asaas'
import { ACC, CONTACT, EVENT, makeWorld, NOW, PATH_ID, seedPending, TOKEN } from './fake-world.test-helper'
import {
  chargeDeposit,
  claimCheck,
  failRefund,
  getDeposit,
  handlePaymentWebhook,
  recheckRefund,
  refundDeposit,
  settleAfterStaffStatus,
  settleOnCancel,
  sweepDeposits,
  type DepositRow,
} from './service'

type World = ReturnType<typeof makeWorld>
const minutes = (w: World, n: number) => (w.clock.now = new Date(w.clock.now.getTime() + n * 60_000))
const dep = async (w: World) => (await getDeposit(w.db, ACC, EVENT)) as DepositRow
const paid = (w: World, over: Record<string, unknown> = {}) => {
  seedPending(w, { status: 'paid', paid_at: NOW.toISOString(), ...over })
  w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
}
const hook = (w: World) => handlePaymentWebhook(w.db, w.deps, { pathId: PATH_ID, headerToken: TOKEN, body: { payment: { id: 'pay_1' } } })
const refundCalls = (w: World) => w.asaas.calls.filter((c) => c.startsWith('refundPayment')).length

afterEach(() => vi.restoreAllMocks())

describe('1. a deposit decided as "keep" is never refunded', () => {
  it('refundDeposit skips it, whoever asks', async () => {
    const w = makeWorld()
    paid(w, { cancel_decision: 'keep' })
    w.event().status = 'cancelled'
    expect(await refundDeposit(w.db, w.deps, await dep(w))).toBe('skipped')
    expect(refundCalls(w)).toBe(0)
  })

  it('the sweep keeps it (crash between the decision and the final state) instead of refunding', async () => {
    const w = makeWorld()
    paid(w, { cancel_decision: 'keep' })
    w.event().status = 'cancelled'
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ kept: 1, refunded: 0 })
    expect((await dep(w)).status).toBe('kept')
    expect(refundCalls(w)).toBe(0)
  })

  it('a late payment of a hold the client cancelled outside the window is kept, not refunded', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'expired', cancel_decision: 'keep' })
    w.event().status = 'cancelled'
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    expect(await hook(w)).toEqual({ status: 200, body: { ok: true, action: 'paid' } })
    expect((await dep(w)).status).toBe('kept')
    expect(refundCalls(w)).toBe(0)
  })

  it('a late payment with no decision (company cancelled) still goes back', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'expired' })
    w.event().status = 'cancelled'
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    await hook(w)
    expect((await dep(w)).status).toBe('refunded')
  })
})

describe('2. the refund claim', () => {
  it('no claim is taken when the Asaas client cannot be built', async () => {
    const w = makeWorld()
    paid(w)
    w.event().status = 'cancelled'
    w.tables.booking_payment_settings[0].asaas_key_enc = null
    await expect(refundDeposit(w.db, w.deps, await dep(w))).rejects.toThrow()
    expect(w.deposit()).toMatchObject({ refund_requested_at: null, refund_first_requested_at: null })
  })

  it('when Asaas refuses, the claim is released but the first attempt stays on record', async () => {
    const w = makeWorld()
    paid(w)
    w.event().status = 'cancelled'
    w.asaas.state.failRefund = new TenantAsaasError('down', 503)
    await expect(refundDeposit(w.db, w.deps, await dep(w))).rejects.toBeInstanceOf(TenantAsaasError)
    expect(w.deposit()).toMatchObject({ status: 'paid', refund_requested_at: null, refund_first_requested_at: NOW.toISOString() })
  })

  it('a refund still "paid" at Asaas 10 minutes after the request is asked again; not before', async () => {
    const w = makeWorld()
    // The request got lost: Asaas still says RECEIVED.
    paid(w, { refund_requested_at: NOW.toISOString(), refund_first_requested_at: NOW.toISOString() })
    w.event().status = 'cancelled'
    minutes(w, 5)
    expect(await recheckRefund(w.db, w.deps, await dep(w))).toBe('none')
    expect(refundCalls(w)).toBe(0)
    minutes(w, 6)
    expect(await recheckRefund(w.db, w.deps, await dep(w))).toBe('refunded')
    expect(refundCalls(w)).toBe(1)
    expect((await dep(w)).status).toBe('refunded')
  })

  it('24 h after the first try it becomes refund_failed, audited, and is never retried again', async () => {
    const w = makeWorld()
    paid(w, { refund_requested_at: NOW.toISOString(), refund_first_requested_at: NOW.toISOString() })
    w.event().status = 'cancelled'
    w.asaas.state.failRefund = new TenantAsaasError('no', 400)
    minutes(w, 25 * 60)
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ refund_failed: 1 })
    expect((await dep(w)).status).toBe('refund_failed')
    expect(w.tables.audit_log.map((r) => r.action)).toEqual(['booking.deposit_refund_failed'])
    expect(await failRefund(w.db, w.deps, await dep(w))).toBe(false) // idempotent
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ refund_failed: 0, refunded: 0 })
  })
})

describe('4. a closed bill', () => {
  it('no refund moves while the closing is open: settle, refund and sweep all skip', async () => {
    const w = makeWorld()
    paid(w)
    w.event().status = 'cancelled'
    w.tables.booking_closings.push({ account_id: ACC, event_id: EVENT, reopened_at: null })
    expect(await settleOnCancel(w.db, w.deps, { accountId: ACC, eventId: EVENT, actor: 'company', withinWindow: false })).toBe('none')
    expect(await refundDeposit(w.db, w.deps, await dep(w))).toBe('skipped')
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ refunded: 0 })
    expect(refundCalls(w)).toBe(0)
    // Reopened: the normal rules apply again.
    w.tables.booking_closings[0].reopened_at = NOW.toISOString()
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ refunded: 1 })
  })
})

describe('5. two charges for the same appointment', () => {
  const input = (w: World) => ({
    accountId: ACC, eventId: EVENT, contactId: CONTACT, cents: 2400, settings: w.settings,
    serviceName: 'Corte', cpf: '52998224725', timezone: 'America/Sao_Paulo',
  })

  it('the loser deletes only its own charge, returns the winner\'s deposit and never cancels the appointment', async () => {
    const w = makeWorld()
    const [a, b] = await Promise.all([chargeDeposit(w.db, w.deps, input(w)), chargeDeposit(w.db, w.deps, input(w))])
    expect(a.ok && b.ok).toBe(true)
    expect(w.tables.booking_deposits).toHaveLength(1)
    const kept = w.deposit()!.asaas_payment_id as string
    const deleted = [...w.asaas.payments.values()].filter((p) => p.deleted).map((p) => p.id)
    expect(w.asaas.payments.size).toBe(2)
    expect(deleted).toHaveLength(1)
    expect(deleted).not.toContain(kept)
    expect(w.statusCalls).toEqual([])
    expect(w.event().status).toBe('scheduled')
  })

  it('both answers carry the same deposit', async () => {
    const w = makeWorld()
    const [a, b] = await Promise.all([chargeDeposit(w.db, w.deps, input(w)), chargeDeposit(w.db, w.deps, input(w))])
    expect(a.ok && b.ok && a.deposit.pix_payload).toBe(b.ok && b.deposit.pix_payload)
  })
})

describe('3. the connection changed while a charge was being made', () => {
  it('the charge is deleted and the appointment cancelled: no deposit on a connection that is gone', async () => {
    const w = makeWorld()
    const stale = { ...w.settings, version: 0 }
    w.tables.booking_payment_settings[0].version = 1 // swapped meanwhile
    const r = await chargeDeposit(w.db, w.deps, { accountId: ACC, eventId: EVENT, contactId: CONTACT, cents: 2400, settings: stale, serviceName: 'Corte', cpf: '52998224725', timezone: 'America/Sao_Paulo' })
    expect(r.ok).toBe(false)
    expect(w.asaas.payments.get('pay_1')!.deleted).toBe(true)
    expect(w.event().status).toBe('cancelled')
    expect(w.tables.booking_deposits).toHaveLength(0)
  })
})

describe('6. orphans', () => {
  it('a failed cancel after a failed charge is logged loudly, and the sweep cancels the appointment later', async () => {
    const w = makeWorld()
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    w.asaas.state.failPayment = new TenantAsaasError('x', 0)
    const original = w.deps.setStatus
    w.deps.setStatus = async () => {
      throw new Error('agenda down')
    }
    const r = await chargeDeposit(w.db, w.deps, { accountId: ACC, eventId: EVENT, contactId: CONTACT, cents: 2400, settings: w.settings, serviceName: 'Corte', cpf: '52998224725', timezone: 'America/Sao_Paulo' })
    expect(r.ok).toBe(false)
    expect(err.mock.calls.some((c) => String(c[0]).includes('CANCEL-AFTER-FAILED-CHARGE'))).toBe(true)
    expect(w.event().status).toBe('scheduled')
    w.deps.setStatus = original
    w.extraSettle.push({ id: EVENT, account_id: ACC, event_id: EVENT, reason: 'no_deposit' })
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ expired: 1 })
    expect(w.event().status).toBe('cancelled')
  })

  it('the sweep does not cancel an appointment that does have a deposit', async () => {
    const w = makeWorld()
    seedPending(w)
    w.extraSettle.push({ id: EVENT, account_id: ACC, event_id: EVENT, reason: 'no_deposit' })
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ expired: 0 })
    expect(w.event().status).toBe('scheduled')
  })
})

describe('7. the customer\'s poll is throttled', () => {
  it('one read of Asaas per 8 s per deposit, using a compare-and-swap claim', async () => {
    const w = makeWorld()
    seedPending(w)
    const t0 = new Date('2030-01-07T12:00:00Z')
    expect(await claimCheck(w.db, await dep(w), t0)).toBe(true)
    expect(await claimCheck(w.db, await dep(w), new Date(t0.getTime() + 3000))).toBe(false)
    // Two polls with the same stale row: only one wins the swap.
    const stale = await dep(w)
    const t1 = new Date(t0.getTime() + 9000)
    const [a, b] = await Promise.all([claimCheck(w.db, stale, t1), claimCheck(w.db, stale, t1)])
    expect([a, b].sort()).toEqual([false, true])
  })
})

describe('8. read-only accounts', () => {
  const readOnly = () => Object.assign(new Error('read_only_account: this account is read-only'), { code: 'read_only' })

  it('a payment on a read-only account is recorded (200) and the confirmation waits for the account', async () => {
    const w = makeWorld()
    seedPending(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const original = w.deps.setStatus
    w.deps.setStatus = async () => {
      throw readOnly()
    }
    expect(await hook(w)).toEqual({ status: 200, body: { ok: true, action: 'paid' } })
    expect((await dep(w)).status).toBe('paid')
    expect(w.event().status).toBe('scheduled')
    // Retried notices do not loop on it either.
    expect((await hook(w)).status).toBe(200)
    w.deps.setStatus = original
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ deposits_paid: 1, deposit_errors: 0 })
    expect(w.event().status).toBe('confirmed')
  })

  it('the sweep does not count a read-only account as an error', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    w.deps.setStatus = async () => {
      throw readOnly()
    }
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ deposits_paid: 0, deposit_errors: 0 })
  })
})

describe('9. the due date when the hold crosses midnight', () => {
  const run = async (iso: string) => {
    const w = makeWorld()
    w.clock.now = new Date(iso)
    await chargeDeposit(w.db, w.deps, { accountId: ACC, eventId: EVENT, contactId: CONTACT, cents: 2400, settings: w.settings, serviceName: 'Corte', cpf: '52998224725', timezone: 'America/Sao_Paulo' })
    return w.asaas.state.dueDates[0]
  }

  it('23:45 in São Paulo with a 30 min hold is due the next day', async () => {
    expect(await run('2030-01-08T02:45:00Z')).toBe('2030-01-08')
  })

  it('at noon it is due today', async () => {
    expect(await run('2030-01-07T15:00:00Z')).toBe('2030-01-07')
  })

  it('just before the hold would cross, still today', async () => {
    expect(await run('2030-01-08T02:29:00Z')).toBe('2030-01-07')
  })
})

describe('10. staff cancel / no-show audit', () => {
  it('a cancel that refunds writes booking.deposit_refunded with the actor', async () => {
    const w = makeWorld()
    paid(w)
    w.event().status = 'cancelled'
    expect(await settleAfterStaffStatus(w.db, w.deps, { accountId: ACC, eventId: EVENT, status: 'cancelled', actorUserId: 'user-1' })).toBe('refund')
    expect(w.tables.audit_log).toHaveLength(1)
    expect(w.tables.audit_log[0]).toMatchObject({ account_id: ACC, actor_user_id: 'user-1', action: 'booking.deposit_refunded', entity_id: EVENT })
  })

  it('a no-show that keeps writes booking.deposit_kept', async () => {
    const w = makeWorld()
    paid(w)
    w.event().status = 'no_show'
    expect(await settleAfterStaffStatus(w.db, w.deps, { accountId: ACC, eventId: EVENT, status: 'no_show', actorUserId: 'user-1' })).toBe('keep')
    expect(w.tables.audit_log[0]).toMatchObject({ action: 'booking.deposit_kept', actor_user_id: 'user-1' })
  })

  it('nothing is audited when no money moved (no deposit, other statuses, a closed bill)', async () => {
    const w = makeWorld()
    expect(await settleAfterStaffStatus(w.db, w.deps, { accountId: ACC, eventId: EVENT, status: 'cancelled', actorUserId: 'u' })).toBe('none')
    expect(await settleAfterStaffStatus(w.db, w.deps, { accountId: ACC, eventId: EVENT, status: 'confirmed', actorUserId: 'u' })).toBe('none')
    paid(w)
    w.tables.booking_closings.push({ account_id: ACC, event_id: EVENT, reopened_at: null })
    expect(await settleAfterStaffStatus(w.db, w.deps, { accountId: ACC, eventId: EVENT, status: 'no_show', actorUserId: 'u' })).toBe('none')
    expect(w.tables.audit_log).toHaveLength(0)
  })

  it('a failure is swallowed (the status is saved) and left to the sweep', async () => {
    const w = makeWorld()
    paid(w)
    w.event().status = 'cancelled'
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    w.asaas.state.failRefund = new TenantAsaasError('down', 503)
    expect(await settleAfterStaffStatus(w.db, w.deps, { accountId: ACC, eventId: EVENT, status: 'cancelled', actorUserId: 'u' })).toBe('none')
    expect(w.tables.audit_log).toHaveLength(0)
    w.asaas.state.failRefund = null
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ refunded: 1 })
  })
})
