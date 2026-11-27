// GET /api/agendar/[slug]/sinal/[id] — the deposit of one of the signed-in customer's own appointments:
// {status, cents, expires_at, pix_payload?, pix_qr?, appointment}. While pending, the charge is read again
// from the company's Asaas, so the Pix screen flips to "Confirmado" even when the webhook is late.
// Only the session's own appointment; anything else is a 404.

import type { NextRequest } from 'next/server'

import { clientDepositStatus } from '@/lib/booking-page/server'
import { errorResponse, json, limited, pageContext, sessionOf, signedOut, UUID_RE } from '@/lib/booking-page/route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string; id: string }> }) {
  const { slug, id } = await params
  const over = limited(request, slug, 'sinal', { limit: 90, windowMs: 60_000 })
  if (over) return over
  if (!UUID_RE.test(id)) return json({ error: 'Agendamento não encontrado.' }, 404)
  try {
    const ctx = await pageContext(slug)
    if (!('page' in ctx)) return ctx
    const session = sessionOf(request, ctx.page)
    if (!session) return signedOut()
    const found = await clientDepositStatus(ctx.db, ctx.page, session, id)
    if (!found) return json({ error: 'Agendamento não encontrado.' }, 404)
    return json({ ...found.deposit, appointment: found.appointment })
  } catch (err) {
    return errorResponse(err)
  }
}
