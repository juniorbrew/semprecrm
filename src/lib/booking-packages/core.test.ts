import { describe, expect, it } from 'vitest'

import { cancelSchema, packageInputSchema, packageReference, packageState, sellSchema, sessionValues } from './core'

const UUID_A = '00000000-0000-4000-8000-0000000000a1'
const UUID_B = '00000000-0000-4000-8000-0000000000b1'

describe('sessionValues (the base of the commission, in cents rounded down)', () => {
  it('10 cuts for R$ 300: R$ 30 a session', () => {
    expect(sessionValues(30000, [{ qty: 10, servicePriceCents: 4000 }])).toEqual([3000])
  })

  it('4 cuts (R$ 40) + 4 beards (R$ 20) for R$ 250: split by price x quantity, each rounded down', () => {
    const v = sessionValues(25000, [
      { qty: 4, servicePriceCents: 4000 },
      { qty: 4, servicePriceCents: 2000 },
    ])
    expect(v).toEqual([4166, 2083])
    // The sessions never add up to more than the package price.
    expect(4 * v[0] + 4 * v[1]).toBeLessThanOrEqual(25000)
  })

  it('a service without a price is worth 0 when another one has a price', () => {
    expect(sessionValues(10000, [{ qty: 2, servicePriceCents: 5000 }, { qty: 3, servicePriceCents: null }])).toEqual([5000, 0])
  })

  it('no service has a price: the package is split equally per session', () => {
    expect(sessionValues(10000, [{ qty: 4, servicePriceCents: null }])).toEqual([2500])
    expect(sessionValues(100, [{ qty: 3, servicePriceCents: null }])).toEqual([33])
    expect(sessionValues(1000, [{ qty: 1, servicePriceCents: null }, { qty: 3, servicePriceCents: 0 }])).toEqual([250, 250])
  })

  it('never negative, never more than the package price per session', () => {
    for (const price of [100, 999, 12345, 10_000_000]) {
      for (const q of [1, 3, 7, 100]) {
        const [v] = sessionValues(price, [{ qty: q, servicePriceCents: 3333 }])
        expect(v).toBeGreaterThanOrEqual(0)
        expect(v * q).toBeLessThanOrEqual(price)
      }
    }
  })
})

describe('packageState (computed on read)', () => {
  const now = new Date('2030-03-10T12:00:00Z')
  const items = [{ qty: 10, used: 3 }]
  it('active until it expires or runs out', () => {
    expect(packageState({ status: 'active', expires_at: null }, items, now)).toBe('active')
    expect(packageState({ status: 'active', expires_at: '2030-03-11T00:00:00Z' }, items, now)).toBe('active')
    expect(packageState({ status: 'active', expires_at: '2030-03-10T12:00:00Z' }, items, now)).toBe('expired')
    expect(packageState({ status: 'active', expires_at: '2030-03-01T00:00:00Z' }, items, now)).toBe('expired')
    expect(packageState({ status: 'active', expires_at: null }, [{ qty: 2, used: 2 }, { qty: 1, used: 1 }], now)).toBe('exhausted')
    // One item with sessions left is enough to stay active.
    expect(packageState({ status: 'active', expires_at: null }, [{ qty: 2, used: 2 }, { qty: 1, used: 0 }], now)).toBe('active')
  })
  it('pending and cancelled are stored states', () => {
    expect(packageState({ status: 'pending', expires_at: null }, items, now)).toBe('pending')
    expect(packageState({ status: 'cancelled', expires_at: '2020-01-01T00:00:00Z' }, [{ qty: 1, used: 1 }], now)).toBe('cancelled')
  })
})

describe('schemas', () => {
  const ok = { name: '10 cortes', price_cents: 30000, validity_days: 90, items: [{ service_id: UUID_A, qty: 10 }], on_page: true, active: true }
  it('accepts a good package', () => {
    expect(packageInputSchema.safeParse(ok).success).toBe(true)
    expect(packageInputSchema.safeParse({ ...ok, validity_days: null }).success).toBe(true)
  })
  it('refuses a bad price, validity, items, quantity or a repeated service', () => {
    for (const bad of [
      { ...ok, name: '   ' },
      { ...ok, price_cents: 99 },
      { ...ok, price_cents: 1.5 },
      { ...ok, price_cents: 10_000_001 },
      { ...ok, validity_days: 0 },
      { ...ok, validity_days: 3651 },
      { ...ok, items: [] },
      { ...ok, items: Array.from({ length: 11 }, (_, i) => ({ service_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, qty: 1 })) },
      { ...ok, items: [{ service_id: UUID_A, qty: 0 }] },
      { ...ok, items: [{ service_id: UUID_A, qty: 101 }] },
      { ...ok, items: [{ service_id: 'nope', qty: 1 }] },
      { ...ok, items: [{ service_id: UUID_A, qty: 1 }, { service_id: UUID_A, qty: 2 }] },
    ]) {
      expect(packageInputSchema.safeParse(bad).success).toBe(false)
    }
    expect(packageInputSchema.safeParse({ ...ok, items: [{ service_id: UUID_A, qty: 1 }, { service_id: UUID_B, qty: 2 }] }).success).toBe(true)
  })
  it('a sale needs 1 to 8 payments with positive whole cents and valid ids', () => {
    const sale = { contact_id: UUID_A, package_id: UUID_B, payments: [{ method: 'cash', cents: 30000 }] }
    expect(sellSchema.safeParse(sale).success).toBe(true)
    expect(sellSchema.safeParse({ ...sale, payments: [] }).success).toBe(false)
    expect(sellSchema.safeParse({ ...sale, payments: [{ method: 'gold', cents: 1 }] }).success).toBe(false)
    expect(sellSchema.safeParse({ ...sale, payments: [{ method: 'cash', cents: 0 }] }).success).toBe(false)
    expect(sellSchema.safeParse({ ...sale, payments: [{ method: 'cash', cents: 1.5 }] }).success).toBe(false)
    expect(sellSchema.safeParse({ ...sale, contact_id: 'x' }).success).toBe(false)
  })
  it('cancelling needs a reason, trimmed, up to 200 characters', () => {
    expect(cancelSchema.safeParse({ reason: 'Cliente desistiu' }).success).toBe(true)
    expect(cancelSchema.safeParse({ reason: '   ' }).success).toBe(false)
    expect(cancelSchema.safeParse({ reason: 'x'.repeat(201) }).success).toBe(false)
  })
})

describe('the Asaas reference', () => {
  it('tells a package charge from a deposit charge (whose reference is the appointment id)', () => {
    expect(packageReference(UUID_A)).toBe(`pkg:${UUID_A}`)
    expect(packageReference(UUID_A)).not.toBe(UUID_A)
  })
})
