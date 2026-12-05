// /api/agenda/appointments/[id]/fechar — close the bill of an appointment (migration 117).
//
//   GET   what the dialog needs: the service price, the deposit (value and situation, never the Pix text),
//         the open closing if there is one, and whether this person may reopen it.
//   POST  {items, discount_cents, payments}: closes it. The deposit is taken off by the server; the database
//         function checks the role (agent+ of THIS account) and every sum again, and marks the
//         appointment completed. This money is received at the counter, not through Asaas.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AgendaError } from '@/lib/agenda/errors';
import { agendaContext, agendaErrorResponse, agendaWriter, parseBody } from '@/lib/agenda/route';
import { closeAppointment, ClosingError, closingSchema, discountLimitFor, openClosing, paidDepositCents } from '@/lib/booking-deposits/closing';
import { hasMinRole } from '@/lib/auth/roles';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

function closingErrorResponse(err: unknown): NextResponse {
  if (err instanceof ClosingError) return NextResponse.json({ error: err.message, code: 'closing' }, { status: err.status });
  return agendaErrorResponse(err);
}

export async function GET(_request: Request, { params }: Ctx) {
  try {
    const ctx = await agendaContext('agent', false);
    const id = (await params).id;
    if (!z.string().uuid().safeParse(id).success) throw new AgendaError('not_found');
    const ev = await ctx.supabase
      .from('calendar_events')
      .select('id, status, service_id')
      .eq('account_id', ctx.accountId)
      .eq('id', id)
      .not('service_id', 'is', null)
      .maybeSingle();
    if (ev.error) throw new AgendaError('internal');
    const event = ev.data as { id: string; status: string; service_id: string } | null;
    if (!event) throw new AgendaError('not_found');
    const [svc, dep, closing] = await Promise.all([
      ctx.supabase.from('agenda_services').select('name, price_cents').eq('account_id', ctx.accountId).eq('id', event.service_id).maybeSingle(),
      ctx.supabase.from('booking_deposits').select('cents, status, expires_at').eq('account_id', ctx.accountId).eq('event_id', id).maybeSingle(),
      openClosing(agendaWriter(), ctx.accountId, id),
    ]);
    if (svc.error || dep.error) throw new AgendaError('internal');
    const service = svc.data as { name: string; price_cents: number | null } | null;
    const deposit = dep.data as { cents: number; status: string; expires_at: string } | null;
    return NextResponse.json({
      status: event.status,
      service: service ? { name: service.name, price_cents: service.price_cents } : null,
      // Picked field by field: the Pix text and the Asaas ids are never part of this answer.
      deposit: deposit ? { cents: deposit.cents, status: deposit.status, expires_at: deposit.expires_at } : null,
      closing,
      // The same rule as the database function: open, or already marked completed by hand, and no open closing.
      can_close: ['scheduled', 'confirmed', 'completed'].includes(event.status) && !closing,
      discount_limit_pct: discountLimitFor(ctx.role),
      can_reopen: !!closing && hasMinRole(ctx.role, 'admin'),
    });
  } catch (err) {
    return closingErrorResponse(err);
  }
}

export async function POST(request: Request, { params }: Ctx) {
  try {
    const ctx = await agendaContext('agent', true);
    const id = (await params).id;
    if (!z.string().uuid().safeParse(id).success) throw new AgendaError('not_found');
    const body = await parseBody(request, closingSchema);
    const closing = await closeAppointment(agendaWriter(), { accountId: ctx.accountId, eventId: id, actorId: ctx.userId, body, maxDiscountPct: discountLimitFor(ctx.role) });
    const deposit = await paidDepositCents(agendaWriter(), ctx.accountId, id);
    return NextResponse.json({ closing, deposit_cents: deposit });
  } catch (err) {
    return closingErrorResponse(err);
  }
}
