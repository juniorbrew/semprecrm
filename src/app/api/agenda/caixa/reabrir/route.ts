// POST /api/agenda/caixa/reabrir {day} — reopen a checked cash day (migration 119). Admin / owner only; the
// database function checks the role again and records who and when. The first check stays in the history.

import { NextResponse } from 'next/server';

import { agendaContext, agendaErrorResponse, agendaWriter, parseBody } from '@/lib/agenda/route';
import { CashError, cashDayQuerySchema, cashSummary, reopenCashDay } from '@/lib/booking-cash/service';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const ctx = await agendaContext('admin', true);
    const { day } = await parseBody(request, cashDayQuerySchema);
    await reopenCashDay(agendaWriter(), { accountId: ctx.accountId, actorId: ctx.userId, day });
    const summary = await cashSummary(agendaWriter(), { accountId: ctx.accountId, actorId: ctx.userId, day });
    return NextResponse.json({ summary });
  } catch (err) {
    if (err instanceof CashError) return NextResponse.json({ error: err.message, code: 'cash' }, { status: err.status });
    return agendaErrorResponse(err);
  }
}
