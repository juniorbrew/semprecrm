// Pacotes de sessões (migration 120) — small pure helpers the screens share (browser-safe, testable).

import { brl } from '@/lib/booking-deposits/money'

import type { PackageState } from './core'

type T = (key: string) => string

export function packageStatusLabel(state: PackageState, t: T): string {
  switch (state) {
    case 'active':
      return t('Active')
    case 'pending':
      return t('Waiting for payment')
    case 'expired':
      return t('Expired')
    case 'exhausted':
      return t('Used up')
    default:
      return t('Cancelled')
  }
}

/** "Corte: restam 7 de 10" */
export function sessionLine(service: string, qty: number, used: number, t: T): string {
  return t('{service}: {left} of {qty} left').replace('{service}', service).replace('{left}', String(qty - used)).replace('{qty}', String(qty))
}

/**
 * The first thing wrong with a counter sale's payment lines, or null when the database will take them.
 * `payCents` is null for a field that is not money (never turned into 0). They must add up to the price.
 */
export function checkSale(priceCents: number, payCents: (number | null)[], t: T): string | null {
  if (payCents.length === 0 || payCents.some((c) => c === null || c <= 0)) return t('Fix the amounts marked in red.')
  const paid = payCents.reduce<number>((sum, c) => sum + (c ?? 0), 0)
  if (paid < priceCents) return `${t('Still to split')}: ${brl(priceCents - paid)}`
  if (paid > priceCents) return `${t('Over the total by')}: ${brl(paid - priceCents)}`
  return null
}

/** "Pacote: 10 cortes, Corte 3 de 10, vale até 15/03" (the line in the appointment). `date` is already formatted, or null. */
export function packageLine(p: { package_name: string; qty: number; used: number }, service: string, date: string | null, t: T): string {
  const base = t('Package: {name}, {service} {n} of {qty}').replace('{name}', p.package_name).replace('{service}', service).replace('{n}', String(p.used + 1)).replace('{qty}', String(p.qty))
  return date ? `${base}${t(', valid until {date}').replace('{date}', date)}` : base
}
