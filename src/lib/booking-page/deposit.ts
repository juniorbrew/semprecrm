// ============================================================
// Booking with a deposit (migration 117): the one place that ties the part 1 booking to the Pix charge.
//
//   1. the deposit for the chosen service is worked out from the COMPANY's settings (never from the request); a client
//      with a valid package for that service pays none, while sessions left exceed their other open bookings of it
//   2. when there is one, the CPF is checked BEFORE anything is reserved (Asaas requires it for Pix; it is
//      sent to the company's Asaas and never stored here)
//   3. the slot is booked as in part 1 (status scheduled, the block is held)
//   4. the Pix charge is created in the company's Asaas; if that fails the appointment is cancelled on the
//      spot, so nothing stays reserved without its deposit
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { loadTimezone } from '@/lib/agenda/data'
import { isValidCpf, normalizeTaxId } from '@/lib/br/documents'
import { defaultDeps, chargeDeposit, quoteDeposit, type DepositDeps, type DepositView } from '@/lib/booking-deposits/service'
import { coveredServiceIds } from '@/lib/booking-packages/service'
import type { CalendarEvent } from '@/types'

import { bookForClient, sessionContactId, type BookingPageRow, type BookResult } from './server'
import type { BookingSession } from './core'

export type DepositBookResult =
  | { ok: true; appointment: CalendarEvent; deposit: DepositView | null }
  | { ok: false; kind: 'book'; result: Extract<BookResult, { ok: false }> }
  | { ok: false; kind: 'cpf'; message: string }
  | { ok: false; kind: 'deposit'; message: string }

export async function bookWithDeposit(
  db: SupabaseClient,
  page: BookingPageRow,
  session: BookingSession,
  input: {
    serviceId: string
    resourceId: string | null
    startsAt: string
    idempotencyKey: string
    details?: { name: string; phone: string } | null
    cpf: unknown
  },
  deps: DepositDeps = defaultDeps(),
): Promise<DepositBookResult> {
  // A client whose valid package covers this service pays no deposit (migration 120). If the check itself fails, the
  // safe answer is the normal deposit.
  const covered = await coveredServiceIds(db, page.account_id, await sessionContactId(db, session)).then((l) => l.includes(input.serviceId), () => false)
  const quote = covered ? null : await quoteDeposit(db, page.account_id, input.serviceId)
  let cpf = ''
  if (quote) {
    cpf = typeof input.cpf === 'string' ? normalizeTaxId(input.cpf.slice(0, 20)) : ''
    if (!isValidCpf(cpf)) return { ok: false, kind: 'cpf', message: 'Informe um CPF válido para pagar o sinal.' }
  }

  const res = await bookForClient(db, page, session, {
    serviceId: input.serviceId,
    resourceId: input.resourceId,
    startsAt: input.startsAt,
    idempotencyKey: input.idempotencyKey,
    details: input.details ?? null,
  })
  if (!res.ok) return { ok: false, kind: 'book', result: res }
  if (!quote) return { ok: true, appointment: res.appointment, deposit: null }

  const contactId = res.appointment.contact_id
  if (!contactId) {
    await deps.setStatus(db, page.account_id, res.appointment.id, 'cancelled').catch((e: unknown) =>
      console.error('[booking-deposits] CANCEL-AFTER-FAILED-CHARGE failed, the sweep will retry:', e instanceof Error ? e.name : 'error'),
    )
    return { ok: false, kind: 'deposit', message: 'Não foi possível gerar o Pix agora. Tente novamente em instantes.' }
  }
  const charge = await chargeDeposit(db, deps, {
    accountId: page.account_id,
    eventId: res.appointment.id,
    contactId,
    cents: quote.cents,
    settings: quote.settings,
    serviceName: quote.serviceName,
    cpf,
    timezone: await loadTimezone(db, page.account_id),
  })
  if (!charge.ok) return { ok: false, kind: 'deposit', message: charge.message }
  return { ok: true, appointment: res.appointment, deposit: charge.deposit }
}
