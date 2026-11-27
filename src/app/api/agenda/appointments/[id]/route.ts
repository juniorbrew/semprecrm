import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AgendaError } from '@/lib/agenda/errors';
import { agendaContext, agendaErrorResponse, agendaWriter, parseBody } from '@/lib/agenda/route';
import { appointmentPatchSchema } from '@/lib/agenda/schemas';
import { rescheduleAppointment, setAppointmentStatus } from '@/lib/agenda/service';
import { defaultDeps, getDeposit, keepDeposit, settleOnCancel } from '@/lib/booking-deposits/service';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

/**
 * Reschedule (`starts_at`, optional `resource_id`) and/or change the status
 * (`cancelled`, `confirmed`, `completed`, `no_show`, `scheduled`). Both in one
 * call: the new time is applied first, then the status.
 */
export async function PATCH(request: Request, { params }: Ctx) {
  try {
    const ctx = await agendaContext('agent', true);
    const id = (await params).id;
    if (!z.string().uuid().safeParse(id).success) throw new AgendaError('not_found');
    const body = await parseBody(request, appointmentPatchSchema);

    let appointment;
    if (body.starts_at !== undefined) {
      appointment = await rescheduleAppointment(ctx.supabase, {
        accountId: ctx.accountId,
        eventId: id,
        startsAt: body.starts_at,
        resourceId: body.resource_id ?? null,
        encaixe: body.encaixe,
        source: 'agent',
        actorId: ctx.userId,
      }, agendaWriter());
    }
    if (body.status !== undefined) {
      appointment = await setAppointmentStatus(ctx.supabase, {
        accountId: ctx.accountId,
        eventId: id,
        status: body.status,
      }, agendaWriter());
      await settleDepositAfterStatus(ctx.accountId, id, body.status);
    }
    return NextResponse.json({ appointment });
  } catch (err) {
    return agendaErrorResponse(err);
  }
}

/**
 * Deposit of the appointment (migration 117) after the TEAM changed its status: cancelled = the deposit
 * always goes back (or the unpaid charge is removed); no-show = the company keeps it. Best effort: the
 * status is already saved, and the one-minute sweep finishes anything this could not.
 */
async function settleDepositAfterStatus(accountId: string, eventId: string, status: string) {
  if (status !== 'cancelled' && status !== 'no_show') return;
  try {
    const db = agendaWriter();
    if (status === 'cancelled') {
      await settleOnCancel(db, defaultDeps(), { accountId, eventId, actor: 'company', withinWindow: false });
    } else {
      const dep = await getDeposit(db, accountId, eventId);
      if (dep) await keepDeposit(db, dep);
    }
  } catch (err) {
    console.error('[agenda] deposit settle failed (the sweep retries):', err instanceof Error ? err.name : 'error');
  }
}
