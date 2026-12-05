// /api/agenda/caixa — the daily cash register (migration 119). Admin / owner only: the role is checked here
// AND again inside every database function.
//
//   GET   ?day=YYYY-MM-DD   summary of the day (by payment method, Pix deposits paid / refunded that day,
//                           the drawer check if any) and the day's closings. Default day: today in the account zone.
//   POST  {day, opening_cents, counted_cents, note}   "Conferir caixa": checks the drawer and closes the day.
//                           A checked day blocks reopening that day's closings (AG019) until the day is reopened.

import { NextResponse } from 'next/server';

import { AgendaError } from '@/lib/agenda/errors';
import { loadTimezone } from '@/lib/agenda/data';
import { agendaContext, agendaErrorResponse, agendaWriter, parseBody } from '@/lib/agenda/route';
import { CashError, cashCheckSchema, cashClosings, cashDayQuerySchema, cashSummary, closeCashDay, localToday } from '@/lib/booking-cash/service';

export const dynamic = 'force-dynamic';

function cashErrorResponse(err: unknown): NextResponse {
  if (err instanceof CashError) return NextResponse.json({ error: err.message, code: 'cash' }, { status: err.status });
  return agendaErrorResponse(err);
}

export async function GET(request: Request) {
  try {
    const ctx = await agendaContext('admin', false);
    const db = agendaWriter();
    const dayParam = new URL(request.url).searchParams.get('day');
    const day = dayParam ?? localToday(await loadTimezone(db, ctx.accountId)).today;
    const parsed = cashDayQuerySchema.safeParse({ day });
    if (!parsed.success) throw new AgendaError('validation', 'Dia inválido.');
    const args = { accountId: ctx.accountId, actorId: ctx.userId, day: parsed.data.day };
    const [summary, closings] = await Promise.all([cashSummary(db, args), cashClosings(db, args)]);
    return NextResponse.json({ summary, closings });
  } catch (err) {
    return cashErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await agendaContext('admin', true);
    const body = await parseBody(request, cashCheckSchema);
    await closeCashDay(agendaWriter(), {
      accountId: ctx.accountId,
      actorId: ctx.userId,
      day: body.day,
      openingCents: body.opening_cents,
      countedCents: body.counted_cents,
      note: body.note,
    });
    const summary = await cashSummary(agendaWriter(), { accountId: ctx.accountId, actorId: ctx.userId, day: body.day });
    return NextResponse.json({ summary });
  } catch (err) {
    return cashErrorResponse(err);
  }
}
