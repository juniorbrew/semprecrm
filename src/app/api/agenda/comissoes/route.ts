// GET /api/agenda/comissoes?from=YYYY-MM-DD&to=YYYY-MM-DD[&resource_id=...] — commission per professional (migration 119).
//
// Without resource_id: one row per professional (appointments, base, commission). With it: that professional's
// closings. Admin / owner see everyone; a professional linked to a user (agenda_resources.user_id) sees only their
// own line. The database function decides (it gets the session user), the route only passes it through.
// The period defaults to the current month in the account time zone.

import { NextResponse } from 'next/server';

import { AgendaError } from '@/lib/agenda/errors';
import { loadTimezone } from '@/lib/agenda/data';
import { agendaContext, agendaErrorResponse, agendaWriter } from '@/lib/agenda/route';
import { CashError, commissionLines, commissionQuerySchema, commissionSummary, localToday } from '@/lib/booking-cash/service';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const ctx = await agendaContext('viewer', false);
    const url = new URL(request.url);
    const db = agendaWriter();
    const tz = await loadTimezone(db, ctx.accountId);
    const local = localToday(tz);
    const parsed = commissionQuerySchema.safeParse({
      from: url.searchParams.get('from') ?? local.monthStart,
      to: url.searchParams.get('to') ?? local.today,
      resource_id: url.searchParams.get('resource_id') ?? undefined,
    });
    if (!parsed.success) throw new AgendaError('validation', 'Período inválido.');
    const { from, to, resource_id } = parsed.data;
    const base = { accountId: ctx.accountId, actorId: ctx.userId, from, to };
    if (resource_id) {
      const lines = await commissionLines(db, { ...base, resourceId: resource_id });
      return NextResponse.json({ from, to, timezone: tz, lines });
    }
    const rows = await commissionSummary(db, base);
    return NextResponse.json({ from, to, timezone: tz, rows });
  } catch (err) {
    if (err instanceof CashError) return NextResponse.json({ error: err.message, code: 'cash' }, { status: err.status });
    return agendaErrorResponse(err);
  }
}
