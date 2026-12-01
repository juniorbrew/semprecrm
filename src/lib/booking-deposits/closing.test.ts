import { describe, expect, it } from 'vitest'

import { checkClosing, closeAppointment, closingSchema, closingTotals, ClosingError, reopenClosing, type ClosingInput } from './closing'
import { discountLimitFor, parseMoneyStrict } from './closing-math'
import { makeFakeDb } from '@/lib/lgpd/fake-db.test-helper'

const ACC = '00000000-0000-4000-8000-00000000000a'
const EV = '00000000-0000-4000-8000-0000000000e1'
const USER = '00000000-0000-4000-8000-0000000000u1'

const bill = (over: Partial<ClosingInput> = {}): ClosingInput => ({
  items: [{ label: 'Corte', cents: 8000 }],
  discount_cents: 0,
  payments: [{ method: 'pix', cents: 8000 }],
  ...over,
})

describe('closingTotals', () => {
  it('total = items - discount - deposit', () => {
    const t = closingTotals(bill({ items: [{ label: 'Corte', cents: 8000 }, { label: 'Gel', cents: 1500 }], discount_cents: 500, payments: [] }), 2400)
    expect(t).toMatchObject({ subtotal_cents: 9500, discount_cents: 500, deposit_cents: 2400, total_cents: 6600, paid_cents: 0, missing_cents: 6600 })
  })

  it('several payment methods add up', () => {
    const t = closingTotals(bill({ payments: [{ method: 'cash', cents: 3000 }, { method: 'card', cents: 5000 }] }), 0)
    expect(t.paid_cents).toBe(8000)
    expect(t.missing_cents).toBe(0)
  })
})

describe('checkClosing', () => {
  it('accepts a bill that adds up, with or without a deposit', () => {
    expect(checkClosing(bill(), 0)).toBeNull()
    expect(checkClosing(bill({ payments: [{ method: 'cash', cents: 5600 }] }), 2400)).toBeNull()
  })

  it('a deposit that covers everything leaves no payment lines', () => {
    expect(checkClosing(bill({ payments: [] }), 8000)).toBeNull()
  })

  it('says how much is missing or in excess across the methods', () => {
    expect(checkClosing(bill({ payments: [{ method: 'cash', cents: 7000 }] }), 0)).toBe('Faltam R$ 10,00 nas formas de pagamento.')
    expect(checkClosing(bill({ payments: [{ method: 'cash', cents: 9000 }] }), 0)).toBe('As formas de pagamento passam do total em R$ 10,00.')
    expect(checkClosing(bill({ payments: [] }), 0)).toMatch(/Faltam R\$ 80,00/)
  })

  it('refuses a discount bigger than the items and a deposit bigger than the bill', () => {
    expect(checkClosing(bill({ discount_cents: 9000, payments: [] }), 0)).toMatch(/desconto/)
    expect(checkClosing(bill({ payments: [] }), 9000)).toMatch(/sinal pago/)
  })
})

describe('closingSchema', () => {
  it('takes a normal bill and trims labels', () => {
    const r = closingSchema.parse({ items: [{ label: '  Corte  ', cents: 8000 }], discount_cents: 0, payments: [{ method: 'cash', cents: 8000 }] })
    expect(r.items[0].label).toBe('Corte')
  })

  it('refuses nonsense: no items, negative or fractional cents, unknown method, zero payment, too many lines', () => {
    const base = bill()
    const bad = (over: Record<string, unknown>) => closingSchema.safeParse({ ...base, ...over }).success
    expect(bad({ items: [] })).toBe(false)
    expect(bad({ items: [{ label: '', cents: 100 }] })).toBe(false)
    expect(bad({ items: [{ label: 'x', cents: -1 }] })).toBe(false)
    expect(bad({ items: [{ label: 'x', cents: 1.5 }] })).toBe(false)
    expect(bad({ items: [{ label: 'x', cents: 10_000_000 }] })).toBe(false)
    expect(bad({ discount_cents: -1 })).toBe(false)
    expect(bad({ payments: [{ method: 'cheque', cents: 100 }] })).toBe(false)
    expect(bad({ payments: [{ method: 'cash', cents: 0 }] })).toBe(false)
    expect(bad({ items: Array.from({ length: 31 }, () => ({ label: 'x', cents: 1 })) })).toBe(false)
    expect(bad({ payments: Array.from({ length: 9 }, () => ({ method: 'cash', cents: 1 })) })).toBe(false)
  })
})

describe('closeAppointment / reopenClosing', () => {
  const world = (deposit?: Record<string, unknown>, rpc?: (fn: string, args: Record<string, unknown>) => { data: unknown; error: { code?: string; message: string } | null }) => {
    const tables = { booking_deposits: deposit ? [{ account_id: ACC, event_id: EV, ...deposit }] : [] }
    return makeFakeDb(tables as never, { rpc: (fn, args) => (rpc ? rpc(fn, args) : { data: { id: 'c1', total_cents: 0 }, error: null }) })
  }

  it('takes the paid deposit off the bill itself (never from the request) and calls the database function', async () => {
    const w = world({ cents: 2400, status: 'paid', refund_requested_at: null })
    await closeAppointment(w.db, { accountId: ACC, eventId: EV, actorId: USER, body: bill({ payments: [{ method: 'cash', cents: 5600 }] }) })
    expect(w.rpcCalls).toHaveLength(1)
    expect(w.rpcCalls[0]).toMatchObject({
      fn: 'booking_close_appointment',
      args: { p_account_id: ACC, p_event_id: EV, p_actor_id: USER, p_discount_cents: 0 },
    })
  })

  it('refuses before the database when the sums do not match (a pending or refunded deposit counts as none)', async () => {
    for (const dep of [undefined, { cents: 2400, status: 'pending', refund_requested_at: null }, { cents: 2400, status: 'refunded', refund_requested_at: null }, { cents: 2400, status: 'paid', refund_requested_at: '2030-01-01' }]) {
      const w = world(dep)
      await expect(closeAppointment(w.db, { accountId: ACC, eventId: EV, actorId: USER, body: bill({ payments: [{ method: 'cash', cents: 5600 }] }) })).rejects.toMatchObject({ status: 400 })
      expect(w.rpcCalls).toHaveLength(0)
    }
  })

  it('turns the database errors into messages for the person, with the right status', async () => {
    const cases: [string, number][] = [['42501', 403], ['AG009', 404], ['AG013', 409], ['AG014', 409], ['AG015', 400], ['AG016', 409]]
    for (const [code, status] of cases) {
      const w = world(undefined, () => ({ data: null, error: { code, message: 'x' } }))
      const err = await closeAppointment(w.db, { accountId: ACC, eventId: EV, actorId: USER, body: bill() }).catch((e) => e)
      expect(err).toBeInstanceOf(ClosingError)
      expect(err.status).toBe(status)
    }
  })

  it('a read-only account is a 402, not a permission error', async () => {
    const w = world(undefined, () => ({ data: null, error: { code: '42501', message: 'read_only_account: this account is read-only' } }))
    const err = await closeAppointment(w.db, { accountId: ACC, eventId: EV, actorId: USER, body: bill() }).catch((e) => e)
    expect(err.status).toBe(402)
  })

  it('an unknown database error does not leak its text', async () => {
    const w = world(undefined, () => ({ data: null, error: { code: 'XX000', message: 'relation "secret" does not exist' } }))
    const err = await closeAppointment(w.db, { accountId: ACC, eventId: EV, actorId: USER, body: bill() }).catch((e) => e)
    expect(err.status).toBe(500)
    expect(err.message).not.toContain('secret')
  })

  it('reopening passes the actor so the database can require admin+', async () => {
    const w = world()
    await reopenClosing(w.db, { accountId: ACC, eventId: EV, actorId: USER })
    expect(w.rpcCalls[0]).toEqual({ fn: 'booking_reopen_closing', args: { p_account_id: ACC, p_event_id: EV, p_actor_id: USER } })
    const denied = world(undefined, () => ({ data: null, error: { code: '42501', message: 'forbidden' } }))
    await expect(reopenClosing(denied.db, { accountId: ACC, eventId: EV, actorId: USER })).rejects.toMatchObject({ status: 403 })
  })
})

describe('parseMoneyStrict', () => {
  it('reads money the way people type it', () => {
    expect(parseMoneyStrict('80')).toBe(8000)
    expect(parseMoneyStrict('80,5')).toBe(8050)
    expect(parseMoneyStrict('80.50')).toBe(8050)
    expect(parseMoneyStrict('R$ 1.234,56')).toBe(123456)
    expect(parseMoneyStrict('0,01')).toBe(1)
    expect(parseMoneyStrict(' 35 ')).toBe(3500)
  })

  it('a typo is invalid (null), never zero', () => {
    for (const bad of ['', 'abc', '8o,00', '12abc', '1,2,3', '-5', '1.23.456', '80,555', '1e3', '99999999999']) {
      expect(parseMoneyStrict(bad), bad).toBeNull()
    }
  })
})

describe('the agent discount cap', () => {
  it('20% of the items for an agent, none for admin and owner', () => {
    expect(discountLimitFor('agent')).toBe(20)
    expect(discountLimitFor('admin')).toBeNull()
    expect(discountLimitFor('owner')).toBeNull()
  })

  it('exactly 20% passes, one cent more does not', () => {
    const b = (d: number) => bill({ discount_cents: d, payments: [{ method: 'pix', cents: 8000 - d }] })
    expect(checkClosing(b(1600), 0, 20)).toBeNull()
    expect(checkClosing(b(1601), 0, 20)).toMatch(/20%/)
    expect(checkClosing(b(7000), 0, null)).toBeNull()
  })

  it('closeAppointment refuses an agent above the cap before the database, and passes the database refusal on', async () => {
    const w = makeFakeDb({ booking_deposits: [] } as never, { rpc: () => ({ data: null, error: { code: 'AG018', message: 'x' } }) })
    await expect(
      closeAppointment(w.db, { accountId: ACC, eventId: EV, actorId: USER, body: bill({ discount_cents: 2000, payments: [{ method: 'pix', cents: 6000 }] }), maxDiscountPct: 20 }),
    ).rejects.toMatchObject({ status: 400 })
    expect(w.rpcCalls).toHaveLength(0)
    await expect(closeAppointment(w.db, { accountId: ACC, eventId: EV, actorId: USER, body: bill() })).rejects.toMatchObject({ status: 403 })
  })
})

describe('a closed appointment cannot be cancelled behind the bill', () => {
  it('the database refusal (booking_closing_open) reads as a conflict with a message that says to reopen', async () => {
    const { fromRpcError } = await import('@/lib/agenda/errors')
    const e = fromRpcError({ code: 'AG016', message: 'booking_closing_open' })
    expect(e.code).toBe('conflict')
    expect(e.message).toMatch(/Reabra a conta/)
  })
})

describe('what the closing answers (migration 119)', () => {
  const row = { id: 'c1', event_id: EV, total_cents: 8000, resource_id: 'r1', commission_percent: 10, commission_cents: 800 }
  const db = () => makeFakeDb({ booking_deposits: [] } as never, { rpc: () => ({ data: row, error: null }) }).db

  it('never hands the commission or the professional to whoever closes or reopens', async () => {
    const closed = await closeAppointment(db(), { accountId: ACC, eventId: EV, actorId: USER, body: bill() })
    expect(closed).toEqual({ id: 'c1', event_id: EV, total_cents: 8000 })
    const reopened = await reopenClosing(db(), { accountId: ACC, eventId: EV, actorId: USER })
    expect(reopened).toEqual({ id: 'c1', event_id: EV, total_cents: 8000 })
  })

  it('a checked cash day (AG019) is a 409 with a message that sends the person to an admin', async () => {
    const w = makeFakeDb({ booking_deposits: [] } as never, { rpc: () => ({ data: null, error: { code: 'AG019', message: 'x' } }) })
    const err = await closeAppointment(w.db, { accountId: ACC, eventId: EV, actorId: USER, body: bill() }).catch((e) => e)
    expect(err.status).toBe(409)
    expect(err.message).toMatch(/administrador/)
  })
})
