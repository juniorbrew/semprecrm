// GET /api/agendar/[slug]/pacotes/[id] — the state of one of the signed-in customer's own packages, for the Pix screen:
// {status: pending|paid|expired, cents, expires_at, pix_payload?, pix_qr?, name} (the same shape as the deposit's Pix screen). While pending, the charge is read again from the company's
// Asaas (at most every 8 s), so the screen flips to "pago" even when the webhook is late. Only the session's own package;
// anything else is a 404.

import type { NextRequest } from 'next/server'

import { defaultDeps } from '@/lib/booking-deposits/service'
import { errorResponse, json, limited, pageContext, sessionOf, signedOut, UUID_RE } from '@/lib/booking-page/route'
import { sessionContactId } from '@/lib/booking-page/server'
import { ownPackageStatus, pixScreenView } from '@/lib/booking-packages/payments'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string; id: string }> }) {
  const { slug, id } = await params
  const over = limited(request, slug, 'package-pay', { limit: 30, windowMs: 60_000 })
  if (over) return over
  if (!UUID_RE.test(id)) return json({ error: 'Pacote não encontrado.' }, 404)
  try {
    const ctx = await pageContext(slug)
    if (!('page' in ctx)) return ctx
    const session = sessionOf(request, ctx.page)
    if (!session) return signedOut()
    const contactId = await sessionContactId(ctx.db, session)
    if (!contactId) return signedOut()
    const found = await ownPackageStatus(ctx.db, defaultDeps(), { accountId: ctx.page.account_id, contactId, id })
    if (!found) return json({ error: 'Pacote não encontrado.' }, 404)
    return json({ ...pixScreenView(found), name: found.name })
  } catch (err) {
    return errorResponse(err)
  }
}
