import { NextResponse } from 'next/server';

import { hasMinRole } from '@/lib/auth/roles';
import { loadConfig } from '@/lib/agenda/data';
import { agendaContext, agendaErrorResponse, agendaWriter } from '@/lib/agenda/route';

export const dynamic = 'force-dynamic';

/** Services, professionals, links, hours, exceptions and booking rules of the caller's account. */
export async function GET() {
  try {
    const ctx = await agendaContext('viewer', false);
    // Admin: the service client (the percents are not readable with the user's client), after the role check above.
    const admin = hasMinRole(ctx.role, 'admin');
    return NextResponse.json(await loadConfig(admin ? agendaWriter() : ctx.supabase, ctx.accountId, {}, { withCommission: admin }));
  } catch (err) {
    return agendaErrorResponse(err);
  }
}
