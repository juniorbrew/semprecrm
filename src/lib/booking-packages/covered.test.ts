import { describe, expect, it } from 'vitest'

import { makeFakeDb } from '@/lib/lgpd/fake-db.test-helper'

import { coveredServiceIds } from './service'

const future = new Date(Date.now() + 86_400_000).toISOString()
const past = new Date(Date.now() - 86_400_000).toISOString()

const world = () =>
  makeFakeDb({
    booking_client_packages: [
      { id: 'p1', account_id: 'a', contact_id: 'c', status: 'active', expires_at: future },
      { id: 'p2', account_id: 'a', contact_id: 'c', status: 'active', expires_at: past },
      { id: 'p3', account_id: 'a', contact_id: 'c', status: 'cancelled', expires_at: null },
      { id: 'p4', account_id: 'b', contact_id: 'c', status: 'active', expires_at: null },
    ],
    booking_client_package_items: [
      { client_package_id: 'p1', account_id: 'a', service_id: 'corte', qty: 10, used: 3 },
      { client_package_id: 'p1', account_id: 'a', service_id: 'barba', qty: 2, used: 2 },
      { client_package_id: 'p2', account_id: 'a', service_id: 'expired', qty: 5, used: 0 },
      { client_package_id: 'p3', account_id: 'a', service_id: 'cancelled', qty: 5, used: 0 },
      { client_package_id: 'p4', account_id: 'b', service_id: 'other', qty: 5, used: 0 },
    ],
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
