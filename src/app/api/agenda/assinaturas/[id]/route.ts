// PATCH /api/agenda/assinaturas/[id] — change a plan of the catalog (admin): any of name, price, sessions, on the page,
// active. Subscriptions already signed keep the name, price and sessions they were signed with.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AgendaError } from '@/lib/agenda/errors';
import { agendaContext, agendaWriter, parseBody } from '@/lib/agenda/route';
import { planPatchSchema } from '@/lib/booking-subscriptions/core';
import { subscriptionErrorResponse } from '@/lib/booking-subscriptions/route';
import { updatePlan } from '@/lib/booking-subscriptions/service';

export const dynamic = 'force-dynamic';

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await agendaContext('admin', true);
    const id = (await params).id;
    if (!z.string().uuid().safeParse(id).success) throw new AgendaError('not_found');
    const body = await parseBody(request, planPatchSchema);
    return NextResponse.json({ plan: await updatePlan(agendaWriter(), ctx.accountId, id, body) });
  } catch (err) {
    return subscriptionErrorResponse(err);
  }
}
