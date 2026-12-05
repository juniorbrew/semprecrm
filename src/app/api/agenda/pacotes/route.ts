// /api/agenda/pacotes — the package catalog (migration 120).
//
//   GET   the catalog (agent+; the user's own client, so RLS limits it to this account). `can_edit` says whether
//         this person may change it.
//   POST  create a package (admin): name, price, items {service, qty}, validity in days (null = does not expire),
//         shown on the booking page, active. The database trigger checks that every service is of THIS account.

import { NextResponse } from 'next/server';

import { agendaContext, agendaWriter, parseBody } from '@/lib/agenda/route';
import { hasMinRole } from '@/lib/auth/roles';
import { packageInputSchema } from '@/lib/booking-packages/core';
import { packageErrorResponse } from '@/lib/booking-packages/route';
import { createCatalogPackage, listCatalog } from '@/lib/booking-packages/service';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const ctx = await agendaContext('agent', false);
    const catalog = await listCatalog(ctx.supabase, ctx.accountId, { onlyActive: !hasMinRole(ctx.role, 'admin') });
    return NextResponse.json({ catalog, can_edit: hasMinRole(ctx.role, 'admin') });
  } catch (err) {
    return packageErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await agendaContext('admin', true);
    const body = await parseBody(request, packageInputSchema);
    const created = await createCatalogPackage(agendaWriter(), ctx.accountId, body);
    return NextResponse.json({ package: created }, { status: 201 });
  } catch (err) {
    return packageErrorResponse(err);
  }
}
