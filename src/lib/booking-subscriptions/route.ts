// Shared by the /api/agenda/assinaturas routes (a route file may only export its handlers, so this lives here).

import { NextResponse } from 'next/server'

import { agendaErrorResponse } from '@/lib/agenda/route'

import { SubscriptionError } from './service'

export function subscriptionErrorResponse(err: unknown): NextResponse {
  if (err instanceof SubscriptionError) return NextResponse.json({ error: err.message, code: 'subscription' }, { status: err.status })
  return agendaErrorResponse(err)
}
