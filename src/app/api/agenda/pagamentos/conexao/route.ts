// /api/agenda/pagamentos/conexao — connect / disconnect the company's own Asaas (migration 117).
//
//   POST    {env: 'production' | 'sandbox', key}: checks the key with Asaas, creates the payment notice
//           (webhook) in the company's Asaas and saves the key ENCRYPTED. The key is never returned,
//           logged or written to the audit trail. Admin.
//   DELETE  removes the notice, wipes the key and turns the deposit off. Admin.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { requireModule } from '@/lib/auth/account';
import { agendaContext, agendaErrorResponse, agendaWriter, parseBody } from '@/lib/agenda/route';
import { AUDIT_ACTIONS } from '@/lib/audit';
import { audit } from '@/lib/audit-server';
import { connectAsaas, defaultConnectDeps, disconnectAsaas } from '@/lib/booking-deposits/connect';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

const connectSchema = z.object({ env: z.enum(['production', 'sandbox']), key: z.string().min(1).max(400) });

export async function POST(request: Request) {
  try {
    const ctx = await agendaContext('admin', true);
    await requireModule(ctx, 'booking_page');
    // Each try is a call to Asaas: a few per account is plenty.
    const limit = checkRateLimit(`agenda:asaas-connect:${ctx.accountId}`, { limit: 10, windowMs: 10 * 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const body = await parseBody(request, connectSchema);
    const email = (await ctx.supabase.auth.getUser()).data.user?.email ?? null;
    if (!email) return NextResponse.json({ error: 'Não foi possível identificar seu e-mail.' }, { status: 400 });
    const out = await connectAsaas(agendaWriter(), defaultConnectDeps(), {
      accountId: ctx.accountId,
      env: body.env,
      key: body.key.trim(),
      siteUrl: process.env.NEXT_PUBLIC_SITE_URL ?? null,
      notifyEmail: email,
    });
    if (!out.ok) return NextResponse.json({ error: out.message }, { status: out.status });
    await audit({
      accountId: ctx.accountId,
      actorUserId: ctx.userId,
      action: AUDIT_ACTIONS.BOOKING_PAYMENTS_CONNECTED,
      entityType: 'booking_payments',
      metadata: { env: body.env },
    });
    return NextResponse.json({ ok: true, env: body.env });
  } catch (err) {
    return agendaErrorResponse(err);
  }
}

export async function DELETE() {
  try {
    const ctx = await agendaContext('admin', true);
    await requireModule(ctx, 'booking_page');
    const out = await disconnectAsaas(agendaWriter(), defaultConnectDeps(), ctx.accountId);
    if (!out.ok) return NextResponse.json({ error: out.message }, { status: out.status });
    await audit({
      accountId: ctx.accountId,
      actorUserId: ctx.userId,
      action: AUDIT_ACTIONS.BOOKING_PAYMENTS_DISCONNECTED,
      entityType: 'booking_payments',
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return agendaErrorResponse(err);
  }
}
