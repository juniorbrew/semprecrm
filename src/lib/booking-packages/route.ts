// Shared by the /api/agenda/pacotes routes (a route file may only export its handlers, so this lives here).

import { NextResponse } from 'next/server'

import { agendaErrorResponse } from '@/lib/agenda/route'

import { PackageError } from './service'

export function packageErrorResponse(err: unknown): NextResponse {
  if (err instanceof PackageError) return NextResponse.json({ error: err.message, code: 'package' }, { status: err.status })
  return agendaErrorResponse(err)
}
