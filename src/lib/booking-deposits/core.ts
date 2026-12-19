// ============================================================
// Sinal por Pix (migration 117) — pure rules, no I/O.
//
//   depositCents      how much the customer pays to hold the slot
//   outcome on cancel what happens to a deposit (refund / keep / void)
//   decidePayment     what a charge re-read from the company's Asaas means for OUR deposit
//   webhook token     random, stored only as a SHA-256, compared in constant time
//
// The money rules are decided here and nowhere else; the server code only applies them.
// ============================================================

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const DEPOSIT_MODES = ['none', 'fixed', 'percent'] as const
export type DepositMode = (typeof DEPOSIT_MODES)[number]

export const DEPOSIT_STATUSES = ['pending', 'paid', 'refunded', 'kept', 'expired', 'refund_failed'] as const
export type DepositStatus = (typeof DEPOSIT_STATUSES)[number]

/** Deposits under R$ 1,00 are not worth a charge (also the floor of the settings). */
export const MIN_DEPOSIT_CENTS = 100
export const MAX_DEPOSIT_CENTS = 10_000_000
export const HOLD_MIN = 10
export const HOLD_MAX = 120
export const DEFAULT_HOLD_MINUTES = 30

export interface DepositRules {
  deposit_mode: DepositMode
  deposit_fixed_cents: number | null
  deposit_percent: number | null
}

/**
 * The deposit for a service, in cents; 0 = no deposit.
 *   fixed    the fixed value, never more than the price when there is one
 *   percent  % of the price, rounded to the cent; a service without a price has no deposit
 * A result under R$ 1,00 is no deposit.
 */
export function depositCents(rules: DepositRules, priceCents: number | null | undefined): number {
  const price = typeof priceCents === 'number' && Number.isFinite(priceCents) && priceCents > 0 ? Math.round(priceCents) : null
  let cents = 0
  if (rules.deposit_mode === 'fixed' && rules.deposit_fixed_cents) {
    cents = price === null ? rules.deposit_fixed_cents : Math.min(rules.deposit_fixed_cents, price)
  } else if (rules.deposit_mode === 'percent' && rules.deposit_percent && price !== null) {
    cents = Math.round((price * rules.deposit_percent) / 100)
  }
  return cents >= MIN_DEPOSIT_CENTS && cents <= MAX_DEPOSIT_CENTS ? cents : 0
}

// ------------------------------------------------------------
// Cancelling
// ------------------------------------------------------------

/** Whether a cancel at `now` is inside the customer's change window (`change_limit_hours` before the start). */
export function withinChangeWindow(startsAt: string, now: Date, changeLimitHours: number): boolean {
  return Date.parse(startsAt) - now.getTime() >= changeLimitHours * 3_600_000
}

export type CancelActor = 'client' | 'company'
export type CancelOutcome = 'refund' | 'keep' | 'void' | 'none'

/**
 * What happens to the deposit when the appointment is cancelled:
 *   pending  the charge is deleted (nothing was paid)
 *   paid     company cancels: always back. Customer cancels inside the window: back; outside: the company keeps it.
 *   others   nothing (already settled)
 */
export function outcomeOnCancel(status: DepositStatus, actor: CancelActor, withinWindow: boolean): CancelOutcome {
  if (status === 'pending') return 'void'
  if (status !== 'paid') return 'none'
  return actor === 'company' || withinWindow ? 'refund' : 'keep'
}

// ------------------------------------------------------------
// Reading a charge from the company's Asaas
// ------------------------------------------------------------

/** What we read of an Asaas payment (the rest is ignored). */
export interface AsaasPaymentView {
  id: string
  customer?: string | null
  value: number
  status: string
  deleted?: boolean
  /** What we put in the charge when we made it (package charges say `pkg:<id>`); absent when Asaas does not echo it. */
  externalReference?: string
  /** The Asaas subscription that made this charge (migration 121); absent for a one-off charge. */
  subscription?: string
  /** The day the charge is due, `YYYY-MM-DD` (subscriptions: the month it pays for). */
  dueDate?: string
  /** A refund in the charge's refunds list not finished or cancelled yet (e.g. waiting for the company to authorize it). */
  refundInProgress?: boolean
}

/** Pix is RECEIVED; CONFIRMED is the card name for it. RECEIVED_IN_CASH is the company marking it by hand: not our Pix. */
export const PAID_STATUSES: ReadonlySet<string> = new Set(['RECEIVED', 'CONFIRMED'])
export const REFUNDING_STATUSES: ReadonlySet<string> = new Set(['REFUND_REQUESTED', 'REFUND_IN_PROGRESS'])

export interface DepositIdentity {
  asaas_payment_id: string
  asaas_customer_id: string
  cents: number
}

export type PaymentVerdict =
  | { kind: 'mismatch'; field: 'id' | 'customer' | 'value' }
  | { kind: 'gone' }
  | { kind: 'paid' }
  | { kind: 'refunded' }
  | { kind: 'refunding' }
  | { kind: 'unpaid' }

/**
 * Id, customer and value must match what WE stored before anything is believed.
 * A deleted charge answers 200 with `deleted: true` and may still say PENDING: it is gone, not unpaid.
 * `null` is a 404 (never existed here).
 */
export function decidePayment(dep: DepositIdentity, payment: AsaasPaymentView | null): PaymentVerdict {
  if (!payment) return { kind: 'gone' }
  if (payment.id !== dep.asaas_payment_id) return { kind: 'mismatch', field: 'id' }
  if (payment.customer !== dep.asaas_customer_id) return { kind: 'mismatch', field: 'customer' }
  if (typeof payment.value !== 'number' || Math.round(payment.value * 100) !== dep.cents) return { kind: 'mismatch', field: 'value' }
  if (payment.deleted) return { kind: 'gone' }
  // A refund asked for but not done keeps the charge RECEIVED: it is refunding, never "paid, ask again".
  if (PAID_STATUSES.has(payment.status)) return payment.refundInProgress ? { kind: 'refunding' } : { kind: 'paid' }
  if (payment.status === 'REFUNDED') return { kind: 'refunded' }
  if (REFUNDING_STATUSES.has(payment.status)) return { kind: 'refunding' }
  return { kind: 'unpaid' }
}

// ------------------------------------------------------------
// Webhook token
// ------------------------------------------------------------

export const TOKEN_RE = /^[0-9a-f]{64}$/
/** The per-account address id of the webhook URL: random, public in logs, NOT a secret. */
export const PATH_ID_RE = /^[0-9a-f]{32}$/

export function newWebhookPathId(): string {
  return randomBytes(16).toString('hex')
}

export function newWebhookToken(): string {
  return randomBytes(32).toString('hex')
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Constant-time check of a presented token against the stored hash. */
export function tokenMatchesHash(presented: string | null | undefined, storedHash: string | null | undefined): boolean {
  if (typeof presented !== 'string' || typeof storedHash !== 'string' || !TOKEN_RE.test(presented) || !TOKEN_RE.test(storedHash)) return false
  const a = Buffer.from(hashToken(presented), 'hex')
  const b = Buffer.from(storedHash, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

// ------------------------------------------------------------
// Settings form
// ------------------------------------------------------------

export function validateDepositSettings(input: {
  deposit_mode: unknown
  deposit_fixed_cents: unknown
  deposit_percent: unknown
  hold_minutes: unknown
}): { ok: true; value: DepositRules & { hold_minutes: number } } | { ok: false; message: string } {
  const mode = input.deposit_mode
  if (!DEPOSIT_MODES.includes(mode as DepositMode)) return { ok: false, message: 'Tipo de sinal inválido.' }
  const hold = input.hold_minutes
  if (typeof hold !== 'number' || !Number.isInteger(hold) || hold < HOLD_MIN || hold > HOLD_MAX) {
    return { ok: false, message: `O prazo para pagar fica entre ${HOLD_MIN} e ${HOLD_MAX} minutos.` }
  }
  const fixed = input.deposit_fixed_cents
  const percent = input.deposit_percent
  if (mode === 'fixed') {
    if (typeof fixed !== 'number' || !Number.isInteger(fixed) || fixed < MIN_DEPOSIT_CENTS || fixed > MAX_DEPOSIT_CENTS) {
      return { ok: false, message: 'O valor fixo do sinal vai de R$ 1,00 a R$ 100.000,00.' }
    }
  }
  if (mode === 'percent') {
    if (typeof percent !== 'number' || !Number.isInteger(percent) || percent < 1 || percent > 100) {
      return { ok: false, message: 'A porcentagem do sinal vai de 1 a 100.' }
    }
  }
  return {
    ok: true,
    value: {
      deposit_mode: mode as DepositMode,
      deposit_fixed_cents: mode === 'fixed' ? (fixed as number) : null,
      deposit_percent: mode === 'percent' ? (percent as number) : null,
      hold_minutes: hold,
    },
  }
}

/** Digits of a typed CPF (11) or CNPJ (14), or null. Format only; the check digits are verified by the caller. */
export function digitsOnly(input: unknown): string {
  return typeof input === 'string' ? input.replace(/\D/g, '') : ''
}

export { brl } from './money'
