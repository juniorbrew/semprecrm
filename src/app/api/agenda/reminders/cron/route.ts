// read-only: allowed (cron: secret-authenticated tick, no user; the sender skips read-only accounts itself)
import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'

import { runReminderDispatch } from '@/lib/agenda/reminders'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { defaultDeps, sweepDeposits, type SweepResult } from '@/lib/booking-deposits/service'
import { sweepPackages, type PackageSweepResult } from '@/lib/booking-packages/payments'
import { sweepSubscriptions, type SubscriptionSweepResult } from '@/lib/booking-subscriptions/payments'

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
 * The package sweep (migration 120) rides along: a Pix package not paid in time is read, deleted in Asaas and cancelled.
 * So does the subscription sweep (migration 121): a first Pix not paid in time is deleted and cancelled, an Asaas cancel that did not
 * go through is retried, and a mensalidade the webhook missed is looked for.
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
  // Reminders first (they are time-critical), then the deposit sweep with its own 20 s budget.
  let reminders: Awaited<ReturnType<typeof runReminderDispatch>> | null = null
  let failed = false
  try {
    reminders = await runReminderDispatch(db)
  } catch (err) {
    failed = true
    console.error('[agenda-reminders] cron failed:', err instanceof Error ? err.message : err)
  }
  let deposits: SweepResult | null = null
  try {
    deposits = await sweepDeposits(db, defaultDeps(), 50, 20_000)
  } catch (err) {
    console.error('[booking-deposits] sweep failed:', err instanceof Error ? err.message : err)
  }
  let packages: PackageSweepResult | null = null
  try {
    packages = await sweepPackages(db, defaultDeps(), 50, 15_000)
  } catch (err) {
    console.error('[booking-packages] sweep failed:', err instanceof Error ? err.message : err)
  }
  let subscriptions: SubscriptionSweepResult | null = null
  try {
    subscriptions = await sweepSubscriptions(db, defaultDeps(), 50, 10_000)
  } catch (err) {
    console.error('[booking-subscriptions] sweep failed:', err instanceof Error ? err.message : err)
  }
  if (failed) return NextResponse.json({ error: 'reminder dispatch failed', ...(deposits ?? {}), ...(packages ?? {}), ...(subscriptions ?? {}) }, { status: 500 })
  return NextResponse.json({ ...reminders, ...(deposits ?? {}), ...(packages ?? {}), ...(subscriptions ?? {}) })
}

export const POST = GET
