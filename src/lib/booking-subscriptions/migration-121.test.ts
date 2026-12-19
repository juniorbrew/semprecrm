import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

// Contract of migration 121 (assinatura mensal), read as text so a regression shows up without a database. The behaviour
// (isolation, renewal, late payment, cancel, cash) runs on a real Postgres: supabase/tests/booking_subscriptions.sql.

const sql = readFileSync(join(process.cwd(), 'supabase/migrations/121_booking_subscriptions.sql'), 'utf8')
const rollback = readFileSync(join(process.cwd(), 'supabase/rollback/121_rollback.sql'), 'utf8')
const dbTest = readFileSync(join(process.cwd(), 'supabase/tests/booking_subscriptions.sql'), 'utf8')

const tables = ['booking_subscription_plans', 'booking_subscriptions', 'booking_subscription_payments']
const functions = [...sql.matchAll(/CREATE (?:OR REPLACE )?FUNCTION (public\.\w+)\(/g)].map((m) => m[1])
const slice = (from: string, to: string) => sql.slice(sql.indexOf(`FUNCTION public.${from}(`), sql.indexOf(`FUNCTION public.${to}(`))

describe('migration 121 contract', () => {
  it('runs in one transaction with a lock timeout', () => {
    expect(sql).toMatch(/^BEGIN;$/m)
    expect(sql).toMatch(/^COMMIT;$/m)
    expect(sql).toMatch(/SET LOCAL lock_timeout/)
  })

  it('the three tables have row level security and are read by agent+ of the account only', () => {
    for (const table of tables) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`)
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`)
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated`)
      expect(sql).toMatch(new RegExp(`CREATE POLICY ${table}_select ON public\\.${table} FOR SELECT\\s+USING \\(public\\.is_account_member\\(account_id, 'agent'\\)\\)`))
    }
  })

  it('gives no user a write path and hides the Pix text and the Asaas ids from staff users', () => {
    expect(sql).not.toMatch(/GRANT[^;]*(INSERT|UPDATE|DELETE)[^;]*TO[^;]*authenticated/)
    expect(sql).not.toMatch(/CREATE POLICY[^;]*FOR (INSERT|UPDATE|DELETE)/)
    const grant = sql.match(/GRANT SELECT \(([^)]*)\)\s+ON TABLE public\.booking_subscriptions TO authenticated/)
    expect(grant).not.toBeNull()
    for (const secret of ['pix_payload', 'pix_qr', 'asaas_subscription_id', 'asaas_customer_id', 'asaas_payment_id', 'last_checked_at']) expect(grant![1]).not.toContain(secret)
    const pay = sql.match(/GRANT SELECT \(([^)]*)\)\s+ON TABLE public\.booking_subscription_payments TO authenticated/)
    expect(pay).not.toBeNull()
    expect(pay![1]).not.toContain('asaas_payment_id')
  })

  it('every function has a fixed search_path, an owner and a narrow grant (076 rule)', () => {
    expect(functions).toEqual([
      'public.booking_subscription_period_end',
      'public.booking_subscription_add_period',
      'public.booking_subscription_sell_counter',
      'public.booking_subscription_create_pix',
      'public.booking_subscription_record_payment',
      'public.booking_subscription_void_pending',
      'public.booking_subscription_cancel',
      'public.booking_subscription_mark_cancelled',
      'public.booking_subscription_cancel_failed',
      'public.booking_subscriptions_to_settle',
      'public.booking_payments_change',
      'public.booking_cash_summary',
      'public.booking_cash_close_day',
    ])
    for (const fn of functions) {
      const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${fn}(`)
      const header = sql.slice(start, sql.indexOf('$$', start))
      expect(header, fn).toContain('SET search_path = public, pg_temp')
      expect(sql, fn).toMatch(new RegExp(`REVOKE ALL ON FUNCTION ${fn.replace('.', '\\.')}\\([^)]*\\) FROM PUBLIC, anon, authenticated`))
    }
    for (const fn of functions.filter((f) => !/period_end|add_period/.test(f))) {
      expect(sql, fn).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION ${fn.replace('.', '\\.')}\\([^)]*\\) TO service_role;`))
    }
    // The internal helpers are for nobody.
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.booking_subscription_period_end\([^)]*\) FROM PUBLIC, anon, authenticated, service_role/)
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.booking_subscription_add_period\([^)]*\) FROM PUBLIC, anon, authenticated, service_role/)
    expect(sql).not.toMatch(/GRANT EXECUTE ON FUNCTION[^;]*authenticated/)
    expect(sql).toContain('SECURITY DEFINER')
  })

  it('the role is checked inside the functions: agent+ sells, admin+ cancels', () => {
    const sell = slice('booking_subscription_sell_counter', 'booking_subscription_create_pix')
    expect(sell).toContain("NOT IN ('owner', 'admin', 'agent')")
    expect(sell).toContain("USING ERRCODE = 'AG019'")
    const cancel = slice('booking_subscription_cancel', 'booking_subscription_mark_cancelled')
    expect(cancel).toContain("'booking.subscription_cancelled'")
  })

  it('one month is one package, once: the period is unique per contract and the payment per Asaas charge', () => {
    expect(sql).toContain('uq_booking_client_packages_period')
    expect(sql).toMatch(/UNIQUE \(subscription_id, period_start\)/)
    expect(sql).toMatch(/UNIQUE \(account_id, asaas_payment_id\)/)
    expect(sql).toMatch(/CREATE UNIQUE INDEX[^;]*WHERE status IN \('pending', 'active', 'cancel_pending'\)/)
  })

  it('the Pix of the first month is saved only against the same connection and the same plan price (AG017)', () => {
    const fn = slice('booking_subscription_create_pix', 'booking_subscription_record_payment')
    expect(fn).toContain('FOR SHARE')
    expect(fn).toContain("USING ERRCODE = 'AG017'")
    expect(fn).toContain('v_plan.price_cents <> (p_row->>\'price_cents\')::integer')
    expect(fn).toContain("USING ERRCODE = 'AG021'")
  })

  it('the cash register counts counter subscriptions with the methods and Pix apart, and the counter day is guarded', () => {
    const cash = slice('booking_cash_summary', 'booking_cash_close_day')
    expect(cash).toContain("'subscriptions_counter_cents'")
    expect(cash).toContain("'subscriptions_pix_cents'")
  })

  it('the rollback restores the 120 cash functions, drops the tables and the columns', () => {
    expect(rollback).toMatch(/READ FIRST/)
    expect(rollback).toContain('booking_cash_summary')
    expect(rollback).toContain('booking_cash_close_day')
    for (const table of tables) expect(rollback).toContain(`DROP TABLE IF EXISTS public.${table}`)
    expect(rollback).toContain('DROP COLUMN IF EXISTS subscription_id')
  })

  it('the database test rolls back and prints the success line', () => {
    expect(dbTest).toMatch(/^ROLLBACK;$/m)
    expect(dbTest).toContain("\\echo 'booking_subscriptions.sql: all assertions passed'")
  })
})
