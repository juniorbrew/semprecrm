import { describe, expect, it } from 'vitest'

import { PIX_KEY_MESSAGE, TenantAsaasError } from './asaas'
import { hashToken } from './core'
import { ACC, CONTACT, EVENT, makeWorld, NOW, OTHER_PATH_ID, OTHER_TOKEN, PATH_ID, seedPending, TOKEN } from './fake-world.test-helper'
import {
  chargeDeposit,
  getDeposit,
  handlePaymentWebhook,
  keepDeposit,
  quoteDeposit,
  refundDeposit,
  settleOnCancel,
  sweepDeposits,
  type DepositRow,
} from './service'

const hook = (w: ReturnType<typeof makeWorld>, over: { pathId?: string | null; headerToken?: string | null; body?: unknown } = {}) =>
  handlePaymentWebhook(w.db, w.deps, {
    pathId: over.pathId === undefined ? PATH_ID : over.pathId,
    headerToken: over.headerToken === undefined ? TOKEN : over.headerToken,
    body: over.body === undefined ? { event: 'PAYMENT_RECEIVED', payment: { id: 'pay_1' } } : over.body,
  })
const dep = async (w: ReturnType<typeof makeWorld>) => (await getDeposit(w.db, ACC, EVENT)) as DepositRow
const minutes = (w: ReturnType<typeof makeWorld>, n: number) => (w.clock.now = new Date(w.clock.now.getTime() + n * 60_000))

describe('quoteDeposit', () => {
  it('prices the deposit from the service price and the company settings', async () => {
    const w = makeWorld()
    const q = await quoteDeposit(w.db, ACC, 'svc1')
    expect(q?.cents).toBe(2400) // 30% of R$ 80,00
    expect(q?.serviceName).toBe('Corte')
  })

  it('is null without a key, without a mode, or for another account\'s service', async () => {
    expect(await quoteDeposit(makeWorld({ settings: { deposit_mode: 'none' } }).db, ACC, 'svc1')).toBeNull()
    const noKey = makeWorld()
    noKey.tables.booking_payment_settings[0].asaas_key_enc = null
    expect(await quoteDeposit(noKey.db, ACC, 'svc1')).toBeNull()
    expect(await quoteDeposit(makeWorld().db, ACC, 'svc-of-another-account')).toBeNull()
    expect(await quoteDeposit(makeWorld().db, '00000000-0000-4000-8000-0000000000ff', 'svc1')).toBeNull()
  })
})

describe('chargeDeposit', () => {
  const input = (w: ReturnType<typeof makeWorld>, over: Record<string, unknown> = {}) => ({
    accountId: ACC,
    eventId: EVENT,
    contactId: CONTACT,
    cents: 2400,
    settings: w.settings,
    serviceName: 'Corte',
    cpf: '52998224725',
    timezone: 'America/Sao_Paulo',
    ...over,
  })

  it('creates the customer and the Pix charge in the company Asaas and stores the QR', async () => {
    const w = makeWorld()
    const r = await chargeDeposit(w.db, w.deps, input(w))
    expect(r).toMatchObject({ ok: true, deposit: { status: 'pending', cents: 2400, pix_payload: '000201pixpay_1', pix_qr: 'QUJD' } })
    expect(w.asaas.calls).toEqual(['createCustomer', 'createPixPayment', 'getPixQrCode:pay_1'])
    expect(w.asaas.payments.get('pay_1')).toMatchObject({ value: 24, customer: 'cus_1' })
    const row = w.deposit()!
    expect(row).toMatchObject({ account_id: ACC, event_id: EVENT, contact_id: CONTACT, asaas_payment_id: 'pay_1', status: 'pending' })
    expect(new Date(row.expires_at as string).getTime()).toBe(NOW.getTime() + 30 * 60_000)
    expect(w.statusCalls).toEqual([]) // the appointment stays reserved
  })

  it('sends the CPF to Asaas and never stores it', async () => {
    const w = makeWorld()
    await chargeDeposit(w.db, w.deps, input(w))
    expect(JSON.stringify(w.asaas.state.customerArgs)).toContain('52998224725')
    expect(JSON.stringify(w.tables)).not.toContain('52998224725')
    expect(w.tables.booking_asaas_customers).toEqual([{ account_id: ACC, contact_id: CONTACT, asaas_customer_id: 'cus_1' }])
    expect(w.asaas.state.customerArgs[0]).toMatchObject({ name: 'Ana Souza', mobilePhone: '11987654321' })
  })

  it('reuses the Asaas customer of the same contact on the next booking', async () => {
    const w = makeWorld()
    await chargeDeposit(w.db, w.deps, input(w))
    // a second appointment of the same contact
    w.tables.calendar_events.push({ id: 'ev2', account_id: ACC, status: 'scheduled' })
    await chargeDeposit(w.db, w.deps, input(w, { eventId: 'ev2' }))
    expect(w.asaas.calls.filter((c) => c === 'createCustomer')).toHaveLength(1)
    expect(w.tables.booking_deposits).toHaveLength(2)
  })

  it('is idempotent: the same appointment returns its deposit and charges once', async () => {
    const w = makeWorld()
    await chargeDeposit(w.db, w.deps, input(w))
    const again = await chargeDeposit(w.db, w.deps, input(w))
    expect(again).toMatchObject({ ok: true, deposit: { cents: 2400 } })
    expect(w.asaas.calls.filter((c) => c === 'createPixPayment')).toHaveLength(1)
  })

  it('a company without a Pix key: clear message, charge deleted, appointment cancelled at once', async () => {
    const w = makeWorld()
    w.asaas.state.failQr = new TenantAsaasError('x', 400, ['Não foi possível gerar o QR Code'])
    const r = await chargeDeposit(w.db, w.deps, input(w))
    expect(r).toEqual({ ok: false, message: PIX_KEY_MESSAGE })
    expect(w.asaas.calls).toContain('deletePayment:pay_1')
    expect(w.asaas.payments.get('pay_1')?.deleted).toBe(true)
    expect(w.statusCalls).toEqual([`${EVENT}:cancelled`])
    expect(w.tables.booking_deposits).toHaveLength(0)
  })

  it('the charge itself refused for the same reason is reported the same way', async () => {
    const w = makeWorld()
    w.asaas.state.failPayment = new TenantAsaasError('x', 400, ['É necessário cadastrar uma chave Pix para criar cobranças Pix'])
    expect(await chargeDeposit(w.db, w.deps, input(w))).toEqual({ ok: false, message: PIX_KEY_MESSAGE })
    expect(w.statusCalls).toEqual([`${EVENT}:cancelled`])
  })

  it('a refused CPF cancels the appointment and asks the customer to check it', async () => {
    const w = makeWorld()
    w.asaas.state.failCustomer = new TenantAsaasError('x', 400, ['O CPF informado é inválido'])
    const r = await chargeDeposit(w.db, w.deps, input(w))
    expect(r.ok).toBe(false)
    expect(!r.ok && r.message).toMatch(/CPF/)
    expect(w.statusCalls).toEqual([`${EVENT}:cancelled`])
    expect(w.asaas.calls).not.toContain('createPixPayment')
  })

  it('an Asaas outage does not leave the slot held', async () => {
    const w = makeWorld()
    w.asaas.state.failPayment = new TenantAsaasError('x', 0)
    const r = await chargeDeposit(w.db, w.deps, input(w))
    expect(!r.ok && r.message).toMatch(/Tente novamente/)
    expect(w.event().status).toBe('cancelled')
  })
})

describe('timeline: paid in time', () => {
  it('the webhook reads the charge again, marks it paid and confirms the appointment', async () => {
    const w = makeWorld()
    seedPending(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    const r = await hook(w)
    expect(r).toEqual({ status: 200, body: { ok: true, action: 'paid' } })
    expect(w.deposit()).toMatchObject({ status: 'paid', paid_at: NOW.toISOString() })
    expect(w.event().status).toBe('confirmed')
    expect(w.asaas.calls).toContain('getPayment:pay_1')
  })

  it('a webhook that says RECEIVED while Asaas says PENDING changes nothing (the body is never believed)', async () => {
    const w = makeWorld()
    seedPending(w)
    const r = await hook(w, { body: { event: 'PAYMENT_RECEIVED', payment: { id: 'pay_1', status: 'RECEIVED', value: 24 } } })
    expect(r).toEqual({ status: 200, body: { ok: true, action: 'unpaid' } })
    expect(w.deposit()!.status).toBe('pending')
    expect(w.event().status).toBe('scheduled')
  })

  it('paid in the last minute of the hold: the sweep confirms it instead of cancelling', async () => {
    const w = makeWorld()
    seedPending(w)
    minutes(w, 30) // the hold ends exactly now
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    const r = await sweepDeposits(w.db, w.deps)
    expect(r).toMatchObject({ expired: 0, deposits_paid: 1, deposit_errors: 0 })
    expect(w.deposit()!.status).toBe('paid')
    expect(w.event().status).toBe('confirmed')
    expect(w.asaas.calls.some((c) => c.startsWith('deletePayment'))).toBe(false)
  })
})

describe('timeline: a webhook replay', () => {
  it('the second delivery of the same event moves nothing and calls the agenda once', async () => {
    const w = makeWorld()
    seedPending(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    await hook(w)
    const second = await hook(w)
    expect(second).toEqual({ status: 200, body: { ok: true, action: 'none' } })
    expect(w.statusCalls).toEqual([`${EVENT}:confirmed`])
    expect(w.deposit()!.paid_at).toBe(NOW.toISOString())
  })

  it('two deliveries racing: only one wins the pending -> paid update', async () => {
    const w = makeWorld()
    seedPending(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    const [a, b] = await Promise.all([hook(w), hook(w)])
    const actions = [a, b].map((r) => (r.status === 200 ? (r.body as { action?: string }).action : null)).sort()
    expect(actions).toEqual(['none', 'paid'])
    expect(w.statusCalls).toEqual([`${EVENT}:confirmed`])
  })

  it('a replayed event for an already refunded deposit does not flip it back', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'refunded', paid_at: NOW.toISOString(), refunded_at: NOW.toISOString() })
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    expect(await hook(w)).toEqual({ status: 200, body: { ok: true, action: 'none' } })
    expect(w.deposit()!.status).toBe('refunded')
  })

  it('a refund the company authorized in Asaas after the 24 h alert still ends as refunded', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'refund_failed', paid_at: NOW.toISOString() })
    w.asaas.payments.get('pay_1')!.status = 'REFUNDED'
    expect(await hook(w)).toEqual({ status: 200, body: { ok: true, action: 'refunded' } })
    expect(w.deposit()).toMatchObject({ status: 'refunded', refunded_at: NOW.toISOString() })
  })
})

describe('webhook authentication and matching', () => {
  it('refuses a wrong, malformed, missing or foreign address or secret', async () => {
    const w = makeWorld()
    seedPending(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    for (const bad of [{ pathId: 'f'.repeat(32) }, { pathId: 'nope' }, { pathId: null }, { pathId: 'g'.repeat(32) }, { pathId: TOKEN }]) {
      expect((await hook(w, bad)).status).toBe(401)
    }
    expect((await hook(w, { headerToken: null })).status).toBe(401)
    expect((await hook(w, { headerToken: 'c'.repeat(64) })).status).toBe(401)
    expect((await hook(w, { headerToken: hashToken(TOKEN) })).status).toBe(401) // the stored hash is not the secret
    expect((await hook(w, { headerToken: PATH_ID })).status).toBe(401) // the address is not the secret
    expect(w.deposit()!.status).toBe('pending')
    expect(w.asaas.calls).toEqual([]) // nothing was even read from Asaas
  })

  it("another company's address and secret cannot touch this company's deposit", async () => {
    const w = makeWorld()
    seedPending(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    const r = await hook(w, { pathId: OTHER_PATH_ID, headerToken: OTHER_TOKEN })
    // Valid for the other account, whose deposits do not include pay_1.
    expect(r).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(w.deposit()!.status).toBe('pending')
    expect(w.event().status).toBe('scheduled')
  })

  it('a charge we do not know is ignored with 200 (Asaas would pause its queue on errors)', async () => {
    const w = makeWorld()
    expect(await hook(w, { body: { payment: { id: 'pay_unknown' } } })).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(await hook(w, { body: {} })).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(await hook(w, { body: null })).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(await hook(w, { body: { payment: { id: '../x' } } })).toEqual({ status: 200, body: { ok: true, ignored: true } })
  })

  it('a different value is refused even when Asaas says RECEIVED', async () => {
    const w = makeWorld()
    seedPending(w)
    Object.assign(w.asaas.payments.get('pay_1')!, { status: 'RECEIVED', value: 1 })
    expect(await hook(w)).toEqual({ status: 200, body: { ok: true, action: 'mismatch' } })
    expect(w.deposit()!.status).toBe('pending')
    expect(w.event().status).toBe('scheduled')
  })

  it('a different customer is refused', async () => {
    const w = makeWorld()
    seedPending(w)
    Object.assign(w.asaas.payments.get('pay_1')!, { status: 'RECEIVED', customer: 'cus_other' })
    expect(await hook(w)).toEqual({ status: 200, body: { ok: true, action: 'mismatch' } })
    expect(w.deposit()!.status).toBe('pending')
  })

  it('an Asaas outage answers 500 so Asaas delivers again', async () => {
    const w = makeWorld()
    seedPending(w)
    w.deps.client = () => ({ ...w.asaas.api, getPayment: async () => { throw new TenantAsaasError('down', 503) } })
    expect((await hook(w)).status).toBe(500)
    expect(w.deposit()!.status).toBe('pending')
  })
})

describe('timeline: expired', () => {
  it('nobody paid: the charge is deleted, the deposit expires and the appointment is cancelled (slot free)', async () => {
    const w = makeWorld()
    seedPending(w)
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ expired: 0 }) // still inside the hold
    minutes(w, 31)
    const r = await sweepDeposits(w.db, w.deps)
    expect(r).toMatchObject({ expired: 1, deposit_errors: 0 })
    expect(w.asaas.calls).toContain('deletePayment:pay_1')
    expect(w.deposit()!.status).toBe('expired')
    expect(w.event().status).toBe('cancelled')
    expect(w.statusCalls).toEqual([`${EVENT}:cancelled`])
    // The next tick finds nothing more to do.
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ expired: 0, deposit_errors: 0 })
  })

  it('the charge was already deleted (Asaas answers 200 deleted: true, status still PENDING): it expires cleanly', async () => {
    const w = makeWorld()
    seedPending(w)
    w.asaas.payments.get('pay_1')!.deleted = true
    minutes(w, 31)
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ expired: 1, deposit_errors: 0 })
    expect(w.deposit()!.status).toBe('expired')
    expect(w.event().status).toBe('cancelled')
  })

  it('the charge vanished (404): it expires cleanly', async () => {
    const w = makeWorld()
    seedPending(w)
    w.asaas.payments.delete('pay_1')
    minutes(w, 31)
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ expired: 1, deposit_errors: 0 })
    expect(w.event().status).toBe('cancelled')
  })

  it('the customer pays while the sweep deletes: the payment wins and nothing is cancelled', async () => {
    const w = makeWorld()
    seedPending(w)
    w.asaas.state.deleteFailsAndPays = true
    minutes(w, 31)
    const r = await sweepDeposits(w.db, w.deps)
    expect(r).toMatchObject({ expired: 0, deposits_paid: 1 })
    expect(w.deposit()!.status).toBe('paid')
    expect(w.event().status).toBe('confirmed')
  })

  it('a late payment of an expired hold is refunded, not kept for a cancelled appointment', async () => {
    const w = makeWorld()
    seedPending(w)
    minutes(w, 31)
    await sweepDeposits(w.db, w.deps)
    expect(w.deposit()!.status).toBe('expired')
    // The customer somehow paid the (already deleted) charge's QR: Asaas now says RECEIVED.
    const p = w.asaas.payments.get('pay_1')!
    p.deleted = false
    p.status = 'RECEIVED'
    const r = await hook(w)
    expect(r).toEqual({ status: 200, body: { ok: true, action: 'paid' } })
    expect(w.asaas.calls).toContain('refundPayment:pay_1')
    expect(w.deposit()!.status).toBe('refunded')
    expect(w.event().status).toBe('cancelled')
  })

  it('an Asaas failure for one deposit is counted, does not stop the others, and the failed one goes to the back', async () => {
    const w = makeWorld()
    seedPending(w)
    minutes(w, 31)
    w.deps.client = () => ({ ...w.asaas.api, getPayment: async () => { throw new TenantAsaasError('down', 503) } })
    const r = await sweepDeposits(w.db, w.deps)
    expect(r).toMatchObject({ expired: 0, deposit_errors: 1 })
    expect(w.deposit()!.status).toBe('pending')
    expect(w.event().status).toBe('scheduled')
  })
})

describe('timeline: the customer cancels INSIDE the window', () => {
  it('the paid deposit is refunded through Asaas and recorded as refunded', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    w.event().status = 'cancelled'
    const outcome = await settleOnCancel(w.db, w.deps, { accountId: ACC, eventId: EVENT, actor: 'client', withinWindow: true })
    expect(outcome).toBe('refund')
    expect(w.asaas.calls.filter((c) => c.startsWith('refundPayment'))).toEqual(['refundPayment:pay_1'])
    expect(w.deposit()).toMatchObject({ status: 'refunded', refunded_at: NOW.toISOString() })
  })

  it('a Pix refund that Asaas has not finished stays "paid" with the request recorded, and the sweep closes it', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    w.asaas.state.refundStaysPending = true
    w.event().status = 'cancelled'
    await settleOnCancel(w.db, w.deps, { accountId: ACC, eventId: EVENT, actor: 'client', withinWindow: true })
    expect(w.deposit()).toMatchObject({ status: 'paid', refund_requested_at: NOW.toISOString(), refunded_at: null })
    // Asaas finishes; a minute later the sweep reads it again.
    w.asaas.payments.get('pay_1')!.status = 'REFUNDED'
    minutes(w, 2)
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ refunded: 1 })
    expect(w.deposit()!.status).toBe('refunded')
    expect(w.asaas.calls.filter((c) => c.startsWith('refundPayment'))).toHaveLength(1)
  })

  it('cancelling twice asks Asaas for ONE refund', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    const d = await dep(w)
    const [a, b] = await Promise.all([refundDeposit(w.db, w.deps, d), refundDeposit(w.db, w.deps, d)])
    expect([a, b].sort()).toEqual(['refunded', 'skipped'])
    expect(w.asaas.calls.filter((c) => c.startsWith('refundPayment'))).toHaveLength(1)
  })

  it('when Asaas refuses the refund the claim is dropped, the error surfaces and the sweep retries it', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    w.asaas.state.failRefund = new TenantAsaasError('down', 503)
    w.event().status = 'cancelled'
    await expect(settleOnCancel(w.db, w.deps, { accountId: ACC, eventId: EVENT, actor: 'client', withinWindow: true })).rejects.toBeInstanceOf(TenantAsaasError)
    expect(w.deposit()).toMatchObject({ status: 'paid', refund_requested_at: null })
    w.asaas.state.failRefund = null
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ refunded: 1 })
    expect(w.deposit()!.status).toBe('refunded')
  })
})

describe('timeline: the customer cancels OUTSIDE the window', () => {
  it('the company keeps the deposit: no refund is ever asked of Asaas', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    const outcome = await settleOnCancel(w.db, w.deps, { accountId: ACC, eventId: EVENT, actor: 'client', withinWindow: false })
    expect(outcome).toBe('keep')
    expect(w.deposit()!.status).toBe('kept')
    w.event().status = 'cancelled'
    // Even though the appointment is now cancelled, the sweep leaves a kept deposit alone.
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ refunded: 0, kept: 0, deposit_errors: 0 })
    expect(w.asaas.calls.some((c) => c.startsWith('refundPayment'))).toBe(false)
  })

  it('a kept deposit cannot be refunded afterwards by the cancel path', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'kept', paid_at: NOW.toISOString() })
    expect(await settleOnCancel(w.db, w.deps, { accountId: ACC, eventId: EVENT, actor: 'company', withinWindow: true })).toBe('none')
    expect(w.asaas.calls).toEqual([])
  })

  it('keepDeposit loses to a refund that was already requested', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString(), refund_requested_at: NOW.toISOString() })
    expect(await keepDeposit(w.db, await dep(w))).toBe(false)
    expect(w.deposit()!.status).toBe('paid')
  })
})

describe('timeline: the company cancels', () => {
  it('always refunds, even when the start is minutes away', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    w.event().status = 'cancelled'
    expect(await settleOnCancel(w.db, w.deps, { accountId: ACC, eventId: EVENT, actor: 'company', withinWindow: false })).toBe('refund')
    expect(w.deposit()!.status).toBe('refunded')
  })

  it('cancelling while the deposit is still pending deletes the charge and frees it', async () => {
    const w = makeWorld()
    seedPending(w)
    w.event().status = 'cancelled'
    expect(await settleOnCancel(w.db, w.deps, { accountId: ACC, eventId: EVENT, actor: 'company', withinWindow: false })).toBe('void')
    expect(w.deposit()!.status).toBe('expired')
    expect(w.asaas.payments.get('pay_1')?.deleted).toBe(true)
  })

  it('if the eager refund never happened (crash), the sweep refunds a paid deposit of a cancelled appointment', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    w.event().status = 'cancelled'
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ refunded: 1 })
    expect(w.deposit()!.status).toBe('refunded')
  })

  it('a no-show: the company keeps the deposit', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    w.event().status = 'no_show'
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ kept: 1, refunded: 0 })
    expect(w.deposit()!.status).toBe('kept')
  })

  it('a deposit of a COMPLETED appointment is never touched', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    w.event().status = 'completed'
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ refunded: 0, kept: 0, expired: 0 })
    expect(w.deposit()!.status).toBe('paid')
  })
})

describe('failures between the money and the agenda', () => {
  it('paid, but confirming the appointment failed: the retry of the same notice confirms it', async () => {
    const w = makeWorld()
    seedPending(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    const original = w.deps.setStatus
    w.deps.setStatus = async () => {
      throw new Error('agenda down')
    }
    expect((await hook(w)).status).toBe(500) // Asaas will deliver it again
    expect(w.deposit()!.status).toBe('paid')
    expect(w.event().status).toBe('scheduled')
    w.deps.setStatus = original
    expect(await hook(w)).toEqual({ status: 200, body: { ok: true, action: 'none' } })
    expect(w.event().status).toBe('confirmed')
    expect(w.statusCalls).toEqual([`${EVENT}:confirmed`])
  })

  it('paid and never confirmed (nobody retried): the sweep confirms it', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ deposits_paid: 1, deposit_errors: 0 })
    expect(w.event().status).toBe('confirmed')
  })

  it('expired, but freeing the slot failed: the deposit stays pending so the next sweep frees it', async () => {
    const w = makeWorld()
    seedPending(w)
    minutes(w, 31)
    const original = w.deps.setStatus
    w.deps.setStatus = async () => {
      throw new Error('agenda down')
    }
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ expired: 0, deposit_errors: 1 })
    expect(w.deposit()!.status).toBe('pending')
    expect(w.event().status).toBe('scheduled')
    w.deps.setStatus = original
    expect(await sweepDeposits(w.db, w.deps)).toMatchObject({ expired: 1, deposit_errors: 0 })
    expect(w.deposit()!.status).toBe('expired')
    expect(w.event().status).toBe('cancelled')
  })
})

describe('tenant isolation', () => {
  it('settleOnCancel only sees the account it is given', async () => {
    const w = makeWorld()
    seedPending(w, { status: 'paid', paid_at: NOW.toISOString() })
    expect(await settleOnCancel(w.db, w.deps, { accountId: '00000000-0000-4000-8000-0000000000ff', eventId: EVENT, actor: 'company', withinWindow: true })).toBe('none')
    expect(w.deposit()!.status).toBe('paid')
  })

  it('getDeposit does not cross accounts', async () => {
    const w = makeWorld()
    seedPending(w)
    expect(await getDeposit(w.db, '00000000-0000-4000-8000-0000000000ff', EVENT)).toBeNull()
  })
})
