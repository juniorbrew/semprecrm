// /api/agenda/pacotes/vendidos — packages sold (migration 120).
//
//   GET   ?q=  the packages sold, newest first, with what is left of each and until when it is valid. Search by the
//         client's name or phone (agent+; the user's own client: RLS and no Pix columns).
//   POST  {contact_id, package_id, payments}  sell at the counter (agent+). The payment methods add up to the price; the
//         database function checks the role again, refuses a checked cash day (AG019) and records who sold.

import { NextResponse } from 'next/server';

import { agendaContext, agendaWriter, parseBody } from '@/lib/agenda/route';
import { sellSchema } from '@/lib/booking-packages/core';
import { listSold, sellAtCounter } from '@/lib/booking-packages/service';

import { packageErrorResponse } from '@/lib/booking-packages/route';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const ctx = await agendaContext('agent', false);
    const q = new URL(request.url).searchParams.get('q') ?? '';
    return NextResponse.json({ sold: await listSold(ctx.supabase, ctx.accountId, { q }) });
  } catch (err) {
    return packageErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await agendaContext('agent', true);
    const body = await parseBody(request, sellSchema);
    const sold = await sellAtCounter(agendaWriter(), {
      accountId: ctx.accountId,
      actorId: ctx.userId,
      contactId: body.contact_id,
      packageId: body.package_id,
      payments: body.payments,
    });
    return NextResponse.json({ sold }, { status: 201 });
  } catch (err) {
    return packageErrorResponse(err);
  }
}
