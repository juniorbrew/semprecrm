// ============================================================
// Pacotes de sessões, Pix online (migration 120) — the company's OWN Asaas, same rules as the deposit (part 2):
//
//   * the charge carries externalReference `pkg:<client package id>`; a charge read back from Asaas must match our row on id,
//     customer, value AND that reference before anything changes. Nothing in a webhook body is believed: the body only says
//     WHICH charge to look at, and the account comes from the webhook token.
//   * every state change is ONE conditional UPDATE inside a database function (pending -> active, pending -> cancelled), so
//     a replayed webhook, the customer's poll and the one-minute sweep can all run and the package is activated once.
//   * a Pix not paid in PACKAGE_PIX_MINUTES expires: the charge is read first (a payment that landed wins), then deleted in
//     the company's Asaas, then the package is cancelled. A failed attempt is retried by the next sweep.
// The company's key is decrypted only inside the deposits client factory and never leaves it.
// ============================================================

import { randomUUID } from 'node:crypto'

import type { SupabaseClient } from '@supabase/supabase-js'

import { loadTimezone } from '@/lib/agenda/data'
import { todayIn } from '@/lib/agenda/ui'
import { isValidCpf, normalizeTaxId } from '@/lib/br/documents'
import { describeDepositFailure } from '@/lib/booking-deposits/asaas'
import { decidePayment, type PaymentVerdict } from '@/lib/booking-deposits/core'
import {
  CHECK_GAP_MS,
  ensureCustomer,
  loadSettings,
  settingsFor,
  type DepositDeps,
  type PaymentSettings,
  type Reconciled,
} from '@/lib/booking-deposits/service'
import type { TenantAsaas } from '@/lib/booking-deposits/asaas'

import { PACKAGE_PIX_MINUTES, packageReference } from './core'
import { cancelActive, PackageError } from './service'

type Db = SupabaseClient

export interface PackagePayRow {
  id: string
  account_id: string
  contact_id: string | null
  package_id: string | null
  name: string
  price_cents: number
  status: 'pending' | 'active' | 'cancelled'
  asaas_payment_id: string | null
  asaas_customer_id: string | null
  pix_payload: string | null
  pix_qr: string | null
  pay_expires_at: string | null
  last_checked_at: string | null
}
const PAY_COLUMNS =
  'id, account_id, contact_id, package_id, name, price_cents, status, asaas_payment_id, asaas_customer_id, pix_payload, pix_qr, pay_expires_at, last_checked_at'

const fail = (what: string, err: { code?: string } | null): never => {
  throw new Error(`${what} failed: ${err?.code ?? 'unknown'}`)
}

// ------------------------------------------------------------
// Reading the charge
// ------------------------------------------------------------

export type PackageVerdict = PaymentVerdict | { kind: 'mismatch'; field: 'reference' }

/** decidePayment (id, customer, value) plus the `pkg:<id>` reference. */
export function decidePackagePayment(row: Pick<PackagePayRow, 'id' | 'asaas_payment_id' | 'asaas_customer_id' | 'price_cents'>, payment: Awaited<ReturnType<TenantAsaas['getPayment']>>): PackageVerdict {
  const verdict = decidePayment(
    { asaas_payment_id: row.asaas_payment_id ?? '', asaas_customer_id: row.asaas_customer_id ?? '', cents: row.price_cents },
    payment,
  )
  if (payment && verdict.kind !== 'mismatch' && payment.externalReference !== packageReference(row.id)) return { kind: 'mismatch', field: 'reference' }
  return verdict
}

async function readVerdict(api: TenantAsaas, row: PackagePayRow): Promise<PackageVerdict> {
  if (!row.asaas_payment_id) return { kind: 'gone' }
  return decidePackagePayment(row, await api.getPayment(row.asaas_payment_id))
}

async function packageRowById(db: Db, id: string): Promise<PackagePayRow | null> {
  const res = await db.from('booking_client_packages').select(PAY_COLUMNS).eq('id', id).maybeSingle()
  if (res.error) fail('package read', res.error)
  return (res.data as PackagePayRow | null) ?? null
}

// ------------------------------------------------------------
// State changes (each one conditional, so it happens once)
// ------------------------------------------------------------

async function markPaid(db: Db, row: PackagePayRow): Promise<boolean> {
  const res = await db.rpc('booking_package_mark_paid', { p_account_id: row.account_id, p_id: row.id })
  if (res.error) fail('package paid', res.error)
  return res.data === true
}

async function voidPending(db: Db, row: PackagePayRow, by?: { actorId: string; reason: string }): Promise<boolean> {
  const res = await db.rpc('booking_package_void_pending', {
    p_account_id: row.account_id,
    p_id: row.id,
    // Only when an admin cancels: who and why stay on record (the sweep has no actor).
    ...(by ? { p_actor_id: by.actorId, p_reason: by.reason } : {}),
  })
  if (res.error) fail('package void', res.error)
  return res.data === true
}

/** A failed attempt moves the row to the back of the sweep queue (updated_at) so it cannot block the others. */
async function touch(db: Db, id: string): Promise<void> {
  await db.from('booking_client_packages').update({ updated_at: new Date().toISOString() }).eq('id', id)
}

/**
 * Re-reads the charge from the company's own Asaas and applies what it says. The only door the webhook, the customer's
 * poll and the sweep use. A refund or a deleted charge of an ACTIVE package changes nothing here: the company cancels
 * the package itself (the money goes back outside).
 */
export async function reconcilePackage(db: Db, deps: DepositDeps, row: PackagePayRow): Promise<Reconciled> {
  if (row.status !== 'pending') return 'none'
  const api = deps.client(await settingsFor(db, row.account_id))
  const verdict = await readVerdict(api, row)
  switch (verdict.kind) {
    case 'mismatch':
      console.error('[booking-packages] charge does not match the package:', verdict.field, row.id)
      return 'mismatch'
    case 'paid':
      return (await markPaid(db, row)) ? 'paid' : 'none'
    case 'gone':
      return 'gone'
    case 'refunded':
    case 'refunding':
      return 'none'
    default:
      return 'unpaid'
  }
}

/** Pending Pix that will not be paid: delete the charge, then cancel. A payment that landed meanwhile wins. */
export async function voidPackage(
  db: Db,
  deps: DepositDeps,
  row: PackagePayRow,
  by?: { actorId: string; reason: string },
): Promise<'voided' | 'paid' | 'skipped'> {
  const api = deps.client(await settingsFor(db, row.account_id))
  const before = await readVerdict(api, row)
  if (before.kind === 'mismatch') {
    console.error('[booking-packages] charge does not match the package:', before.field, row.id)
    return 'skipped'
  }
  if (before.kind === 'paid') return (await markPaid(db, row)) ? 'paid' : 'skipped'
  // The charge is already gone in Asaas (404 / deleted): nothing to delete, cancel the package so nothing stays stuck.
  if (row.asaas_payment_id && before.kind !== 'gone') {
    try {
      await api.deletePayment(row.asaas_payment_id)
    } catch (err) {
      const after = await readVerdict(api, row).catch(() => null)
      if (after?.kind === 'paid') return (await markPaid(db, row)) ? 'paid' : 'skipped'
      throw err
    }
  }
  return (await voidPending(db, row, by)) ? 'voided' : 'skipped'
}

/**
 * Admin cancels a package. A Pix still waiting is voided in Asaas first (if the customer paid meanwhile it becomes active
 * and is cancelled like any paid package). An active one is cancelled in the database (admin only, reason recorded).
 */
export async function cancelPackage(
  db: Db,
  deps: DepositDeps,
  input: { accountId: string; actorId: string; id: string; reason: string },
): Promise<void> {
  const row = await packageRowById(db, input.id)
  if (!row || row.account_id !== input.accountId) throw new PackageError('Pacote não encontrado.', 404)
  if (row.status === 'pending') {
    const r = await voidPackage(db, deps, row, { actorId: input.actorId, reason: input.reason })
    if (r === 'voided') return
    if (r === 'skipped') throw new PackageError('A situação do pacote mudou. Atualize a tela.', 409)
  }
  await cancelActive(db, input)
}

// ------------------------------------------------------------
// The sweep (every tick, next to the deposit sweep)
// ------------------------------------------------------------

export interface PackageSweepResult {
  packages_expired: number
  packages_paid: number
  package_errors: number
}

export async function sweepPackages(db: Db, deps: DepositDeps, limit = 50, budgetMs = 15_000): Promise<PackageSweepResult> {
  const started = Date.now()
  const out: PackageSweepResult = { packages_expired: 0, packages_paid: 0, package_errors: 0 }
  const list = await db.rpc('booking_packages_to_settle', { p_limit: limit })
  if (list.error) fail('package sweep list', list.error)
  for (const item of (list.data ?? []) as { id: string; account_id: string }[]) {
    if (Date.now() - started > budgetMs) break
    try {
      const row = await packageRowById(db, item.id)
      if (!row || row.account_id !== item.account_id || row.status !== 'pending') continue
      const r = await voidPackage(db, deps, row)
      if (r === 'voided') out.packages_expired += 1
      else if (r === 'paid') out.packages_paid += 1
      else await touch(db, row.id)
    } catch (err) {
      out.package_errors += 1
      console.error('[booking-packages] sweep failed:', err instanceof Error ? err.name : 'error')
      await touch(db, item.id).catch(() => undefined)
    }
  }
  return out
}

// ------------------------------------------------------------
// The webhook (through handlePaymentWebhook's otherPayments)
// ------------------------------------------------------------

/** The account is the one the webhook TOKEN identified; the payment id only says which of its charges to read again. */
export function packageWebhookHandler(db: Db, deps: DepositDeps) {
  return async (accountId: string, paymentId: string): Promise<Reconciled | 'unknown'> => {
    const res = await db.from('booking_client_packages').select(PAY_COLUMNS).eq('account_id', accountId).eq('asaas_payment_id', paymentId).maybeSingle()
    if (res.error) fail('package lookup', res.error)
    if (!res.data) return 'unknown'
    return reconcilePackage(db, deps, res.data as PackagePayRow)
  }
}

// ------------------------------------------------------------
// What the customer is shown
// ------------------------------------------------------------

export interface PackagePixView {
  id: string
  status: 'pending' | 'active' | 'cancelled'
  name: string
  price_cents: number
  pay_expires_at: string | null
  /** Only while pending: what the customer needs to pay. */
  pix_payload: string | null
  pix_qr: string | null
}

export function packagePixView(row: PackagePayRow): PackagePixView {
  const pending = row.status === 'pending'
  return {
    id: row.id,
    status: row.status,
    name: row.name,
    price_cents: row.price_cents,
    pay_expires_at: row.pay_expires_at,
    pix_payload: pending ? row.pix_payload : null,
    pix_qr: pending ? row.pix_qr : null,
  }
}

/**
 * The shape the Pix screen already understands (the deposit's): pending / paid / expired, the value, the time limit and, while
 * pending, the Pix text. A package that became active is "paid"; one that was cancelled (the time ran out) is "expired".
 */
export function pixScreenView(v: PackagePixView): { status: 'pending' | 'paid' | 'expired'; cents: number; expires_at: string; pix_payload: string | null; pix_qr: string | null } {
  return {
    status: v.status === 'pending' ? 'pending' : v.status === 'active' ? 'paid' : 'expired',
    cents: v.price_cents,
    expires_at: v.pay_expires_at ?? new Date(0).toISOString(),
    pix_payload: v.pix_payload,
    pix_qr: v.pix_qr,
  }
}

/** At most one read of Asaas per package every 8 s from the customer's screen (compare-and-swap on last_checked_at). */
async function claimCheck(db: Db, row: PackagePayRow, now: Date): Promise<boolean> {
  if (row.last_checked_at && now.getTime() - Date.parse(row.last_checked_at) < CHECK_GAP_MS) return false
  const q = db.from('booking_client_packages').update({ last_checked_at: now.toISOString() }).eq('id', row.id).eq('status', 'pending')
  const res = await (row.last_checked_at ? q.eq('last_checked_at', row.last_checked_at) : q.is('last_checked_at', null)).select('id').maybeSingle()
  if (res.error) fail('package update', res.error)
  return !!res.data
}

/** The customer's own package (contact from the session), for the Pix screen. While pending the charge is read again. */
export async function ownPackageStatus(db: Db, deps: DepositDeps, input: { accountId: string; contactId: string; id: string }): Promise<PackagePixView | null> {
  let row = await packageRowById(db, input.id)
  if (!row || row.account_id !== input.accountId || row.contact_id !== input.contactId) return null
  if (row.status === 'pending' && (await claimCheck(db, row, deps.now()))) {
    try {
      await reconcilePackage(db, deps, row)
    } catch (err) {
      console.error('[agendar] package check failed:', err instanceof Error ? err.name : 'error')
    }
    row = (await packageRowById(db, input.id)) ?? row
  }
  return packagePixView(row)
}

// ------------------------------------------------------------
// Buying with Pix
// ------------------------------------------------------------

export type BuyResult =
  | { ok: true; package: PackagePixView }
  | { ok: false; kind: 'cpf' | 'unavailable' | 'charge'; message: string }

class SaveError extends Error {
  constructor(readonly code: string | null) {
    super(`package save failed: ${code ?? 'unknown'}`)
  }
}

const UNAVAILABLE = 'A compra online deste pacote está indisponível no momento. Fale com a empresa.'

/**
 * Creates the Pix charge for a package the customer chose. The name, the price and the items come from the catalog (never
 * the request); the CPF goes only to the company's Asaas. Asking again for the same package returns the Pix that is open;
 * two calls racing keep ONE charge (the loser deletes only its own).
 */
export async function buyPackageWithPix(
  db: Db,
  deps: DepositDeps,
  input: { accountId: string; contactId: string; packageId: string; cpf: unknown },
): Promise<BuyResult> {
  const cpf = typeof input.cpf === 'string' ? normalizeTaxId(input.cpf.slice(0, 20)) : ''
  if (!isValidCpf(cpf)) return { ok: false, kind: 'cpf', message: 'Informe um CPF válido para pagar o pacote.' }

  const found = await db
    .from('booking_packages')
    .select('id, name, price_cents')
    .eq('account_id', input.accountId)
    .eq('id', input.packageId)
    .eq('active', true)
    .eq('on_page', true)
    .maybeSingle()
  if (found.error) fail('package read', found.error)
  const pkg = found.data as { id: string; name: string; price_cents: number } | null
  const settings: PaymentSettings | null = pkg ? await loadSettings(db, input.accountId) : null
  if (!pkg || !settings?.asaas_key_enc) return { ok: false, kind: 'unavailable', message: UNAVAILABLE }

  // The Pix already open for this customer and package is the answer (the customer clicked twice).
  const open = await db
    .from('booking_client_packages')
    .select(PAY_COLUMNS)
    .eq('account_id', input.accountId)
    .eq('contact_id', input.contactId)
    .eq('package_id', pkg.id)
    .eq('status', 'pending')
    .maybeSingle()
  if (open.error) fail('package read', open.error)
  const openRow = open.data as PackagePayRow | null
  if (openRow) {
    if (openRow.pay_expires_at && Date.parse(openRow.pay_expires_at) > deps.now().getTime()) return { ok: true, package: packagePixView(openRow) }
    // An expired Pix still pending (the sweep has not got to it): void it now, or it would block this purchase.
    const voided = await voidPackage(db, deps, openRow)
    if (voided === 'skipped') return { ok: false, kind: 'unavailable', message: UNAVAILABLE }
    if (voided === 'paid') {
      // It was paid just in time: the package is active, there is nothing to buy again.
      const fresh = await packageRowById(db, openRow.id)
      return { ok: true, package: packagePixView(fresh ?? { ...openRow, status: 'active' }) }
    }
  }

  const api = deps.client(settings)
  const now = deps.now()
  const id = randomUUID()
  let paymentId: string | null = null
  let stage: 'customer' | 'charge' | 'qr' = 'customer'
  try {
    const customer = await ensureCustomer(db, api, input.accountId, input.contactId, cpf)
    stage = 'charge'
    const expiresAt = new Date(now.getTime() + PACKAGE_PIX_MINUTES * 60_000)
    const payment = await api.createPixPayment({
      customer,
      value: pkg.price_cents / 100,
      // The day the Pix ENDS in the company's timezone: one that crosses midnight must not be due "yesterday".
      dueDate: todayIn(await loadTimezone(db, input.accountId), expiresAt),
      description: `Pacote - ${pkg.name}`.slice(0, 200),
      externalReference: packageReference(id),
    })
    paymentId = payment.id
    stage = 'qr'
    const qr = await api.getPixQrCode(payment.id)
    const row = {
      id,
      account_id: input.accountId,
      contact_id: input.contactId,
      package_id: pkg.id,
      price_cents: pkg.price_cents,
      asaas_payment_id: payment.id,
      asaas_customer_id: customer,
      pix_payload: qr.payload,
      pix_qr: qr.encodedImage,
      pay_expires_at: expiresAt.toISOString(),
    }
    // Saved only if the company's Asaas connection is still the one this charge was made on and the price did not change.
    const saved = await db.rpc('booking_package_create_pix', { p_row: row, p_expected_version: settings.version })
    if (saved.error) throw new SaveError(saved.error.code ?? null)
    return {
      ok: true,
      package: packagePixView({
        ...row,
        name: pkg.name,
        status: 'pending',
        last_checked_at: null,
      }),
    }
  } catch (err) {
    if (paymentId) await api.deletePayment(paymentId).catch((e: unknown) => console.error('[booking-packages] charge not deleted:', e instanceof Error ? e.name : 'error'))
    if (err instanceof SaveError && err.code === '23505') {
      // A parallel request created the Pix for the same package: keep theirs.
      const winner = await db
        .from('booking_client_packages')
        .select(PAY_COLUMNS)
        .eq('account_id', input.accountId)
        .eq('contact_id', input.contactId)
        .eq('package_id', pkg.id)
        .eq('status', 'pending')
        .maybeSingle()
      const w = winner.data as PackagePayRow | null
      // Only a Pix that can still be paid is a winner: an expired one is never handed out as ok.
      if (w && w.pay_expires_at && Date.parse(w.pay_expires_at) > deps.now().getTime()) return { ok: true, package: packagePixView(w) }
    }
    console.error('[booking-packages] charge failed at', stage, err instanceof Error ? err.name : 'error')
    if (err instanceof SaveError && (err.code === 'AG017' || err.code === 'AG021')) return { ok: false, kind: 'unavailable', message: UNAVAILABLE }
    const why = describeDepositFailure(err, stage)
    return {
      ok: false,
      kind: 'charge',
      message: why.pixKey ? 'A empresa ainda não tem uma chave Pix cadastrada no Asaas, então não consegue receber o pagamento. Avise a empresa.' : why.message,
    }
  }
}
