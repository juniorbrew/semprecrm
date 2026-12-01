import { describe, expect, it } from 'vitest'

import { makeFakeDb } from '@/lib/lgpd/fake-db.test-helper'

import { CashError, cashCheckSchema, cashSummary, closeCashDay, commissionLines, commissionQuerySchema, commissionSummary, dateString, localToday } from './service'

const ACC = '00000000-0000-4000-8000-00000000000a'
const USER = '00000000-0000-4000-8000-0000000000b1'
const RES = '00000000-0000-4000-8000-0000000000c1'

const world = (rpc: (fn: string, args: Record<string, unknown>) => { data: unknown; error: { code?: string; message: string } | null }) => makeFakeDb({} as never, { rpc })

describe('dates and bodies', () => {
  it('accepts real dates only', () => {
    expect(dateString.safeParse('2030-02-28').success).toBe(true)
    expect(dateString.safeParse('2030-02-30').success).toBe(false)
    expect(dateString.safeParse('30/02/2030').success).toBe(false)
  })

  it('the drawer check takes whole cents, no negatives, a short note', () => {
    const ok = { day: '2030-01-01', opening_cents: 5000, counted_cents: 9000, note: '  ok  ' }
    expect(cashCheckSchema.parse(ok).note).toBe('ok')
    expect(cashCheckSchema.safeParse({ ...ok, opening_cents: -1 }).success).toBe(false)
    expect(cashCheckSchema.safeParse({ ...ok, counted_cents: 1.5 }).success).toBe(false)
    expect(cashCheckSchema.safeParse({ ...ok, note: 'x'.repeat(201) }).success).toBe(false)
    expect(cashCheckSchema.parse({ ...ok, note: '' }).note).toBeNull()
  })

  it('the commission query wants a period and an optional professional id', () => {
    expect(commissionQuerySchema.safeParse({ from: '2030-01-01', to: '2030-01-31' }).success).toBe(true)
    expect(commissionQuerySchema.safeParse({ from: '2030-01-01', to: '2030-01-31', resource_id: 'x' }).success).toBe(false)
  })

  it('today and the first of the month follow the account time zone', () => {
    // 02:30 UTC on March 1st is still February 28th in Sao Paulo.
    const at = new Date('2030-03-01T02:30:00Z')
    expect(localToday('America/Sao_Paulo', at)).toEqual({ today: '2030-02-28', monthStart: '2030-02-01' })
    expect(localToday('Asia/Tokyo', at)).toEqual({ today: '2030-03-01', monthStart: '2030-03-01' })
  })
})

describe('calls to the database functions', () => {
  it('commission summary passes the actor and period and coerces the bigint sums', async () => {
    const w = world(() => ({ data: [{ resource_id: RES, resource_name: 'Ana', appointments: '2', base_cents: '15000', commission_cents: '1500' }], error: null }))
    const rows = await commissionSummary(w.db, { accountId: ACC, actorId: USER, from: '2030-01-01', to: '2030-01-31' })
    expect(w.rpcCalls[0]).toEqual({ fn: 'booking_commission_summary', args: { p_account_id: ACC, p_actor_id: USER, p_from: '2030-01-01', p_to: '2030-01-31' } })
    expect(rows).toEqual([{ resource_id: RES, resource_name: 'Ana', appointments: 2, base_cents: 15000, commission_cents: 1500 }])
  })

  it('commission lines name the professional', async () => {
    const w = world(() => ({ data: null, error: null }))
    expect(await commissionLines(w.db, { accountId: ACC, actorId: USER, from: '2030-01-01', to: '2030-01-31', resourceId: RES })).toEqual([])
    expect(w.rpcCalls[0].args).toMatchObject({ p_resource_id: RES })
  })

  it('maps database errors to messages with the right status', async () => {
    const cases: [string, number][] = [['42501', 403], ['AG015', 400], ['AG019', 409], ['AG020', 409], ['XX000', 500]]
    for (const [code, status] of cases) {
      const w = world(() => ({ data: null, error: { code, message: 'x' } }))
      const err = await cashSummary(w.db, { accountId: ACC, actorId: USER, day: '2030-01-01' }).catch((e) => e)
      expect(err).toBeInstanceOf(CashError)
      expect(err.status).toBe(status)
    }
  })

  it('a read-only account is a 402', async () => {
    const w = world(() => ({ data: null, error: { code: '42501', message: 'read_only_account: x' } }))
    const err = await closeCashDay(w.db, { accountId: ACC, actorId: USER, day: '2030-01-01', openingCents: 0, countedCents: 0, note: null }).catch((e) => e)
    expect((err as CashError).status).toBe(402)
  })
})
