// /api/agenda/assinaturas — the subscription plan catalog (migration 121).
//
//   GET   the plans (agent+; the user's own client, so RLS limits it to this account). `can_edit` says whether this person
//         may change it.
//   POST  create a plan (admin): name, monthly price, the sessions of each month {service, qty}, shown on the booking page,
//         active. The database trigger checks that every service is of THIS account.

import { NextResponse } from 'next/server';

import { agendaContext, agendaWriter, parseBody } from '@/lib/agenda/route';
import { hasMinRole } from '@/lib/auth/roles';
import { planInputSchema } from '@/lib/booking-subscriptions/core';
import { subscriptionErrorResponse } from '@/lib/booking-subscriptions/route';
import { createPlan, listPlans } from '@/lib/booking-subscriptions/service';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const ctx = await agendaContext('agent', false);
    const catalog = await listPlans(ctx.supabase, ctx.accountId, { onlyActive: !hasMinRole(ctx.role, 'admin') });
    return NextResponse.json({ catalog, can_edit: hasMinRole(ctx.role, 'admin') });
  } catch (err) {
    return subscriptionErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await agendaContext('admin', true);
    const body = await parseBody(request, planInputSchema);
    const created = await createPlan(agendaWriter(), ctx.accountId, body);
    return NextResponse.json({ plan: created }, { status: 201 });
  } catch (err) {
    return subscriptionErrorResponse(err);
  }
}
