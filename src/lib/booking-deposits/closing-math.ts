// ============================================================
// Fechar conta (migration 117) — the pure rules, safe for the browser: the screen and the server show the
// same numbers the database will accept. total = items - discount - deposit; the payments add up to it.
// ============================================================

import { z } from 'zod'

import { brl } from './money'

export const PAYMENT_METHODS = ['cash', 'card', 'pix', 'other'] as const
export type PaymentMethod = (typeof PAYMENT_METHODS)[number]

export const MAX_ITEMS = 30
export const MAX_PAYMENTS = 8
/** One line: up to R$ 99.999,99 (7 digits in cents), same as the SQL check. */
export const MAX_LINE_CENTS = 9_999_999

const cents = z.number().int().min(0).max(MAX_LINE_CENTS)

export const closingSchema = z.object({
  items: z
    .array(z.object({ label: z.string().trim().min(1).max(80), cents, /** The line the package session pays (R$ 0); the database requires it when a session is used. */ package: z.boolean().optional() }))
    .min(1)
    .max(MAX_ITEMS),
  discount_cents: z.number().int().min(0).max(MAX_LINE_CENTS * MAX_ITEMS),
  payments: z
    .array(z.object({ method: z.enum(PAYMENT_METHODS), cents: z.number().int().min(1).max(MAX_LINE_CENTS) }))
    .max(MAX_PAYMENTS),
  /** Package sessions used in this bill (migration 120): at most one, the appointment has one service. */
  package_item_ids: z.array(z.string().uuid()).max(1).optional(),
})
export type ClosingInput = z.infer<typeof closingSchema>

/**
 * A money field typed by a person: "80", "80,50", "R$ 1.234,56". Anything else (letters, two commas, a minus) is
 * null = INVALID, never zero: a typo must not silently become a free item. Empty is the caller's choice.
 */
export function parseMoneyStrict(input: string): number | null {
  const t = input.replace(/^\s*R\$\s*/i, '').trim()
  let normal: string | null = null
  if (/^\d+([.,]\d{1,2})?$/.test(t)) normal = t.replace(',', '.')
  else if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(t)) normal = t.replace(/\./g, '').replace(',', '.')
  if (normal === null) return null
  const cents = Math.round(Number(normal) * 100)
  return Number.isFinite(cents) && cents >= 0 && cents <= MAX_LINE_CENTS ? cents : null
}

export interface ClosingTotals {
  subtotal_cents: number
  discount_cents: number
  deposit_cents: number
  total_cents: number
  paid_cents: number
  /** What is still to be paid across the methods (0 when the payment lines add up). */
  missing_cents: number
}

const sum = (lines: { cents: number }[]) => lines.reduce((a, l) => a + l.cents, 0)

export function closingTotals(input: Pick<ClosingInput, 'items' | 'discount_cents' | 'payments'>, depositCents: number): ClosingTotals {
  const subtotal = sum(input.items)
  const total = subtotal - input.discount_cents - depositCents
  const paid = sum(input.payments)
  return {
    subtotal_cents: subtotal,
    discount_cents: input.discount_cents,
    deposit_cents: depositCents,
    total_cents: total,
    paid_cents: paid,
    missing_cents: total - paid,
  }
}

/** An attendant (agent) may discount at most this share of the items; admin and owner have no cap. */
export const AGENT_DISCOUNT_LIMIT_PCT = 20

export function discountLimitFor(role: string): number | null {
  return role === 'agent' ? AGENT_DISCOUNT_LIMIT_PCT : null
}

/** The first thing wrong with a bill, in Portuguese, or null when the database will take it. */
export function checkClosing(input: ClosingInput, depositCents: number, maxDiscountPct: number | null = null): string | null {
  const t = closingTotals(input, depositCents)
  if (maxDiscountPct != null && input.discount_cents * 100 > t.subtotal_cents * maxDiscountPct) {
    return `O desconto passa de ${maxDiscountPct}% do total dos itens. Peça a um administrador.`
  }
  if (t.total_cents < 0) {
    return depositCents > 0 && t.subtotal_cents - input.discount_cents >= 0
      ? `O sinal pago (${brl(depositCents)}) é maior que o total. Some os itens que faltam.`
      : 'O desconto é maior que o total dos itens.'
  }
  if (t.missing_cents > 0) return `Faltam ${brl(t.missing_cents)} nas formas de pagamento.`
  if (t.missing_cents < 0) return `As formas de pagamento passam do total em ${brl(-t.missing_cents)}.`
  return null
}
