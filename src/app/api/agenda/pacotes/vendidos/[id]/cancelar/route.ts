// POST /api/agenda/pacotes/vendidos/[id]/cancelar {reason} — cancel a package sold (migration 120). Admin or owner only; the
// database function checks the role again and records who and why. The money goes back OUTSIDE (at the counter, or in the
// company's Asaas panel for a Pix); the sessions left stop being valid. A Pix still waiting for payment is deleted in Asaas.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AgendaError } from '@/lib/agenda/errors';
import { agendaContext, agendaWriter, parseBody } from '@/lib/agenda/route';
import { defaultDeps } from '@/lib/booking-deposits/service';
import { cancelSchema } from '@/lib/booking-packages/core';
import { cancelPackage } from '@/lib/booking-packages/payments';

import { packageErrorResponse } from '@/lib/booking-packages/route';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await agendaContext('admin', true);
    const id = (await params).id;
    if (!z.string().uuid().safeParse(id).success) throw new AgendaError('not_found');
    const body = await parseBody(request, cancelSchema);
    await cancelPackage(agendaWriter(), defaultDeps(), { accountId: ctx.accountId, actorId: ctx.userId, id, reason: body.reason });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return packageErrorResponse(err);
  }
}
