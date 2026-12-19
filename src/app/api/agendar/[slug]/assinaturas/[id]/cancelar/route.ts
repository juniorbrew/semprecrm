// POST /api/agendar/[slug]/assinaturas/[id]/cancelar — the signed-in customer cancels his OWN subscription (migration 121). The
// contact comes from the signed session, never from the body. The subscription is cancelled in the company's Asaas (no more
// charges); the month already paid keeps its sessions until it ends. It works even when the company's account is read-only: the
// customer must always be able to stop being charged.

import type { NextRequest } from 'next/server'

import { defaultDeps } from '@/lib/booking-deposits/service'
import { errorResponse, json, limited, pageContext, readJson, sessionOf, signedOut, UUID_RE } from '@/lib/booking-page/route'
import { sessionContactId } from '@/lib/booking-page/server'
import { cancelSubscription } from '@/lib/booking-subscriptions/payments'
import { SubscriptionError } from '@/lib/booking-subscriptions/service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest, { params }: { params: Promise<{ slug: string; id: string }> }) {
  const { slug, id } = await params
  const over = limited(request, slug, 'subscription-cancel', { limit: 10, windowMs: 10 * 60_000 })
  if (over) return over
  const body = await readJson(request)
  if (body instanceof Response) return body
  if (!UUID_RE.test(id)) return json({ error: 'Assinatura não encontrada.' }, 404)
  try {
    const ctx = await pageContext(slug)
    if (!('page' in ctx)) return ctx
    const session = sessionOf(request, ctx.page)
    if (!session) return signedOut()
    const contactId = await sessionContactId(ctx.db, session)
    if (!contactId) return signedOut()
    const state = await cancelSubscription(ctx.db, defaultDeps(), { accountId: ctx.page.account_id, id, contactId })
    return json({ ok: true, state })
  } catch (err) {
    if (err instanceof SubscriptionError) return json({ error: err.message }, err.status)
    return errorResponse(err)
  }
}
