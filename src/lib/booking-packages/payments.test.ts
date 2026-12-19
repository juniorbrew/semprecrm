import { describe, expect, it, vi } from 'vitest'

import { TenantAsaasError } from '@/lib/booking-deposits/asaas'
import { hashToken } from '@/lib/booking-deposits/core'
import { ACC, CONTACT, makeFakeAsaas, NOW, OTHER_ACC, PATH_ID, TOKEN } from '@/lib/booking-deposits/fake-world.test-helper'
import { handlePaymentWebhook, type DepositDeps, type PaymentSettings } from '@/lib/booking-deposits/service'
import { makeFakeDb } from '@/lib/lgpd/fake-db.test-helper'

import { packageReference } from './core'
import {
  buyPackageWithPix,
  cancelPackage,
  decidePackagePayment,
  ownPackageStatus,
  packageWebhookHandler,
  pixScreenView,
  sweepPackages,
  type PackagePayRow,
} from './payments'

type Row = Record<string, unknown>
const CPF = '52998224725'
const PKG = '00000000-0000-4000-8000-0000000000f1'
const OTHER_CONTACT = '00000000-0000-4000-8000-0000000000c2'

function makeWorld(over: { settings?: Partial<PaymentSettings>; pkg?: Row } = {}) {
  const asaas = makeFakeAsaas()
  const clock = { now: new Date(NOW) }
  const tables: Record<string, Row[]> = {
    booking_payment_settings: [
      { account_id: ACC, asaas_env: 'sandbox', asaas_key_enc: 'enc', webhook_token_hash: hashToken(TOKEN), webhook_path_id: PATH_ID, version: 0, deposit_mode: 'none', hold_minutes: 30, ...over.settings },
    ],
    booking_packages: [{ id: PKG, account_id: ACC, name: '10 cortes', price_cents: 30000, active: true, on_page: true, ...over.pkg }],
    booking_client_packages: [],
    booking_asaas_customers: [],
    contacts: [{ id: CONTACT, account_id: ACC, name: 'Ana Souza', phone: '+5511987654321' }],
    accounts: [{ id: ACC, preferences: {} }],
    audit_log: [],
  }
  const rpcLog: string[] = []
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = []
  const rpc = (fn: string, args: Record<string, unknown>) => {
    rpcLog.push(fn)
    rpcCalls.push({ fn, args })
    const rows = tables.booking_client_packages
    if (fn === 'booking_package_create_pix') {
      const row = args.p_row as Row
      const st = tables.booking_payment_settings.find((s) => s.account_id === row.account_id)
      if (!st || st.version !== args.p_expected_version) return { data: null, error: { code: 'AG017', message: 'changed' } }
      const pkg = tables.booking_packages.find((p) => p.id === row.package_id && p.account_id === row.account_id && p.active && p.on_page)
      if (!pkg) return { data: null, error: { code: 'AG021', message: 'unavailable' } }
      if (pkg.price_cents !== row.price_cents) return { data: null, error: { code: 'AG017', message: 'price' } }
      if (rows.some((r) => r.status === 'pending' && r.contact_id === row.contact_id && r.package_id === row.package_id)) return { data: null, error: { code: '23505', message: 'dup' } }
      rows.push({ ...row, name: pkg.name, status: 'pending', last_checked_at: null })
      return { data: row, error: null }
    }
    if (fn === 'booking_package_mark_paid') {
      const r = rows.find((x) => x.id === args.p_id && x.account_id === args.p_account_id && x.status === 'pending')
      if (r) Object.assign(r, { status: 'active', paid_at: clock.now.toISOString() })
      return { data: !!r, error: null }
    }
    if (fn === 'booking_package_void_pending') {
      const r = rows.find((x) => x.id === args.p_id && x.account_id === args.p_account_id && x.status === 'pending')
      if (r) Object.assign(r, { status: 'cancelled', cancel_reason: args.p_actor_id ? args.p_reason : 'Pix não pago no prazo', cancelled_by: args.p_actor_id ?? null })
      return { data: !!r, error: null }
    }
    if (fn === 'booking_packages_to_settle') {
      return { data: rows.filter((r) => r.status === 'pending' && Date.parse(r.pay_expires_at as string) <= clock.now.getTime()).map((r) => ({ id: r.id, account_id: r.account_id, reason: 'expired' })), error: null }
    }
    if (fn === 'booking_package_cancel') {
      const r = rows.find((x) => x.id === args.p_id && x.account_id === args.p_account_id && ['pending', 'active'].includes(x.status as string))
      if (!r) return { data: null, error: { code: 'AG023', message: 'state' } }
      Object.assign(r, { status: 'cancelled', cancel_reason: args.p_reason, cancelled_by: args.p_actor_id })
      return { data: r, error: null }
    }
    return { data: null, error: { message: `no rpc ${fn}` } }
  }
  const fake = makeFakeDb(tables, { rpc: (fn, args) => rpc(fn, args) })
  const deps: DepositDeps = {
    client: () => asaas.api,
    event: async () => null,
    setStatus: async () => undefined,
    now: () => new Date(clock.now),
  }
  const settings = tables.booking_payment_settings[0] as unknown as PaymentSettings
  const pending = () => tables.booking_client_packages[0] as Row | undefined
  return { db: fake.db, tables, asaas, deps, clock, rpcLog, rpcCalls, settings, pending }
}
type World = ReturnType<typeof makeWorld>

const buy = (w: World, over: Partial<Parameters<typeof buyPackageWithPix>[2]> = {}) =>
  buyPackageWithPix(w.db, w.deps, { accountId: ACC, contactId: CONTACT, packageId: PKG, cpf: CPF, ...over })

describe('buying a package with Pix', () => {
  it('charges in the company Asaas with the pkg: reference, 30 minutes to pay, and saves it pending', async () => {
    const w = makeWorld()
    const r = await buy(w)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.package.status).toBe('pending')
    expect(r.package.price_cents).toBe(30000)
    expect(r.package.pix_payload).toContain('pay_1')
    expect(Date.parse(r.package.pay_expires_at as string) - NOW.getTime()).toBe(30 * 60_000)
    const charge = w.asaas.payments.get('pay_1')
    expect(charge).toMatchObject({ value: 300, status: 'PENDING', externalReference: packageReference(r.package.id) })
    expect(w.asaas.state.customerArgs[0]).toMatchObject({ cpfCnpj: CPF })
    // The CPF is sent to Asaas and never stored here.
    expect(JSON.stringify(w.tables)).not.toContain(CPF)
    expect(w.pending()).toMatchObject({ status: 'pending', contact_id: CONTACT, package_id: PKG })
  })

  it('the price comes from the catalog, never from the request', async () => {
    const w = makeWorld({ pkg: { price_cents: 4500 } })
    const r = await buy(w, { ...({ price_cents: 1 } as object) })
    expect(r.ok).toBe(true)
    expect(w.asaas.payments.get('pay_1')?.value).toBe(45)
  })

  it('refuses an invalid CPF before touching Asaas', async () => {
    const w = makeWorld()
    for (const cpf of ['', '123', '11111111111', 42, null]) {
      expect(await buy(w, { cpf })).toMatchObject({ ok: false, kind: 'cpf' })
    }
    expect(w.asaas.calls).toEqual([])
  })

  it('a package that is off, off the page or of another company is unavailable; so is a company without Asaas', async () => {
    for (const pkg of [{ active: false }, { on_page: false }, { account_id: OTHER_ACC }]) {
      const w = makeWorld({ pkg })
      expect(await buy(w)).toMatchObject({ ok: false, kind: 'unavailable' })
      expect(w.asaas.calls).toEqual([])
    }
    const w = makeWorld({ settings: { asaas_key_enc: null } })
    expect(await buy(w)).toMatchObject({ ok: false, kind: 'unavailable' })
  })

  it('asking again returns the Pix that is open (one charge), until it runs out', async () => {
    const w = makeWorld()
    const a = await buy(w)
    const b = await buy(w)
    expect(a.ok && b.ok && a.package.id === b.package.id).toBe(true)
    expect(w.asaas.state.payments).toBe(1)
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    // The expired one is not reused: the sweep cancels it, and a new charge is allowed only after that.
    w.tables.booking_client_packages[0].status = 'cancelled'
    const c = await buy(w)
    expect(c.ok && c.package.id !== (a.ok ? a.package.id : '')).toBe(true)
    expect(w.asaas.state.payments).toBe(2)
  })

  it('a failure after the charge deletes the charge and says why, without a secret', async () => {
    const w = makeWorld()
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    w.asaas.state.failQr = new TenantAsaasError('qr failed', 404, [])
    const r = await buy(w)
    expect(r).toMatchObject({ ok: false, kind: 'charge' })
    expect(w.asaas.calls).toContain('deletePayment:pay_1')
    expect(w.tables.booking_client_packages).toHaveLength(0)
    expect(JSON.stringify(err.mock.calls)).not.toContain('enc')
    err.mockRestore()
  })

  it('the Asaas connection changed while charging: the charge is deleted and the package is unavailable', async () => {
    const w = makeWorld()
    const original = w.deps.client
    w.deps.client = (s) => {
      const api = original(s)
      return {
        ...api,
        async getPixQrCode(id) {
          w.settings.version = 7
          w.tables.booking_payment_settings[0].version = 7
          return api.getPixQrCode(id)
        },
      }
    }
    const r = await buy(w)
    expect(r).toMatchObject({ ok: false, kind: 'unavailable' })
    expect(w.asaas.calls).toContain('deletePayment:pay_1')
    expect(w.tables.booking_client_packages).toHaveLength(0)
  })

  it('two requests racing keep ONE charge: the loser deletes only its own', async () => {
    const w = makeWorld()
    // Another request already saved a pending package for this client, but ours did not see it (read happened before).
    const first = await buy(w)
    expect(first.ok).toBe(true)
    const realFrom = w.db.from.bind(w.db)
    let hide = true
    w.db.from = (table: string) => {
      const b = realFrom(table)
      if (table === 'booking_client_packages' && hide) {
        // The first lookup ("is there an open Pix?") answers nothing, as if the other request had not saved yet.
        hide = false
        return { ...b, select: () => ({ eq: function f() { return this }, maybeSingle: async () => ({ data: null, error: null }) }) }
      }
      return b
    }
    const second = await buy(w)
    expect(second.ok && first.ok && second.package.id === first.package.id).toBe(true)
    expect(w.asaas.calls.filter((c) => c.startsWith('deletePayment')).length).toBe(1)
  })
})

describe('an expired Pix that is still pending (the sweep has not run)', () => {
  it('buying again voids it first (charge deleted) and makes a NEW charge: the customer is never stuck', async () => {
    const w = makeWorld()
    const old = await bought(w)
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    const again = await buy(w)
    expect(again.ok).toBe(true)
    if (!again.ok) return
    expect(again.package.id).not.toBe(old.id)
    expect(again.package.status).toBe('pending')
    expect(w.asaas.calls).toContain('deletePayment:pay_1')
    expect(w.tables.booking_client_packages.find((r) => r.id === old.id)?.status).toBe('cancelled')
    expect(w.asaas.state.payments).toBe(2)
  })

  it('if the old Pix was paid just in time, the customer gets the ACTIVE package and no second charge', async () => {
    const w = makeWorld()
    const old = await bought(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    const again = await buy(w)
    expect(again).toMatchObject({ ok: true, package: { id: old.id, status: 'active', pix_payload: null } })
    expect(w.asaas.state.payments).toBe(1)
  })

  it('a racing winner that already expired is never handed out as ok', async () => {
    const w = makeWorld()
    // Another request saved a Pix that expired; ours did not see it (the open-Pix lookup answered nothing).
    const first = await buy(w)
    expect(first.ok).toBe(true)
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    const realFrom = w.db.from.bind(w.db)
    let hide = true
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    w.db.from = (table: string) => {
      const b = realFrom(table)
      if (table === 'booking_client_packages' && hide) {
        hide = false
        return { ...b, select: () => ({ eq: function f() { return this }, maybeSingle: async () => ({ data: null, error: null }) }) }
      }
      return b
    }
    const second = await buy(w)
    err.mockRestore()
    expect(second.ok).toBe(false)
  })
})

describe('a charge that is already gone in Asaas', () => {
  it('the sweep cancels the package without trying to delete again (never stuck)', async () => {
    const w = makeWorld()
    await bought(w)
    w.asaas.payments.get('pay_1')!.deleted = true
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    expect(await sweepPackages(w.db, w.deps)).toMatchObject({ packages_expired: 1, package_errors: 0 })
    expect(w.asaas.calls.some((c) => c.startsWith('deletePayment'))).toBe(false)
    expect(w.pending()?.status).toBe('cancelled')
  })
  it('404 (the charge never existed here) is the same', async () => {
    const w = makeWorld()
    await bought(w)
    w.asaas.payments.delete('pay_1')
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    expect(await sweepPackages(w.db, w.deps)).toMatchObject({ packages_expired: 1 })
    expect(w.pending()?.status).toBe('cancelled')
  })
})

describe('reading the charge back (nothing in the webhook body is believed)', () => {
  const row = { id: PKG, asaas_payment_id: 'pay_1', asaas_customer_id: 'cus_1', price_cents: 30000 }
  const charge = { id: 'pay_1', customer: 'cus_1', value: 300, status: 'RECEIVED', externalReference: packageReference(PKG) }

  it('paid when id, customer, value and the pkg: reference all match', () => {
    expect(decidePackagePayment(row, charge)).toEqual({ kind: 'paid' })
    expect(decidePackagePayment(row, { ...charge, status: 'PENDING' })).toEqual({ kind: 'unpaid' })
    expect(decidePackagePayment(row, null)).toEqual({ kind: 'gone' })
  })
  it('any difference is a mismatch, never a payment', () => {
    expect(decidePackagePayment(row, { ...charge, value: 299.99 })).toEqual({ kind: 'mismatch', field: 'value' })
    expect(decidePackagePayment(row, { ...charge, customer: 'cus_2' })).toEqual({ kind: 'mismatch', field: 'customer' })
    expect(decidePackagePayment(row, { ...charge, id: 'pay_2' })).toEqual({ kind: 'mismatch', field: 'id' })
    expect(decidePackagePayment(row, { ...charge, externalReference: '00000000-0000-4000-8000-0000000000e1' })).toEqual({ kind: 'mismatch', field: 'reference' })
    expect(decidePackagePayment(row, { ...charge, externalReference: undefined })).toEqual({ kind: 'mismatch', field: 'reference' })
    expect(decidePackagePayment(row, { ...charge, externalReference: packageReference('00000000-0000-4000-8000-0000000000f2') })).toEqual({ kind: 'mismatch', field: 'reference' })
  })
})

async function bought(w: World) {
  const r = await buy(w)
  if (!r.ok) throw new Error('buy failed')
  return r.package
}

const webhook = (w: World, body: unknown, over: { token?: string | null; pathId?: string } = {}) =>
  handlePaymentWebhook(w.db, w.deps, {
    pathId: over.pathId ?? PATH_ID,
    headerToken: over.token === undefined ? TOKEN : over.token,
    body,
    otherPayments: packageWebhookHandler(w.db, w.deps),
  })

describe('the webhook for a package payment', () => {
  it('activates the package once, however many times Asaas repeats the notice', async () => {
    const w = makeWorld()
    await bought(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    const first = await webhook(w, { payment: { id: 'pay_1' } })
    expect(first).toEqual({ status: 200, body: { ok: true, action: 'paid' } })
    expect(w.pending()).toMatchObject({ status: 'active' })
    const second = await webhook(w, { payment: { id: 'pay_1' } })
    expect(second.body).toMatchObject({ ok: true })
    expect(w.rpcLog.filter((f) => f === 'booking_package_mark_paid')).toHaveLength(1)
  })

  it('the body only names the charge: a body that says "paid" for an unpaid charge changes nothing', async () => {
    const w = makeWorld()
    await bought(w)
    const out = await webhook(w, { event: 'PAYMENT_RECEIVED', payment: { id: 'pay_1', status: 'RECEIVED', value: 300, externalReference: packageReference(PKG) } })
    expect(out.body).toMatchObject({ action: 'unpaid' })
    expect(w.pending()).toMatchObject({ status: 'pending' })
    expect(w.rpcLog).not.toContain('booking_package_mark_paid')
  })

  it('a paid charge whose reference or value does not match is never activated', async () => {
    const w = makeWorld()
    await bought(w)
    const p = w.asaas.payments.get('pay_1')!
    p.status = 'RECEIVED'
    p.externalReference = '00000000-0000-4000-8000-0000000000e1' // looks like a DEPOSIT charge
    expect((await webhook(w, { payment: { id: 'pay_1' } })).body).toMatchObject({ action: 'mismatch' })
    p.externalReference = packageReference(PKG)
    p.value = 1
    expect((await webhook(w, { payment: { id: 'pay_1' } })).body).toMatchObject({ action: 'mismatch' })
    expect(w.pending()).toMatchObject({ status: 'pending' })
  })

  it('answers 401 without the company token and never looks at a charge of another company', async () => {
    const w = makeWorld()
    await bought(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    expect((await webhook(w, { payment: { id: 'pay_1' } }, { token: null })).status).toBe(401)
    expect((await webhook(w, { payment: { id: 'pay_1' } }, { token: 'b'.repeat(64) })).status).toBe(401)
    expect((await webhook(w, { payment: { id: 'pay_1' } }, { pathId: '9'.repeat(32) })).status).toBe(401)
    expect(w.pending()).toMatchObject({ status: 'pending' })
    // A package of ANOTHER account that happens to carry the same payment id is not touched by this account's token.
    w.tables.booking_client_packages[0].account_id = OTHER_ACC
    expect((await webhook(w, { payment: { id: 'pay_1' } })).body).toEqual({ ok: true, ignored: true })
  })

  it('an unknown charge is ignored with a 200 (Asaas pauses a queue that fails)', async () => {
    const w = makeWorld()
    expect(await webhook(w, { payment: { id: 'pay_404' } })).toEqual({ status: 200, body: { ok: true, ignored: true } })
  })
})

describe("the customer's own screen", () => {
  it('only the signed-in customer sees their package; others get nothing', async () => {
    const w = makeWorld()
    const pkg = await bought(w)
    expect(await ownPackageStatus(w.db, w.deps, { accountId: ACC, contactId: OTHER_CONTACT, id: pkg.id })).toBeNull()
    expect(await ownPackageStatus(w.db, w.deps, { accountId: OTHER_ACC, contactId: CONTACT, id: pkg.id })).toBeNull()
    const mine = await ownPackageStatus(w.db, w.deps, { accountId: ACC, contactId: CONTACT, id: pkg.id })
    expect(mine?.status).toBe('pending')
    expect(mine?.pix_payload).toBeTruthy()
  })

  it('reads Asaas at most every 8 s and flips to paid by itself; the Pix text is not sent once paid', async () => {
    const w = makeWorld()
    const pkg = await bought(w)
    const args = { accountId: ACC, contactId: CONTACT, id: pkg.id }
    await ownPackageStatus(w.db, w.deps, args)
    await ownPackageStatus(w.db, w.deps, args)
    expect(w.asaas.calls.filter((c) => c.startsWith('getPayment'))).toHaveLength(1)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    w.clock.now = new Date(NOW.getTime() + 9_000)
    const paid = await ownPackageStatus(w.db, w.deps, args)
    expect(paid).toMatchObject({ status: 'active', pix_payload: null, pix_qr: null })
    expect(pixScreenView(paid!)).toMatchObject({ status: 'paid', cents: 30000 })
  })

  it('shapes a cancelled one as expired for the Pix screen', () => {
    expect(pixScreenView({ id: 'x', status: 'cancelled', name: 'n', price_cents: 100, pay_expires_at: null, pix_payload: null, pix_qr: null }).status).toBe('expired')
  })
})

describe('the Pix that was not paid (sweep)', () => {
  it('after 30 minutes: the charge is deleted in Asaas, then the package is cancelled; nothing is activated', async () => {
    const w = makeWorld()
    await bought(w)
    expect(await sweepPackages(w.db, w.deps)).toMatchObject({ packages_expired: 0 })
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    expect(await sweepPackages(w.db, w.deps)).toEqual({ packages_expired: 1, packages_paid: 0, package_errors: 0 })
    expect(w.asaas.calls).toContain('deletePayment:pay_1')
    expect(w.asaas.payments.get('pay_1')?.deleted).toBe(true)
    expect(w.pending()).toMatchObject({ status: 'cancelled', cancel_reason: 'Pix não pago no prazo' })
    // Nothing left to do on the next tick.
    expect(await sweepPackages(w.db, w.deps)).toMatchObject({ packages_expired: 0, packages_paid: 0 })
  })

  it('a payment that landed just before the sweep wins (activated, charge not deleted)', async () => {
    const w = makeWorld()
    await bought(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    expect(await sweepPackages(w.db, w.deps)).toMatchObject({ packages_paid: 1, packages_expired: 0 })
    expect(w.pending()).toMatchObject({ status: 'active' })
    expect(w.asaas.calls.some((c) => c.startsWith('deletePayment'))).toBe(false)
  })

  it('Asaas refuses the delete because the customer paid a second ago: it becomes active', async () => {
    const w = makeWorld()
    await bought(w)
    w.asaas.state.deleteFailsAndPays = true
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    expect(await sweepPackages(w.db, w.deps)).toMatchObject({ packages_paid: 1 })
    expect(w.pending()).toMatchObject({ status: 'active' })
  })

  it('a failure is counted and retried by the next sweep (the row moves to the back of the queue)', async () => {
    const w = makeWorld()
    await bought(w)
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    const original = w.asaas.api.deletePayment
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    w.asaas.api.deletePayment = async () => {
      throw new TenantAsaasError('down', 503)
    }
    expect(await sweepPackages(w.db, w.deps)).toMatchObject({ package_errors: 1, packages_expired: 0 })
    expect(w.pending()).toMatchObject({ status: 'pending' })
    w.asaas.api.deletePayment = original
    expect(await sweepPackages(w.db, w.deps)).toMatchObject({ packages_expired: 1 })
    err.mockRestore()
  })
})

describe('cancelling a package (admin)', () => {
  const input = (id: string) => ({ accountId: ACC, actorId: 'admin-1', id, reason: 'Cliente desistiu' })

  it('an active package is cancelled in the database with the actor and the reason', async () => {
    const w = makeWorld()
    const pkg = await bought(w)
    Object.assign(w.pending()!, { status: 'active' })
    await cancelPackage(w.db, w.deps, input(pkg.id))
    expect(w.pending()).toMatchObject({ status: 'cancelled', cancel_reason: 'Cliente desistiu', cancelled_by: 'admin-1' })
    // No Asaas call: the money goes back outside (counter, or the Asaas panel).
    expect(w.asaas.calls.some((c) => c.startsWith('deletePayment') || c.startsWith('refundPayment'))).toBe(false)
  })

  it('a Pix still waiting is deleted in Asaas first', async () => {
    const w = makeWorld()
    const pkg = await bought(w)
    await cancelPackage(w.db, w.deps, input(pkg.id))
    expect(w.asaas.calls).toContain('deletePayment:pay_1')
    // The admin and the admin's reason are what stays on record (not the sweep's "Pix não pago no prazo").
    expect(w.pending()).toMatchObject({ status: 'cancelled', cancel_reason: 'Cliente desistiu', cancelled_by: 'admin-1' })
    expect(w.rpcCalls.find((c) => c.fn === 'booking_package_void_pending')?.args).toMatchObject({ p_actor_id: 'admin-1', p_reason: 'Cliente desistiu' })
  })

  it('the sweep voids WITHOUT an actor (nobody is blamed for an expired Pix)', async () => {
    const w = makeWorld()
    await bought(w)
    w.clock.now = new Date(NOW.getTime() + 31 * 60_000)
    await sweepPackages(w.db, w.deps)
    expect(w.rpcCalls.find((c) => c.fn === 'booking_package_void_pending')?.args).not.toHaveProperty('p_actor_id')
  })

  it('if the customer paid meanwhile it is cancelled as a paid package (the admin cancels the sessions)', async () => {
    const w = makeWorld()
    const pkg = await bought(w)
    w.asaas.payments.get('pay_1')!.status = 'RECEIVED'
    await cancelPackage(w.db, w.deps, input(pkg.id))
    expect(w.pending()).toMatchObject({ status: 'cancelled', cancel_reason: 'Cliente desistiu' })
    expect(w.rpcLog).toContain('booking_package_mark_paid')
  })

  it('a package of another company is a 404, and cancelling twice is refused', async () => {
    const w = makeWorld()
    const pkg = await bought(w)
    await expect(cancelPackage(w.db, w.deps, { ...input(pkg.id), accountId: OTHER_ACC })).rejects.toMatchObject({ status: 404 })
    await cancelPackage(w.db, w.deps, input(pkg.id))
    await expect(cancelPackage(w.db, w.deps, input(pkg.id))).rejects.toMatchObject({ status: 409 })
  })
})

describe('PackagePayRow shape', () => {
  it('the Pix screen never gets the Asaas ids', () => {
    const row = { id: 'p', account_id: ACC, contact_id: CONTACT, package_id: PKG, name: 'n', price_cents: 100, status: 'pending', asaas_payment_id: 'pay_1', asaas_customer_id: 'cus_1', pix_payload: '0002', pix_qr: 'QR', pay_expires_at: 'x', last_checked_at: null } as PackagePayRow
    const view = JSON.stringify(pixScreenView({ id: row.id, status: row.status, name: row.name, price_cents: row.price_cents, pay_expires_at: row.pay_expires_at, pix_payload: row.pix_payload, pix_qr: row.pix_qr }))
    expect(view).not.toContain('pay_1')
    expect(view).not.toContain('cus_1')
  })
})
