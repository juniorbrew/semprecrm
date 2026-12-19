// read-only: allowed (webhook of the company's own Asaas: money that already arrived must be recorded even when the account is read-only)
// ============================================================
// POST /api/agendar/pagamento/[id] — payment notices (webhook) from a COMPANY's own Asaas (migration 117).
//
// Trust: the id in the path is only an ADDRESS (random, per account; it shows up in proxy logs). The secret is the
// `asaas-access-token` header, compared as SHA-256 in constant time against the account's stored hash. Even then the body only says WHICH charge to
// look at: the charge is read again from that company's Asaas and must match our deposit (id, customer,
// value) before anything changes. Repeated deliveries are harmless (every change is a conditional update).
//
// Asaas pauses the whole queue after repeated failures, so a notice that would fail the same way every time
// (unknown charge, mismatch) answers 200; only a transient failure answers 500 to be delivered again.
// The route answers the same 401 for a wrong and a missing token, and never echoes the body.
// ============================================================

import { NextResponse, type NextRequest } from 'next/server'

import { defaultDeps, handlePaymentWebhook } from '@/lib/booking-deposits/service'
import { packageWebhookHandler } from '@/lib/booking-packages/payments'
import { subscriptionWebhookHandler } from '@/lib/booking-subscriptions/payments'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { getClientIp, rateLimitIpKey } from '@/lib/request-ip'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // Asaas delivers from a few shared addresses, so the budget is generous; it only blunts token guessing.
  const limit = checkRateLimit(`agendar:pay:ip:${rateLimitIpKey(getClientIp(request))}`, { limit: 300, windowMs: 60_000 })
  if (!limit.success) return rateLimitResponse(limit)

  const { id } = await params
  const raw = await request.text()
  if (raw.length > 64 * 1024) return NextResponse.json({ error: 'too large' }, { status: 413, headers: NO_STORE })
  let body: unknown = null
  try {
    body = raw ? JSON.parse(raw) : null
  } catch {
    body = null
  }
  const db = supabaseAdmin()
  const deps = defaultDeps()
  const out = await handlePaymentWebhook(db, deps, {
    pathId: id,
    headerToken: request.headers.get('asaas-access-token'),
    body,
    // A charge that is not a deposit may be a session package (migration 120) or one month of a subscription (migration 121):
    // same rules, their own tables. The package lookup is by charge id; a subscription charge is new every month, so it is read
    // from the company's Asaas and found by the subscription id Asaas reports.
    otherPayments: async (accountId, paymentId) => {
      const pkg = await packageWebhookHandler(db, deps)(accountId, paymentId)
      return pkg === 'unknown' ? subscriptionWebhookHandler(db, deps)(accountId, paymentId) : pkg
    },
  })
  return NextResponse.json(out.body, { status: out.status, headers: NO_STORE })
}
