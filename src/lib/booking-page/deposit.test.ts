import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PIX_KEY_MESSAGE, TenantAsaasError } from '@/lib/booking-deposits/asaas'
import { ACC, CONTACT, EVENT, makeWorld } from '@/lib/booking-deposits/fake-world.test-helper'

const h = vi.hoisted(() => ({ book: vi.fn() }))
vi.mock('./server', () => ({ bookForClient: h.book, sessionContactId: async (_db: unknown, session: { contactId: string | null }) => session.contactId }))

import type { BookingPageRow } from './server'
import type { BookingSession } from './core'
import { bookWithDeposit } from './deposit'

const page = { id: 'page1', account_id: ACC } as unknown as BookingPageRow
const session = { accountId: ACC, pageId: 'page1', contactId: CONTACT, identityId: null, issuedAt: 0 } as BookingSession
const GOOD_CPF = '529.982.247-25'

const input = (...cpf: [] | [unknown]) => ({ serviceId: 'svc1', resourceId: null, startsAt: '2030-01-07T15:00:00Z', idempotencyKey: 'k1', cpf: cpf.length ? cpf[0] : GOOD_CPF })

beforeEach(() => {
  h.book.mockReset()
  h.book.mockImplementation(async () => ({ ok: true, appointment: { id: EVENT, contact_id: CONTACT, starts_at: '2030-01-07T15:00:00Z' } }))
})

describe('bookWithDeposit', () => {
  it('no deposit configured: books like part 1 and asks for no CPF', async () => {
    const w = makeWorld({ settings: { deposit_mode: 'none' } })
    const r = await bookWithDeposit(w.db, page, session, input(undefined), w.deps)
    expect(r).toMatchObject({ ok: true, deposit: null })
    expect(w.asaas.calls).toEqual([])
  })

  it('with a deposit: validates the CPF BEFORE reserving anything', async () => {
    const w = makeWorld()
    for (const bad of [undefined, '', '123', '111.111.111-11', '529.982.247-26', 12345678909, 'x'.repeat(50)]) {
      const r = await bookWithDeposit(w.db, page, session, input(bad), w.deps)
      expect(r).toMatchObject({ ok: false, kind: 'cpf' })
    }
    expect(h.book).not.toHaveBeenCalled()
    expect(w.asaas.calls).toEqual([])
  })

  it('with a deposit: books, charges the Pix in the company Asaas and returns it', async () => {
    const w = makeWorld()
    const r = await bookWithDeposit(w.db, page, session, input(), w.deps)
    expect(r).toMatchObject({ ok: true, deposit: { status: 'pending', cents: 2400, pix_payload: expect.stringContaining('000201') } })
    expect(w.asaas.state.customerArgs[0]).toMatchObject({ cpfCnpj: '52998224725' })
    expect(JSON.stringify(w.tables)).not.toContain('52998224725')
    expect(w.event().status).toBe('scheduled')
  })

  it('the deposit comes from the company settings and the service price, never from the request', async () => {
    const w = makeWorld()
    const r = await bookWithDeposit(w.db, page, session, { ...input(), cents: 1, deposit: 1 } as never, w.deps)
    expect(r).toMatchObject({ ok: true, deposit: { cents: 2400 } })
  })

  const withPackage = (w: ReturnType<typeof makeWorld>, remaining: number, openBookings = 0) => {
    w.tables.booking_client_packages = [{ id: 'cp1', account_id: ACC, contact_id: CONTACT, status: 'active', expires_at: null }]
    w.tables.booking_client_package_items = [{ client_package_id: 'cp1', account_id: ACC, service_id: 'svc1', qty: remaining, used: 0 }]
    w.tables.calendar_events.push(
      ...Array.from({ length: openBookings }, (_, i) => ({ id: `other${i}`, account_id: ACC, contact_id: CONTACT, service_id: 'svc1', status: 'scheduled', starts_at: '2099-01-01T10:00:00Z' })),
    )
  }

  it('a client whose valid package covers the service pays no deposit (migration 120): books and asks for no CPF', async () => {
    const w = makeWorld()
    withPackage(w, 8)
    const r = await bookWithDeposit(w.db, page, session, input(undefined), w.deps)
    expect(r).toMatchObject({ ok: true, deposit: null })
    expect(w.asaas.calls).toEqual([])
    expect(h.book).toHaveBeenCalledTimes(1)
  })

  it('1 session and 2 bookings: the second one is not covered and asks for the deposit (the first holds the session)', async () => {
    const w = makeWorld()
    withPackage(w, 1, 1)
    const r = await bookWithDeposit(w.db, page, session, input(undefined), w.deps)
    expect(r).toMatchObject({ ok: false, kind: 'cpf' })
    expect(h.book).not.toHaveBeenCalled()
  })

  it('a package with no session left (or none) leaves the deposit as it was', async () => {
    const w = makeWorld()
    const r = await bookWithDeposit(w.db, page, session, input(undefined), w.deps)
    expect(r).toMatchObject({ ok: false, kind: 'cpf' })
    expect(h.book).not.toHaveBeenCalled()
  })

  it('a booking the agenda refuses (slot taken) charges nothing', async () => {
    const w = makeWorld()
    h.book.mockResolvedValueOnce({ ok: false, reason: 'unavailable', message: 'ocupado', alternatives: [] })
    const r = await bookWithDeposit(w.db, page, session, input(), w.deps)
    expect(r).toMatchObject({ ok: false, kind: 'book' })
    expect(w.asaas.calls).toEqual([])
  })

  it('a company without a Pix key: the customer is told, and the appointment is already cancelled', async () => {
    const w = makeWorld()
    w.asaas.state.failQr = new TenantAsaasError('x', 400, ['Não foi possível gerar o QR Code'])
    const r = await bookWithDeposit(w.db, page, session, input(), w.deps)
    expect(r).toEqual({ ok: false, kind: 'deposit', message: PIX_KEY_MESSAGE })
    expect(w.event().status).toBe('cancelled')
  })

  it('the same request twice (double tap) returns the same deposit and charges once', async () => {
    const w = makeWorld()
    await bookWithDeposit(w.db, page, session, input(), w.deps)
    const again = await bookWithDeposit(w.db, page, session, input(), w.deps)
    expect(again).toMatchObject({ ok: true, deposit: { cents: 2400 } })
    expect(w.asaas.calls.filter((c) => c === 'createPixPayment')).toHaveLength(1)
  })

  it('a service of another account has no deposit quote', async () => {
    const w = makeWorld()
    const other = { ...page, account_id: '00000000-0000-4000-8000-0000000000ff' } as BookingPageRow
    const r = await bookWithDeposit(w.db, other, session, input(undefined), w.deps)
    expect(r).toMatchObject({ ok: true, deposit: null })
  })
})
