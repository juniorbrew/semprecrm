// PATCH /api/agenda/pacotes/[id] — change a catalog package (admin): any of name, price, items, validity, on the
// page, active. Packages already sold keep the name, price and sessions they were sold with.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AgendaError } from '@/lib/agenda/errors';
import { agendaContext, agendaWriter, parseBody } from '@/lib/agenda/route';
import { packagePatchSchema } from '@/lib/booking-packages/core';
import { updateCatalogPackage } from '@/lib/booking-packages/service';

import { packageErrorResponse } from '@/lib/booking-packages/route';

export const dynamic = 'force-dynamic';

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await agendaContext('admin', true);
    const id = (await params).id;
    if (!z.string().uuid().safeParse(id).success) throw new AgendaError('not_found');
    const body = await parseBody(request, packagePatchSchema);
    return NextResponse.json({ package: await updateCatalogPackage(agendaWriter(), ctx.accountId, id, body) });
  } catch (err) {
    return packageErrorResponse(err);
  }
}
