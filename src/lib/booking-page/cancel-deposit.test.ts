import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ACC, CONTACT, EVENT, makeWorld, NOW, seedPending } from '@/lib/booking-deposits/fake-world.test-helper'

// The customer's cancel path with a deposit: inside the window it comes back, outside it the company keeps it,
// and the order of the steps keeps a retry from ever refunding a kept deposit.

type World = ReturnType<typeof makeWorld>
const h = vi.hoisted(() => ({ world: null as unknown, order: [] as string[] }))
const w = () => h.world as World

vi.mock('@/lib/agenda/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/agenda/service')>()
  return {
    ...actual,
    getAppointment: async (_db: unknown, _acc: string, id: string) => (h.world as World).tables.calendar_events.find((e) => e.id === id) ?? null,
    setAppointmentStatus: async (_db: unknown, input: { eventId: string; status: string }) => {
      h.order.push(`event:${input.status}`)
      const e = (h.world as World).tables.calendar_events.find((x) => x.id === input.eventId)
      if (e) e.status = input.status
      return e
    },
  }
})

vi.mock('@/lib/booking-deposits/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-deposits/service')>()
  return { ...actual, defaultDeps: () => (h.world as World).deps }
})

import type { BookingSession } from './core'
import { cancelForClient, listMine, type BookingPageRow } from './server'

const page = {
  id: 'page1', account_id: ACC, slug: 'barbearia', enabled: true, title: null, intro: null, whatsapp_number: null, show_prices: true,
  service_ids: null, resource_ids: null, min_notice_minutes: null, max_days_ahead: null, max_future_per_contact: 2,
  allow_cancel: true, allow_reschedule: true, change_limit_hours: 2,
} as unknown as BookingPageRow
const session = { accountId: ACC, pageId: 'page1', contactId: CONTACT, identityId: null, issuedAt: NOW.getTime() } as BookingSession

const startsIn = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000).toISOString()

function setup(opts: { startsInHours: number; deposit: 'paid' | 'pending' | null; allowCancel?: boolean }) {
  h.world = makeWorld()
  h.order = []
  const world = w()
  Object.assign(world.tables.calendar_events[0], {
    contact_id: CONTACT, service_id: 'svc1', resource_id: null,
    starts_at: startsIn(opts.startsInHours), ends_at: startsIn(opts.startsInHours + 1), status: 'confirmed',
  })
  world.tables.contacts[0].anonymized_at = null
  world.tables.booking_session_revocations = []
  if (opts.deposit === 'paid') {
    seedPending(world, { status: 'paid', paid_at: NOW.toISOString() })
    world.asaas.payments.get('pay_1')!.status = 'RECEIVED'
  } else if (opts.deposit === 'pending') {
    seedPending(world)
  }
  return { world, page: { ...page, allow_cancel: opts.allowCancel ?? true } as BookingPageRow }
}

beforeEach(() => {
  h.world = null
})

describe('cancelForClient with a deposit', () => {
  it('INSIDE the window (5 h before, limit 2 h): the deposit goes back through Asaas', async () => {
    const { world, page: p } = setup({ startsInHours: 5, deposit: 'paid' })
    const r = await cancelForClient(world.db, p, session, EVENT, NOW)
    expect(r).toEqual({ deposit: 'refunded' })
    expect(world.event().status).toBe('cancelled')
    expect(world.deposit()).toMatchObject({ status: 'refunded' })
    expect(world.asaas.calls.filter((c) => c.startsWith('refundPayment'))).toHaveLength(1)
  })

  it('OUTSIDE the window (1 h before): allowed because a deposit was paid, the company keeps it, nothing is refunded', async () => {
    const { world, page: p } = setup({ startsInHours: 1, deposit: 'paid' })
    const r = await cancelForClient(world.db, p, session, EVENT, NOW)
    expect(r).toEqual({ deposit: 'kept' })
    expect(world.event().status).toBe('cancelled')
    expect(world.deposit()).toMatchObject({ status: 'kept' })
    expect(world.asaas.calls.some((c) => c.startsWith('refundPayment'))).toBe(false)
    // The deposit was marked kept BEFORE the appointment was cancelled.
    expect(h.order).toEqual(['event:cancelled'])
    // And nothing refunds it later: the sweep leaves a kept deposit of a cancelled appointment alone.
    const { sweepDeposits } = await import('@/lib/booking-deposits/service')
    await sweepDeposits(world.db, world.deps)
    expect(world.deposit()!.status).toBe('kept')
  })

  it('outside the window WITHOUT a deposit is still refused, as in part 1', async () => {
    const { world, page: p } = setup({ startsInHours: 1, deposit: null })
    await expect(cancelForClient(world.db, p, session, EVENT, NOW)).rejects.toMatchObject({ code: 'forbidden' })
    expect(world.event().status).toBe('confirmed')
  })

  it('the page turned cancelling off: refused even with a deposit', async () => {
    const { world, page: p } = setup({ startsInHours: 1, deposit: 'paid', allowCancel: false })
    await expect(cancelForClient(world.db, p, session, EVENT, NOW)).rejects.toMatchObject({ code: 'forbidden' })
    expect(world.deposit()!.status).toBe('paid')
  })

  it('cancelling while the deposit is still unpaid removes the charge, in or out of the window', async () => {
    for (const hours of [5, 1]) {
      const { world, page: p } = setup({ startsInHours: hours, deposit: 'pending' })
      const r = await cancelForClient(world.db, p, session, EVENT, NOW)
      expect(r).toEqual({ deposit: 'voided' })
      expect(world.deposit()!.status).toBe('expired')
      expect(world.asaas.payments.get('pay_1')!.deleted).toBe(true)
    }
  })

  it('without a deposit it behaves like part 1', async () => {
    const { world, page: p } = setup({ startsInHours: 5, deposit: null })
    expect(await cancelForClient(world.db, p, session, EVENT, NOW)).toEqual({ deposit: 'none' })
    expect(world.event().status).toBe('cancelled')
  })

  it('if Asaas is down when the customer cancels, the appointment is still cancelled and the sweep finishes the refund', async () => {
    const { world, page: p } = setup({ startsInHours: 5, deposit: 'paid' })
    world.asaas.state.failRefund = Object.assign(new Error('down'), { status: 503 }) as never
    const r = await cancelForClient(world.db, p, session, EVENT, NOW)
    expect(r).toEqual({ deposit: 'refunded' })
    expect(world.event().status).toBe('cancelled')
    expect(world.deposit()).toMatchObject({ status: 'paid', refund_requested_at: null })
    world.asaas.state.failRefund = null
    const { sweepDeposits } = await import('@/lib/booking-deposits/service')
    expect(await sweepDeposits(world.db, world.deps)).toMatchObject({ refunded: 1 })
    expect(world.deposit()!.status).toBe('refunded')
  })

  it('cannot cancel an appointment that is not the session contact\'s', async () => {
    const { world, page: p } = setup({ startsInHours: 5, deposit: 'paid' })
    world.tables.calendar_events[0].contact_id = 'someone-else'
    await expect(cancelForClient(world.db, p, session, EVENT, NOW)).rejects.toMatchObject({ code: 'not_found' })
    expect(world.deposit()!.status).toBe('paid')
  })
})

describe('cancelForClient: the money follows the cancel, never the other way round', () => {
  it('the cancel FAILS (agenda error): nothing was forfeited, the decision is undone, the deposit is still paid', async () => {
    const { world, page: p } = setup({ startsInHours: 1, deposit: 'paid' })
    const agenda = await import('@/lib/agenda/service')
    vi.spyOn(agenda, 'setAppointmentStatus').mockRejectedValueOnce(new Error('agenda down'))
    await expect(cancelForClient(world.db, p, session, EVENT, NOW)).rejects.toThrow('agenda down')
    expect(world.deposit()).toMatchObject({ status: 'paid', cancel_decision: null })
    expect(world.event().status).toBe('confirmed')
    // A later cancel works normally and keeps it (outside the window).
    expect(await cancelForClient(world.db, p, session, EVENT, NOW)).toEqual({ deposit: 'kept' })
  })

  it('the decision is stored BEFORE the cancel: a sweep between the two can never refund an outside-window deposit', async () => {
    const { world, page: p } = setup({ startsInHours: 1, deposit: 'paid' })
    const agenda = await import('@/lib/agenda/service')
    vi.spyOn(agenda, 'setAppointmentStatus').mockImplementationOnce(async (_db, input) => {
      expect(world.deposit()!.cancel_decision).toBe('keep')
      world.tables.calendar_events[0].status = (input as { status: string }).status
      return world.tables.calendar_events[0] as never
    })
    await cancelForClient(world.db, p, session, EVENT, NOW)
    expect(world.asaas.calls.some((c) => c.startsWith('refundPayment'))).toBe(false)
  })

  it('pay-then-cancel-fast outside the window: the deposit was still "pending" here but Asaas says paid: kept, not refunded', async () => {
    const { world, page: p } = setup({ startsInHours: 1, deposit: 'pending' })
    world.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    world.tables.calendar_events[0].status = 'scheduled'
    const r = await cancelForClient(world.db, p, session, EVENT, NOW)
    expect(r).toEqual({ deposit: 'kept' })
    expect(world.deposit()!.status).toBe('kept')
    expect(world.asaas.calls.some((c) => c.startsWith('refundPayment'))).toBe(false)
  })

  it('pay-then-cancel-fast INSIDE the window: refunded', async () => {
    const { world, page: p } = setup({ startsInHours: 5, deposit: 'pending' })
    world.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    world.tables.calendar_events[0].status = 'scheduled'
    expect(await cancelForClient(world.db, p, session, EVENT, NOW)).toEqual({ deposit: 'refunded' })
    expect(world.deposit()!.status).toBe('refunded')
  })

  it('a payment that lands after an outside-window cancel of an unpaid deposit is kept (decision recorded first)', async () => {
    const { world, page: p } = setup({ startsInHours: 1, deposit: 'pending' })
    // Asaas still says PENDING at cancel time; the delete fails because the customer pays right then.
    world.asaas.state.deleteFailsAndPays = true
    await cancelForClient(world.db, p, session, EVENT, NOW)
    expect(world.deposit()!.status).toBe('kept')
    expect(world.asaas.calls.some((c) => c.startsWith('refundPayment'))).toBe(false)
  })

  it('refuses once the time has started, with or without a deposit; nothing moves', async () => {
    for (const deposit of ['paid', null] as const) {
      const { world, page: p } = setup({ startsInHours: -0.5, deposit })
      await expect(cancelForClient(world.db, p, session, EVENT, NOW)).rejects.toMatchObject({ code: 'forbidden' })
      expect(world.event().status).toBe('confirmed')
      if (deposit) expect(world.deposit()!.status).toBe('paid')
    }
    const { world, page: p } = setup({ startsInHours: 0, deposit: 'paid' })
    await expect(cancelForClient(world.db, p, session, EVENT, NOW)).rejects.toMatchObject({ code: 'forbidden' })
  })
})

describe('listMine with a deposit', () => {
  it('shows the deposit and whether it would come back; a cancel after the window stays possible once it was paid', async () => {
    const { world, page: p } = setup({ startsInHours: 1, deposit: 'paid' })
    const [a] = await listMine(world.db, p, session, NOW)
    expect(a).toMatchObject({ can_cancel: true, can_reschedule: false, deposit: { cents: 2400, status: 'paid' }, deposit_refundable: false })
    expect(JSON.stringify(a)).not.toMatch(/pay_1|000201|QUJD/)
    const inside = setup({ startsInHours: 5, deposit: 'paid' })
    const [b] = await listMine(inside.world.db, inside.page, session, NOW)
    expect(b).toMatchObject({ can_cancel: true, deposit_refundable: true })
  })

  it('without a deposit, no change: outside the window there is no cancel', async () => {
    const { world, page: p } = setup({ startsInHours: 1, deposit: null })
    const [a] = await listMine(world.db, p, session, NOW)
    expect(a).toMatchObject({ can_cancel: false, deposit: null, deposit_refundable: false })
  })
})
