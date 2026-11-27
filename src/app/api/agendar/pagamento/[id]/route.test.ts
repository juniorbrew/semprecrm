import { beforeEach, describe, expect, it, vi } from 'vitest'

import { hashToken } from '@/lib/booking-deposits/core'
import { EVENT, makeWorld, OTHER_PATH_ID, OTHER_TOKEN, PATH_ID, seedPending, TOKEN } from '@/lib/booking-deposits/fake-world.test-helper'

const h = vi.hoisted(() => ({ world: null as unknown }))

vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => (h.world as { db: unknown }).db }))
vi.mock('@/lib/booking-deposits/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-deposits/service')>()
  return { ...actual, defaultDeps: () => (h.world as { deps: unknown }).deps }
})

import { POST } from './route'

type World = ReturnType<typeof makeWorld>
const w = () => h.world as World

const call = (id: string, opts: { header?: string | null; body?: unknown; ip?: string } = {}) =>
  POST(
    new Request(`http://x/api/agendar/pagamento/${id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': opts.ip ?? '203.0.113.7',
        ...(opts.header === null ? {} : { 'asaas-access-token': opts.header === undefined ? TOKEN : opts.header }),
      },
      body: JSON.stringify(opts.body ?? { event: 'PAYMENT_RECEIVED', payment: { id: 'pay_1' } }),
    }) as never,
    { params: Promise.resolve({ id }) },
  )

beforeEach(() => {
  h.world = makeWorld()
  seedPending(w())
  w().asaas.payments.get('pay_1')!.status = 'RECEIVED'
})

describe('POST /api/agendar/pagamento/[id]', () => {
  it('the right path id plus the secret header confirms the payment', async () => {
    const res = await call(PATH_ID)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, action: 'paid' })
    expect(w().deposit()!.status).toBe('paid')
    expect(w().event().status).toBe('confirmed')
  })

  it('the path id alone is not enough: a wrong or missing header is a 401 that says nothing and changes nothing', async () => {
    const answers = [
      await call(PATH_ID, { header: 'c'.repeat(64) }),
      await call(PATH_ID, { header: null }),
      await call(PATH_ID, { header: PATH_ID }),
      await call(PATH_ID, { header: hashToken(TOKEN) }), // the stored hash is not the secret
      await call('f'.repeat(32)), // unknown path id
      await call('short'),
      await call(TOKEN), // the secret is not an address
    ]
    for (const res of answers) {
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'unauthorized' })
    }
    expect(w().deposit()!.status).toBe('pending')
    expect(w().asaas.calls).toEqual([])
  })

  it("another company's address with that company's own secret cannot touch this deposit", async () => {
    const res = await call(OTHER_PATH_ID, { header: OTHER_TOKEN })
    expect(await res.json()).toEqual({ ok: true, ignored: true })
    expect(w().deposit()!.status).toBe('pending')
    // ...and this company's secret on the other company's address is refused.
    expect((await call(OTHER_PATH_ID)).status).toBe(401)
  })

  it('the replay of the same event is a 200 that changes nothing', async () => {
    await call(PATH_ID)
    const again = await call(PATH_ID)
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ ok: true, action: 'none' })
    expect(w().statusCalls).toEqual([`${EVENT}:confirmed`])
  })

  it('a body that is not JSON is ignored, not an error that would pause the Asaas queue', async () => {
    const res = await POST(
      new Request('http://x/api', { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.8', 'asaas-access-token': TOKEN }, body: 'not json' }) as never,
      { params: Promise.resolve({ id: PATH_ID }) },
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, ignored: true })
  })

  it('is rate limited per address, so an id cannot be guessed at speed', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 302; i++) statuses.push((await call('d'.repeat(32), { ip: '198.51.100.9' })).status)
    expect(statuses.slice(0, 300).every((s) => s === 401)).toBe(true)
    expect(statuses[301]).toBe(429)
  })

  it('never reads a deposit of the account of another address', async () => {
    h.world = makeWorld()
    seedPending(w(), { account_id: '00000000-0000-4000-8000-0000000000bb' })
    w().asaas.payments.get('pay_1')!.status = 'RECEIVED'
    const res = await call(PATH_ID)
    expect(await res.json()).toEqual({ ok: true, ignored: true })
  })
})
