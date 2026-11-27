// /api/agenda/pagamentos — Settings → Página de agendamento → Pagamentos (migration 117).
//
//   GET  is the company's own Asaas connected, and the deposit rules. The key, the token and the Asaas
//        notice id are never in the answer (the database does not even let a user read those columns).
//   PUT  the deposit rules (none / fixed / percent, hold time). Admin. A deposit can only be turned on
//        while the Asaas is connected.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { requireModule } from '@/lib/auth/account';
import { AgendaError } from '@/lib/agenda/errors';
import { agendaContext, agendaErrorResponse, agendaWriter, parseBody } from '@/lib/agenda/route';
import { AUDIT_ACTIONS } from '@/lib/audit';
import { audit } from '@/lib/audit-server';
import { saveDepositRules } from '@/lib/booking-deposits/connect';
import { validateDepositSettings } from '@/lib/booking-deposits/core';

export const dynamic = 'force-dynamic';

const PUBLIC_COLUMNS = 'asaas_env, deposit_mode, deposit_fixed_cents, deposit_percent, hold_minutes';

const bodySchema = z.object({
  deposit_mode: z.string(),
  deposit_fixed_cents: z.number().nullable(),
  deposit_percent: z.number().nullable(),
  hold_minutes: z.number(),
});

export async function GET() {
  try {
    const ctx = await agendaContext('admin', false);
    await requireModule(ctx, 'booking_page', { allowReadOnly: true });
    const res = await ctx.supabase.from('booking_payment_settings').select(PUBLIC_COLUMNS).eq('account_id', ctx.accountId).maybeSingle();
    if (res.error) throw new AgendaError('internal');
    const row = res.data as {
      asaas_env: 'production' | 'sandbox' | null;
      deposit_mode: string;
      deposit_fixed_cents: number | null;
      deposit_percent: number | null;
      hold_minutes: number;
    } | null;
    return NextResponse.json({
      connected: !!row?.asaas_env,
      env: row?.asaas_env ?? null,
      deposit_mode: row?.deposit_mode ?? 'none',
      deposit_fixed_cents: row?.deposit_fixed_cents ?? null,
      deposit_percent: row?.deposit_percent ?? null,
      hold_minutes: row?.hold_minutes ?? 30,
    });
  } catch (err) {
    return agendaErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await agendaContext('admin', true);
    await requireModule(ctx, 'booking_page');
    const body = await parseBody(request, bodySchema);
    const checked = validateDepositSettings(body);
    if (!checked.ok) throw new AgendaError('validation', checked.message);
    const saved = await saveDepositRules(agendaWriter(), ctx.accountId, checked.value);
    if (!saved.ok) return NextResponse.json({ error: saved.message }, { status: saved.status });
    await audit({
      accountId: ctx.accountId,
      actorUserId: ctx.userId,
      action: AUDIT_ACTIONS.BOOKING_DEPOSIT_SETTINGS_UPDATED,
      entityType: 'booking_payments',
      metadata: { deposit_mode: checked.value.deposit_mode, hold_minutes: checked.value.hold_minutes },
    });
    return NextResponse.json({ ok: true, ...checked.value });
  } catch (err) {
    return agendaErrorResponse(err);
  }
}
