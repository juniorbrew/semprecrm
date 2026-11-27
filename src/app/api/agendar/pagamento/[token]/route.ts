// read-only: allowed (webhook of the company's own Asaas: money that already arrived must be recorded even when the account is read-only)
// ============================================================
// POST /api/agendar/pagamento/[token] — payment notices (webhook) from a COMPANY's own Asaas (migration 117).
//
// Trust: the token in the path identifies the account (found by its SHA-256, compared in constant time) and
// the `asaas-access-token` header must carry the same token. Even then the body only says WHICH charge to
// look at: the charge is read again from that company's Asaas and must match our deposit (id, customer,
// value) before anything changes. Repeated deliveries are harmless (every change is a conditional update).
//
// Asaas pauses the whole queue after repeated failures, so a notice that would fail the same way every time
// (unknown charge, mismatch) answers 200; only a transient failure answers 500 to be delivered again.
// The route answers the same 401 for a wrong and a missing token, and never echoes the body.
// ============================================================

import { NextResponse, type NextRequest } from 'next/server'

import { defaultDeps, handlePaymentWebhook } from '@/lib/booking-deposits/service'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { getClientIp, rateLimitIpKey } from '@/lib/request-ip'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  // Asaas delivers from a few shared addresses, so the budget is generous; it only blunts token guessing.
  const limit = checkRateLimit(`agendar:pay:ip:${rateLimitIpKey(getClientIp(request))}`, { limit: 300, windowMs: 60_000 })
  if (!limit.success) return rateLimitResponse(limit)

  const { token } = await params
  const raw = await request.text()
  if (raw.length > 64 * 1024) return NextResponse.json({ error: 'too large' }, { status: 413, headers: NO_STORE })
  let body: unknown = null
  try {
    body = raw ? JSON.parse(raw) : null
  } catch {
    body = null
  }
  const out = await handlePaymentWebhook(supabaseAdmin(), defaultDeps(), {
    urlToken: token,
    headerToken: request.headers.get('asaas-access-token'),
    body,
  })
  return NextResponse.json(out.body, { status: out.status, headers: NO_STORE })
}
