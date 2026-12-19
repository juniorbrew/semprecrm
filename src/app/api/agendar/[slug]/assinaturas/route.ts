// /api/agendar/[slug]/assinaturas — monthly subscriptions on the booking page (migration 121).
//
//   GET   the plans on sale (no ids of Asaas, no other customers) and, when the customer is signed in, THEIR OWN subscriptions:
//         the state, the next due date and this month's sessions.
//   POST  {plano, cpf}  subscribe with Pix: the subscription and the first Pix are made in the COMPANY's Asaas (the CPF goes only
//         there and is not kept); the month only counts after the payment. Needs the confirmed session; the contact comes from
//         the signed session, never from the body.

import type { NextRequest } from 'next/server'

import { defaultDeps } from '@/lib/booking-deposits/service'
import { pixScreenView } from '@/lib/booking-packages/payments'
import { errorResponse, json, limited, pageContext, readJson, requireOk, sessionOf, signedOut, UUID_RE } from '@/lib/booking-page/route'
import { sessionContactId } from '@/lib/booking-page/server'
import { subscribeWithPix } from '@/lib/booking-subscriptions/payments'
import { listMySubscriptions, publicPlans } from '@/lib/booking-subscriptions/service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ slug: string }> }

export async function GET(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const over = limited(request, slug, 'subscriptions', { limit: 60, windowMs: 60_000 })
  if (over) return over
  try {
    const ctx = await pageContext(slug)
    if (!('page' in ctx)) return ctx
    const plans = ctx.state === 'ok' ? await publicPlans(ctx.db, ctx.page.account_id) : []
    const session = sessionOf(request, ctx.page)
    const contactId = session ? await sessionContactId(ctx.db, session) : null
    const mine = contactId ? await listMySubscriptions(ctx.db, ctx.page.account_id, contactId) : []
    return json({ plans, mine })
  } catch (err) {
    return errorResponse(err)
  }
}

export async function POST(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  // Per IP, and per page (like confirmar / pacotes): each purchase makes a subscription in the company's Asaas.
  const over = limited(request, slug, 'subscription-buy', { limit: 10, windowMs: 10 * 60_000 }, { limit: 60, windowMs: 10 * 60_000 })
  if (over) return over
  const body = await readJson(request)
  if (body instanceof Response) return body
  const planId = typeof body.plano === 'string' ? body.plano : ''
  if (!UUID_RE.test(planId)) return json({ error: 'Pedido inválido.' }, 400)
  try {
    const ctx = await pageContext(slug)
    if (!('page' in ctx)) return ctx
    const blocked = requireOk(ctx)
    if (blocked) return blocked
    const session = sessionOf(request, ctx.page)
    if (!session) return signedOut()
    const contactId = await sessionContactId(ctx.db, session)
    if (!contactId) return signedOut()
    const res = await subscribeWithPix(ctx.db, defaultDeps(), { accountId: ctx.page.account_id, contactId, planId, cpf: body.cpf })
    if (res.ok) return json({ ok: true, id: res.subscription.id, pix: pixScreenView(res.subscription) })
    if (res.kind === 'cpf') return json({ error: res.message, reason: 'cpf' }, 400)
    return json({ error: res.message, reason: res.kind }, res.kind === 'charge' ? 422 : 409)
  } catch (err) {
    return errorResponse(err)
  }
}
