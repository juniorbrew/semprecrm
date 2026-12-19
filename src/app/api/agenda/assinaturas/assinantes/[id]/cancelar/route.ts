// POST /api/agenda/assinaturas/assinantes/[id]/cancelar {reason} — cancel a subscription (migration 121). Admin or owner only;
// the database function checks the role again and records who and why. The subscription is cancelled in the company's Asaas
// (no more charges); the month already paid keeps its sessions until it ends. If Asaas does not answer the cancel stays
// pending and the one-minute sweep tries again.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AgendaError } from '@/lib/agenda/errors';
import { agendaContext, agendaWriter, parseBody } from '@/lib/agenda/route';
import { defaultDeps } from '@/lib/booking-deposits/service';
import { cancelSubscriptionSchema } from '@/lib/booking-subscriptions/core';
import { cancelSubscription } from '@/lib/booking-subscriptions/payments';
import { subscriptionErrorResponse } from '@/lib/booking-subscriptions/route';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await agendaContext('admin', true);
    const id = (await params).id;
    if (!z.string().uuid().safeParse(id).success) throw new AgendaError('not_found');
    const body = await parseBody(request, cancelSubscriptionSchema);
    const state = await cancelSubscription(agendaWriter(), defaultDeps(), { accountId: ctx.accountId, actorId: ctx.userId, id, reason: body.reason });
    return NextResponse.json({ ok: true, state });
  } catch (err) {
    return subscriptionErrorResponse(err);
  }
}
