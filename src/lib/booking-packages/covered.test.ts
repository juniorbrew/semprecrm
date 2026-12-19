import { describe, expect, it } from 'vitest'

import { makeFakeDb } from '@/lib/lgpd/fake-db.test-helper'

import { coveredServiceIds } from './service'

const future = new Date(Date.now() + 86_400_000).toISOString()
const past = new Date(Date.now() - 86_400_000).toISOString()

const world = (extra: Record<string, Record<string, unknown>[]> = {}) =>
  makeFakeDb({
    booking_client_packages: [
      { id: 'p1', account_id: 'a', contact_id: 'c', status: 'active', expires_at: future },
      { id: 'p2', account_id: 'a', contact_id: 'c', status: 'active', expires_at: past },
      { id: 'p3', account_id: 'a', contact_id: 'c', status: 'cancelled', expires_at: null },
      { id: 'p4', account_id: 'b', contact_id: 'c', status: 'active', expires_at: null },
    ],
    calendar_events: [],
    booking_deposits: [],
    booking_client_package_items: [
      { client_package_id: 'p1', account_id: 'a', service_id: 'corte', qty: 10, used: 3 },
      { client_package_id: 'p1', account_id: 'a', service_id: 'barba', qty: 2, used: 2 },
      { client_package_id: 'p2', account_id: 'a', service_id: 'expired', qty: 5, used: 0 },
      { client_package_id: 'p3', account_id: 'a', service_id: 'cancelled', qty: 5, used: 0 },
      { client_package_id: 'p4', account_id: 'b', service_id: 'other', qty: 5, used: 0 },
    ],
    ...extra,
  }).db

describe('coveredServiceIds (no deposit for these services)', () => {
  it('lists only services of an active, valid package of this client and company with a session left', async () => {
    expect(await coveredServiceIds(world(), 'a', 'c')).toEqual(['corte'])
  })
  it('nothing without a contact or for another client', async () => {
    expect(await coveredServiceIds(world(), 'a', null)).toEqual([])
    expect(await coveredServiceIds(world(), 'a', 'someone')).toEqual([])
  })
})

describe('sessions are reserved by the bookings that already hold them', () => {
  const soon = new Date(Date.now() + 3_600_000).toISOString()
  const book = (id: string, over: Record<string, unknown> = {}) => ({ id, account_id: 'a', contact_id: 'c', service_id: 'one', status: 'scheduled', starts_at: soon, ...over })
  const oneSession = (events: Record<string, unknown>[], deposits: Record<string, unknown>[] = []) =>
    world({
      booking_client_packages: [{ id: 'p1', account_id: 'a', contact_id: 'c', status: 'active', expires_at: null }],
      booking_client_package_items: [{ client_package_id: 'p1', account_id: 'a', service_id: 'one', qty: 1, used: 0 }],
      calendar_events: events,
      booking_deposits: deposits,
    })

  it('1 session and no booking yet: covered', async () => {
    expect(await coveredServiceIds(oneSession([]), 'a', 'c')).toEqual(['one'])
  })
  it('1 session and 1 booking without a deposit already holding it: the next booking is NOT covered (it asks the deposit)', async () => {
    expect(await coveredServiceIds(oneSession([book('e1')]), 'a', 'c')).toEqual([])
  })
  it('a booking that paid its own deposit, a cancelled one, a past one, another service or another client hold nothing', async () => {
    const events = [
      book('e1'),
      book('e2', { status: 'cancelled' }),
      book('e3', { starts_at: new Date(Date.now() - 3_600_000).toISOString() }),
      book('e4', { service_id: 'other' }),
      book('e5', { contact_id: 'someone' }),
    ]
    expect(await coveredServiceIds(oneSession(events, [{ account_id: 'a', event_id: 'e1' }]), 'a', 'c')).toEqual(['one'])
  })
  it('3 sessions and 2 open bookings: one more is covered, the next is not', async () => {
    const w = (n: number) =>
      world({
        booking_client_packages: [{ id: 'p1', account_id: 'a', contact_id: 'c', status: 'active', expires_at: null }],
        booking_client_package_items: [{ client_package_id: 'p1', account_id: 'a', service_id: 'one', qty: 3, used: 0 }],
        calendar_events: Array.from({ length: n }, (_, i) => book(`e${i}`)),
      })
    expect(await coveredServiceIds(w(2), 'a', 'c')).toEqual(['one'])
    expect(await coveredServiceIds(w(3), 'a', 'c')).toEqual([])
  })
})
