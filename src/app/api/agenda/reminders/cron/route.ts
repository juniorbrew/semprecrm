// read-only: allowed (cron: secret-authenticated tick, no user; the sender skips read-only accounts itself)
import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'

import { runReminderDispatch } from '@/lib/agenda/reminders'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { defaultDeps, sweepDeposits, type SweepResult } from '@/lib/booking-deposits/service'

export const dynamic = 'force-dynamic'

/**
 * Sends the WhatsApp appointment reminders (migration 097) whose time has come.
 * Hit every tick by scripts/cron-tick.mjs with the shared `x-cron-secret`
 * header. Safe to overlap: the SQL claim splits the rows (SKIP LOCKED) and a
 * claimed row is never claimed again.
 *
 * The same tick also runs the deposit sweep (migration 117): unpaid Pix deposits whose hold ran out are
 * deleted in the company's Asaas and their appointment cancelled, refunds are finished. It rides here so
 * the VPS needs no new cron path; a failure of one half never stops the other.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  const supplied = Buffer.from(request.headers.get('x-cron-secret') ?? '')
  const wanted = Buffer.from(expected)
  if (supplied.length !== wanted.length || !timingSafeEqual(supplied, wanted)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const db = supabaseAdmin()
  let deposits: SweepResult | null = null
  try {
    deposits = await sweepDeposits(db, defaultDeps())
  } catch (err) {
    console.error('[booking-deposits] sweep failed:', err instanceof Error ? err.message : err)
  }
  try {
    return NextResponse.json({ ...(await runReminderDispatch(db)), ...(deposits ?? {}) })
  } catch (err) {
    console.error('[agenda-reminders] cron failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'reminder dispatch failed', ...(deposits ?? {}) }, { status: 500 })
  }
}

export const POST = GET
