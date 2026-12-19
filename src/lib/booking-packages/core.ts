// ============================================================
// Pacotes de sessões (migration 120) — pure rules, safe for the browser (no I/O).
//
//   sessionValues   what one session of each item is worth (the base of the commission): the package price split by
//                   (service price x quantity), divided by the quantity, in cents rounded DOWN. The database computes the
//                   same thing when the package is sold (booking_package_session_values) and freezes it on the item;
//                   this copy only lets the catalog screen show the number before saving.
//   packageState    pending / active / expired / exhausted / cancelled, computed on read (expires_at < now()).
//   schemas         what the staff routes accept.
// The money rules live here and in SQL; the server code only applies them.
// ============================================================

import { z } from 'zod'

import { MAX_LINE_CENTS, PAYMENT_METHODS } from '@/lib/booking-deposits/closing-math'

export const MAX_PACKAGE_ITEMS = 10
export const MAX_ITEM_QTY = 100
export const MIN_PACKAGE_CENTS = 100
export const MAX_PACKAGE_CENTS = 10_000_000
/** A Pix package not paid within this time expires and its charge is deleted. */
export const PACKAGE_PIX_MINUTES = 30

const uuid = z.string().uuid()

export const packageInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  price_cents: z.number().int().min(MIN_PACKAGE_CENTS).max(MAX_PACKAGE_CENTS),
  validity_days: z.number().int().min(1).max(3650).nullable(),
  items: z
    .array(z.object({ service_id: uuid, qty: z.number().int().min(1).max(MAX_ITEM_QTY) }))
    .min(1)
    .max(MAX_PACKAGE_ITEMS)
    .refine((list) => new Set(list.map((i) => i.service_id)).size === list.length, { message: 'repeated service' }),
  on_page: z.boolean(),
  active: z.boolean(),
})
export type PackageInput = z.infer<typeof packageInputSchema>

export const packagePatchSchema = packageInputSchema.partial()

export const sellSchema = z.object({
  contact_id: uuid,
  package_id: uuid,
  payments: z
    .array(z.object({ method: z.enum(PAYMENT_METHODS), cents: z.number().int().min(1).max(MAX_LINE_CENTS) }))
    .min(1)
    .max(8),
})
export type SellInput = z.infer<typeof sellSchema>

export const cancelSchema = z.object({ reason: z.string().trim().min(1).max(200) })

/**
 * floor(price x servicePrice / sum(servicePrice x qty)). A service without a price counts as 0; when NO service has a
 * price the package is split equally per session: floor(price / sum(qty)). Mirrors booking_package_session_values (SQL).
 */
export function sessionValues(priceCents: number, items: { qty: number; servicePriceCents: number | null }[]): number[] {
  const weight = items.reduce((sum, i) => sum + (i.servicePriceCents ?? 0) * i.qty, 0)
  if (weight > 0) return items.map((i) => Math.floor((priceCents * (i.servicePriceCents ?? 0)) / weight))
  const sessions = items.reduce((sum, i) => sum + i.qty, 0)
  return items.map(() => (sessions > 0 ? Math.floor(priceCents / sessions) : 0))
}

export type PackageState = 'pending' | 'active' | 'expired' | 'exhausted' | 'cancelled'

export interface PackageStateInput {
  status: 'pending' | 'active' | 'cancelled'
  expires_at: string | null
}

/** pending and cancelled are stored; expired and exhausted are worked out here, never by a job. */
export function packageState(pkg: PackageStateInput, items: { qty: number; used: number }[], now: Date): PackageState {
  if (pkg.status !== 'active') return pkg.status
  if (pkg.expires_at && Date.parse(pkg.expires_at) <= now.getTime()) return 'expired'
  if (items.length > 0 && items.every((i) => i.used >= i.qty)) return 'exhausted'
  return 'active'
}

/** The Asaas charge of a package carries this reference, so a deposit charge (reference = appointment id) is never mistaken for it. */
export const packageReference = (clientPackageId: string) => `pkg:${clientPackageId}`

/** Postgres error codes of the package functions -> what to tell the person. */
export const PACKAGE_ERRORS: Record<string, { status: number; message: string }> = {
  '42501': { status: 403, message: 'Você não tem permissão para esta ação.' },
  AG015: { status: 400, message: 'Os valores não conferem. Revise o pacote e as formas de pagamento.' },
  AG017: { status: 409, message: 'O pagamento online está indisponível no momento. Fale com a empresa.' },
  AG019: { status: 409, message: 'O caixa deste dia já foi conferido. Peça a um administrador para reabrir o dia.' },
  AG021: { status: 404, message: 'Pacote ou cliente não encontrado, ou o pacote não está disponível.' },
  AG022: { status: 409, message: 'Este pacote não tem mais sessões.' },
  AG023: { status: 409, message: 'A situação do pacote mudou. Atualize a tela.' },
}
