// ============================================================
// POST /api/contacts/[id]/booking-logout — signs the contact out of the
// booking page on every device (lost phone, shared tablet). Admin+.
//
// Ends the WhatsApp sessions of this contact and every e-mail / Google
// identity tied to it (lib/booking-page/server.ts revokeContactSessions).
// Allowed in read-only mode: it only takes access away.
// ============================================================

import { NextResponse } from 'next/server'

import { AUDIT_ACTIONS } from '@/lib/audit'
import { audit } from '@/lib/audit-server'
import { requireModule, requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { revokeContactSessions } from '@/lib/booking-page/server'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('admin')
    await requireModule(ctx, 'booking_page', { allowReadOnly: true })
    const limit = checkRateLimit(`admin:contact-booking-logout:${ctx.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const { id } = await params
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Invalid contact id' }, { status: 400 })

    // RLS-scoped read: a contact of another account is a 404.
    const { data: contact, error } = await ctx.supabase
      .from('contacts')
      .select('id')
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle()
    if (error) {
      console.error('[POST /api/contacts/:id/booking-logout] read failed:', error)
      return NextResponse.json({ error: 'Failed to load contact' }, { status: 500 })
    }
    if (!contact) return NextResponse.json({ error: 'Contact not found' }, { status: 404 })

    await revokeContactSessions(supabaseAdmin(), ctx.accountId, id)
    await audit({
      accountId: ctx.accountId,
      actorUserId: ctx.userId,
      action: AUDIT_ACTIONS.BOOKING_CONTACT_SIGNED_OUT,
      entityType: 'contact',
      entityId: id,
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
