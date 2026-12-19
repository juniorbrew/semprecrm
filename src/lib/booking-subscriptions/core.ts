// ============================================================
// Assinatura mensal (migration 121) — pure rules, safe for the browser (no I/O).
//
//   Each mensalidade paid becomes a "pacote do mês" (booking_client_packages, source = subscription) that is valid until the
//   end of the period, so everything the packages do (no deposit, the session used when the bill is closed, the commission on
//   the frozen session value) works unchanged. The money rules live here and in SQL; the server code only applies them.
//
//   decideSubscriptionPayment  what a charge read back from the company's Asaas means for OUR contract
//   subscriptionState          pending / active / late / ending / cancelled, computed on read
//   nextMonthDate              the day the Asaas subscription starts for a counter sale (end of period 1)
// ============================================================

import { z } from 'zod'

import { decidePayment, type AsaasPaymentView, type PaymentVerdict } from '@/lib/booking-deposits/core'
import { MAX_PACKAGE_ITEMS, MAX_ITEM_QTY, MIN_PACKAGE_CENTS, MAX_PACKAGE_CENTS, PACKAGE_PIX_MINUTES, cancelSchema, sellSchema } from '@/lib/booking-packages/core'

/** The first mensalidade of an online contract not paid within this time expires: the subscription and its charge are deleted. */
export const SUBSCRIPTION_PIX_MINUTES = PACKAGE_PIX_MINUTES
/** A cancel that Asaas does not confirm is retried by the sweep this many times, then it is only logged. */
export const CANCEL_MAX_ATTEMPTS = 24

const uuid = z.string().uuid()

export const planInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  price_cents: z.number().int().min(MIN_PACKAGE_CENTS).max(MAX_PACKAGE_CENTS),
  items: z
    .array(z.object({ service_id: uuid, qty: z.number().int().min(1).max(MAX_ITEM_QTY) }))
    .min(1)
    .max(MAX_PACKAGE_ITEMS)
    .refine((list) => new Set(list.map((i) => i.service_id)).size === list.length, { message: 'repeated service' }),
  on_page: z.boolean(),
  active: z.boolean(),
})
export type PlanInput = z.infer<typeof planInputSchema>
export const planPatchSchema = planInputSchema.partial()

/** Counter sale: the CPF is needed to create the customer in the company's Asaas (it is sent there and not kept). */
export const sellSubscriptionSchema = sellSchema.omit({ package_id: true }).extend({ plan_id: uuid, cpf: z.string().min(1).max(20) })
export type SellSubscriptionInput = z.infer<typeof sellSubscriptionSchema>

export const cancelSubscriptionSchema = cancelSchema

/** The charges of a subscription carry this reference, so a deposit or package charge is never mistaken for it. */
export const subscriptionReference = (subscriptionId: string) => `sub:${subscriptionId}`

/** `YYYY-MM-DD` one calendar month later, clamped to the end of a shorter month (Jan 31 -> Feb 28), like Postgres' `+ interval '1 month'`. */
export function nextMonthDate(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const first = new Date(Date.UTC(y, m, 1))
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  const day = Math.min(d, last)
  return `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

// ------------------------------------------------------------
// Reading a charge from the company's Asaas
// ------------------------------------------------------------

export type SubscriptionVerdict = PaymentVerdict | { kind: 'mismatch'; field: 'subscription' | 'reference' }

export interface SubscriptionIdentity {
  id: string
  asaas_subscription_id: string
  asaas_customer_id: string
  price_cents: number
}

/**
 * The charge id changes every month, so it is not compared: what binds a charge to our contract is the SUBSCRIPTION id Asaas
 * reports for it, the customer and the value (decidePayment). A reference, when Asaas echoes one, must be ours.
 */
export function decideSubscriptionPayment(row: SubscriptionIdentity, payment: AsaasPaymentView | null): SubscriptionVerdict {
  if (!payment) return { kind: 'gone' }
  if (payment.subscription !== row.asaas_subscription_id) return { kind: 'mismatch', field: 'subscription' }
  const verdict = decidePayment({ asaas_payment_id: payment.id, asaas_customer_id: row.asaas_customer_id, cents: row.price_cents }, payment)
  if (verdict.kind === 'mismatch') return verdict
  if (payment.externalReference !== undefined && payment.externalReference !== subscriptionReference(row.id)) return { kind: 'mismatch', field: 'reference' }
  return verdict
}

// ------------------------------------------------------------
// State, computed on read
// ------------------------------------------------------------

export type SubscriptionStatus = 'pending' | 'active' | 'cancel_pending' | 'cancelled'
export type SubscriptionState = 'pending' | 'active' | 'late' | 'ending' | 'cancelling' | 'cancelled'

export function subscriptionState(sub: { status: SubscriptionStatus; current_period_end: string | null }, now: Date): SubscriptionState {
  const running = !!sub.current_period_end && Date.parse(sub.current_period_end) > now.getTime()
  switch (sub.status) {
    case 'pending':
      return 'pending'
    case 'active':
      return running ? 'active' : 'late'
    case 'cancel_pending':
      // Asked to cancel, Asaas has not confirmed yet (the sweep keeps trying): still being charged there until it does.
      return 'cancelling'
    default:
      // Cancelled, but the month already paid keeps its sessions until it ends.
      return running ? 'ending' : 'cancelled'
  }
}

/** Postgres error codes of the subscription functions -> what to tell the person. */
export const SUBSCRIPTION_ERRORS: Record<string, { status: number; message: string }> = {
  '42501': { status: 403, message: 'Você não tem permissão para esta ação.' },
  AG015: { status: 400, message: 'Os valores não conferem. Revise o plano e as formas de pagamento.' },
  AG017: { status: 409, message: 'O pagamento online está indisponível no momento. Fale com a empresa.' },
  AG019: { status: 409, message: 'O caixa deste dia já foi conferido. Peça a um administrador para reabrir o dia.' },
  AG021: { status: 404, message: 'Assinatura ou cliente não encontrado, ou o plano não está disponível.' },
  AG023: { status: 409, message: 'A situação da assinatura mudou. Atualize a tela.' },
  '23505': { status: 409, message: 'Este cliente já tem uma assinatura deste plano.' },
}
