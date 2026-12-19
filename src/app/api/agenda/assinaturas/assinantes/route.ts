// /api/agenda/assinaturas/assinantes — the subscribers (migration 121).
//
//   GET   ?q=  the subscriptions, newest first, with the state, the next due date and this month's sessions. Search by the
//         client's name or phone (agent+; the user's own client: RLS and no Pix columns, no Asaas ids).
//   POST  {contact_id, plan_id, cpf, payments}  sell at the counter (agent+). The first mensalidade is received now (the payment
//         methods add up to the price); the next ones are charged by the company's Asaas, which needs the client's CPF. The
//         database function checks the role again, refuses a checked cash day (AG019) and records who sold.

import { NextResponse } from 'next/server';

import { agendaContext, agendaWriter, parseBody } from '@/lib/agenda/route';
import { defaultDeps } from '@/lib/booking-deposits/service';
import { sellSubscriptionSchema } from '@/lib/booking-subscriptions/core';
import { sellSubscriptionAtCounter } from '@/lib/booking-subscriptions/payments';
import { subscriptionErrorResponse } from '@/lib/booking-subscriptions/route';
import { listSubscribers } from '@/lib/booking-subscriptions/service';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const ctx = await agendaContext('agent', false);
    const q = new URL(request.url).searchParams.get('q') ?? '';
    return NextResponse.json({ subscribers: await listSubscribers(ctx.supabase, ctx.accountId, { q }) });
  } catch (err) {
    return subscriptionErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await agendaContext('agent', true);
    const body = await parseBody(request, sellSubscriptionSchema);
    const sold = await sellSubscriptionAtCounter(agendaWriter(), defaultDeps(), {
      accountId: ctx.accountId,
      actorId: ctx.userId,
      contactId: body.contact_id,
      planId: body.plan_id,
      cpf: body.cpf,
      payments: body.payments,
    });
    return NextResponse.json({ sold }, { status: 201 });
  } catch (err) {
    return subscriptionErrorResponse(err);
  }
}
