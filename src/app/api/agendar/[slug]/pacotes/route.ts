// /api/agendar/[slug]/pacotes — session packages on the booking page (migration 120).
//
//   GET   the packages on sale (no ids of Asaas, no other customers) and, when the customer is signed in, THEIR OWN
//         packages: what is left of each and until when it is valid.
//   POST  {pacote, cpf}  buy with Pix: the Pix charge is made in the COMPANY's Asaas (the CPF goes only there and is not
//         kept); the package only starts to count after the payment. Needs the confirmed session; the contact comes from
//         the signed session, never from the body.

import type { NextRequest } from 'next/server'

import { defaultDeps } from '@/lib/booking-deposits/service'
import { errorResponse, json, limited, pageContext, readJson, requireOk, sessionOf, signedOut, UUID_RE } from '@/lib/booking-page/route'
import { sessionContactId } from '@/lib/booking-page/server'
import { buyPackageWithPix, pixScreenView } from '@/lib/booking-packages/payments'
import { listMyPackages, publicCatalog } from '@/lib/booking-packages/service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ slug: string }> }

export async function GET(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const over = limited(request, slug, 'packages', { limit: 60, windowMs: 60_000 })
  if (over) return over
  try {
    const ctx = await pageContext(slug)
    if (!('page' in ctx)) return ctx
    const packages = ctx.state === 'ok' ? await publicCatalog(ctx.db, ctx.page.account_id) : []
    const session = sessionOf(request, ctx.page)
    const contactId = session ? await sessionContactId(ctx.db, session) : null
    const mine = contactId ? await listMyPackages(ctx.db, ctx.page.account_id, contactId) : []
    return json({ packages, mine })
  } catch (err) {
    return errorResponse(err)
  }
}

export async function POST(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  // Per IP, and per page (like confirmar / e-mail): each purchase makes a charge in the company's Asaas.
  const over = limited(request, slug, 'package-buy', { limit: 10, windowMs: 10 * 60_000 }, { limit: 60, windowMs: 10 * 60_000 })
  if (over) return over
  const body = await readJson(request)
  if (body instanceof Response) return body
  const packageId = typeof body.pacote === 'string' ? body.pacote : ''
  if (!UUID_RE.test(packageId)) return json({ error: 'Pedido inválido.' }, 400)
  try {
    const ctx = await pageContext(slug)
    if (!('page' in ctx)) return ctx
    const blocked = requireOk(ctx)
    if (blocked) return blocked
    const session = sessionOf(request, ctx.page)
    if (!session) return signedOut()
    const contactId = await sessionContactId(ctx.db, session)
    if (!contactId) return signedOut()
    const res = await buyPackageWithPix(ctx.db, defaultDeps(), { accountId: ctx.page.account_id, contactId, packageId, cpf: body.cpf })
    if (res.ok) return json({ ok: true, id: res.package.id, pix: pixScreenView(res.package) })
    if (res.kind === 'cpf') return json({ error: res.message, reason: 'cpf' }, 400)
    return json({ error: res.message, reason: res.kind }, res.kind === 'unavailable' ? 409 : 422)
  } catch (err) {
    return errorResponse(err)
  }
}
