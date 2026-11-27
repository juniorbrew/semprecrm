import { beforeEach, describe, expect, it, vi } from 'vitest'

import { hashToken } from '@/lib/booking-deposits/core'
import { EVENT, makeWorld, seedPending, TOKEN } from '@/lib/booking-deposits/fake-world.test-helper'

const h = vi.hoisted(() => ({ world: null as unknown }))

vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => (h.world as { db: unknown }).db }))
vi.mock('@/lib/booking-deposits/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-deposits/service')>()
  return { ...actual, defaultDeps: () => (h.world as { deps: unknown }).deps }
})

import { POST } from './route'

type World = ReturnType<typeof makeWorld>
const w = () => h.world as World

const call = (token: string, opts: { header?: string | null; body?: unknown; ip?: string } = {}) =>
  POST(
    new Request(`http://x/api/agendar/pagamento/${token}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': opts.ip ?? '203.0.113.7',
        ...(opts.header === null ? {} : { 'asaas-access-token': opts.header ?? token }),
      },
      body: JSON.stringify(opts.body ?? { event: 'PAYMENT_RECEIVED', payment: { id: 'pay_1' } }),
    }) as never,
    { params: Promise.resolve({ token }) },
  )

beforeEach(() => {
  h.world = makeWorld()
  seedPending(w())
  w().asaas.payments.get('pay_1')!.status = 'RECEIVED'
})

describe('POST /api/agendar/pagamento/[token]', () => {
  it('the right token confirms the payment', async () => {
    const res = await call(TOKEN)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, action: 'paid' })
    expect(w().deposit()!.status).toBe('paid')
    expect(w().event().status).toBe('confirmed')
  })

  it('a wrong token, a wrong header or no header is a 401 that says nothing and changes nothing', async () => {
    const answers = [await call('c'.repeat(64)), await call(TOKEN, { header: 'c'.repeat(64) }), await call(TOKEN, { header: null }), await call('short')]
    for (const res of answers) {
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'unauthorized' })
    }
    expect(w().deposit()!.status).toBe('pending')
    expect(w().asaas.calls).toEqual([])
  })

  it('does not accept the stored hash as the token', async () => {
    expect((await call(hashToken(TOKEN))).status).toBe(401)
  })

  it('the replay of the same event is a 200 that changes nothing', async () => {
    await call(TOKEN)
    const again = await call(TOKEN)
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ ok: true, action: 'none' })
    expect(w().statusCalls).toEqual([`${EVENT}:confirmed`])
  })

  it('a body that is not JSON is ignored, not an error that would pause the Asaas queue', async () => {
    const res = await POST(
      new Request('http://x/api', { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.8', 'asaas-access-token': TOKEN }, body: 'not json' }) as never,
      { params: Promise.resolve({ token: TOKEN }) },
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, ignored: true })
  })

  it('is rate limited per address, so a token cannot be guessed at speed', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 302; i++) statuses.push((await call('d'.repeat(64), { ip: '198.51.100.9' })).status)
    expect(statuses.slice(0, 300).every((s) => s === 401)).toBe(true)
    expect(statuses[301]).toBe(429)
  })

  it('never reads a deposit of the account of another token', async () => {
    h.world = makeWorld()
    seedPending(w(), { account_id: '00000000-0000-4000-8000-0000000000bb' })
    w().asaas.payments.get('pay_1')!.status = 'RECEIVED'
    const res = await call(TOKEN)
    expect(await res.json()).toEqual({ ok: true, ignored: true })
  })
})
