// GET /api/agendar/[slug] — the booking page's public data (migration 113):
// name, logo, services offered (price only when the business shows it),
// professionals offered, rules, whether this device is signed in.
// Never: account id, WhatsApp number, other customers, internal notes.

import type { NextRequest } from 'next/server'

import { coveredServiceIds } from '@/lib/booking-packages/service'
import { loadPublicPage, sessionContactId, sessionInfo } from '@/lib/booking-page/server'
import { errorResponse, json, limited, pageContext, sessionOf } from '@/lib/booking-page/route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const over = limited(request, slug, 'page', { limit: 60, windowMs: 60_000 })
  if (over) return over
  try {
    const ctx = await pageContext(slug)
    if (!('page' in ctx)) return ctx
    const page = await loadPublicPage(ctx.db, ctx.page, ctx.state)
    const raw = sessionOf(request, ctx.page)
    const session = await sessionInfo(ctx.db, raw)
    // Services a valid package covers: the customer pays no deposit for them (migration 120).
    const covered = raw && session ? await coveredServiceIds(ctx.db, ctx.page.account_id, await sessionContactId(ctx.db, raw)).catch(() => []) : []
    return json({ page, session, covered })
  } catch (err) {
    return errorResponse(err)
  }
}
