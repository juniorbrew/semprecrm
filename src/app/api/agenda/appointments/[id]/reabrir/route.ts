// POST /api/agenda/appointments/[id]/reabrir — reopen a closed bill (migration 117). Admin or owner only;
// the database function checks the role again and writes the audit record (who, when, how much).

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AgendaError } from '@/lib/agenda/errors';
import { agendaContext, agendaErrorResponse, agendaWriter } from '@/lib/agenda/route';
import { ClosingError, reopenClosing } from '@/lib/booking-deposits/closing';

export const dynamic = 'force-dynamic';

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await agendaContext('admin', true);
    const id = (await params).id;
    if (!z.string().uuid().safeParse(id).success) throw new AgendaError('not_found');
    const closing = await reopenClosing(agendaWriter(), { accountId: ctx.accountId, eventId: id, actorId: ctx.userId });
    return NextResponse.json({ closing });
  } catch (err) {
    if (err instanceof ClosingError) return NextResponse.json({ error: err.message, code: 'closing' }, { status: err.status });
    return agendaErrorResponse(err);
  }
}
