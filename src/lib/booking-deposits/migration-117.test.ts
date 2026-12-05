import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

// Contract of migration 117 (sinal Pix + fechamento da conta), read as text so a regression
// shows up without a database. The behaviour itself is checked on a real Postgres by
// supabase/tests/booking_deposits.sql.

const sql = readFileSync(join(process.cwd(), 'supabase/migrations/117_booking_deposits.sql'), 'utf8')
const rollback = readFileSync(join(process.cwd(), 'supabase/rollback/117_rollback.sql'), 'utf8')
const dbTest = readFileSync(join(process.cwd(), 'supabase/tests/booking_deposits.sql'), 'utf8')

const functions = [...sql.matchAll(/CREATE OR REPLACE FUNCTION (public\.\w+)\(/g)].map((m) => m[1])

describe('migration 117 contract', () => {
  it('runs in one transaction with a lock timeout', () => {
    expect(sql).toMatch(/^BEGIN;$/m)
    expect(sql).toMatch(/^COMMIT;$/m)
    expect(sql).toMatch(/SET LOCAL lock_timeout/)
  })

  it('creates the four tables, all with row level security on', () => {
    for (const table of ['booking_payment_settings', 'booking_deposits', 'booking_asaas_customers', 'booking_closings']) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`)
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`)
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated`)
    }
  })

  it('never lets a user read the Asaas key, the token hash or the webhook id (column grant, no table grant)', () => {
    const grant = sql.match(/GRANT SELECT \(([^)]*)\)\s+ON TABLE public\.booking_payment_settings TO authenticated/)
    expect(grant).not.toBeNull()
    const cols = grant![1]
    for (const secret of ['asaas_key_enc', 'webhook_token_hash', 'asaas_webhook_id']) expect(cols).not.toContain(secret)
    expect(sql).not.toMatch(/GRANT (SELECT|ALL)[^;(]*ON TABLE public\.booking_payment_settings TO[^;]*authenticated/)
  })

  it('hides the Pix payload and QR from staff users and gives no user write path anywhere', () => {
    const grant = sql.match(/GRANT SELECT \(([^)]*)\)\s+ON TABLE public\.booking_deposits TO authenticated/)
    expect(grant).not.toBeNull()
    for (const secret of ['pix_payload', 'pix_qr', 'asaas_payment_id', 'asaas_customer_id']) expect(grant![1]).not.toContain(secret)
    expect(sql).not.toMatch(/GRANT[^;]*(INSERT|UPDATE|DELETE)[^;]*TO[^;]*authenticated/)
    expect(sql).not.toMatch(/CREATE POLICY[^;]*FOR (INSERT|UPDATE|DELETE)/)
    expect(sql).not.toMatch(/booking_asaas_customers TO authenticated/)
  })

  it('every function has a fixed search_path, an owner and a narrow grant (076 rule)', () => {
    expect(functions).toEqual([
      'public.booking_cents_sum',
      'public.booking_payment_settings_deposit_since',
      'public.booking_deposits_tenant_check',
      'public.booking_close_appointment',
      'public.booking_reopen_closing',
      'public.booking_payments_change',
      'public.booking_deposit_insert',
      'public.booking_closing_status_guard',
    ])
    // booking_deposits_to_settle is dropped and created again (its columns changed), so it is not a REPLACE.
    expect(sql).toMatch(/CREATE FUNCTION public\.booking_deposits_to_settle\(/)
    for (const fn of functions) {
      const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${fn}(`)
      const header = sql.slice(start, sql.indexOf('$$', start))
      expect(header, fn).toContain('SET search_path = public, pg_temp')
      expect(sql, fn).toMatch(new RegExp(`REVOKE ALL ON FUNCTION ${fn.replace('.', '\\.')}\\([^)]*\\) FROM PUBLIC, anon, authenticated`))
    }
    for (const fn of ['booking_close_appointment', 'booking_reopen_closing', 'booking_deposits_to_settle', 'booking_payments_change', 'booking_deposit_insert']) {
      expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO service_role;`))
    }
    expect(sql).toContain('SECURITY DEFINER')
    expect(sql).not.toMatch(/GRANT EXECUTE ON FUNCTION public\.booking_(close|reopen)[^;]*authenticated/)
  })

  it('the closing sums are CHECK constraints: total, payments, never negative', () => {
    expect(sql).toMatch(/CHECK \(total_cents = public\.booking_cents_sum\(items\) - discount_cents - deposit_cents\)/)
    expect(sql).toMatch(/CHECK \(public\.booking_cents_sum\(payments\) = total_cents\)/)
    expect(sql).toMatch(/discount_cents >= 0 AND deposit_cents >= 0 AND total_cents >= 0/)
  })

  it('checks who closes (agent+) and who reopens (admin+) inside the function', () => {
    const close = sql.slice(sql.indexOf('FUNCTION public.booking_close_appointment('), sql.indexOf('FUNCTION public.booking_reopen_closing('))
    expect(close).toContain("NOT IN ('owner', 'admin', 'agent')")
    const reopen = sql.slice(sql.indexOf('FUNCTION public.booking_reopen_closing('), sql.indexOf('FUNCTION public.booking_deposits_to_settle('))
    expect(reopen).toContain("NOT IN ('owner', 'admin')")
    expect(reopen).toContain("'booking.reopened'")
    expect(close).toContain("'booking.closed'")
  })

  it('ships a rollback that drops what the migration created and warns before losing money records', () => {
    for (const table of ['booking_payment_settings', 'booking_deposits', 'booking_asaas_customers', 'booking_closings']) {
      expect(rollback).toContain(`DROP TABLE IF EXISTS public.${table}`)
    }
    for (const fn of ['booking_cents_sum(jsonb)', 'booking_deposits_to_settle(integer)', 'booking_reopen_closing(uuid, uuid, uuid)', 'booking_deposits_tenant_check()']) {
      expect(rollback).toContain(`DROP FUNCTION IF EXISTS public.${fn}`)
    }
    expect(rollback).toMatch(/READ FIRST/)
    expect(rollback).toMatch(/'pending'/)
    expect(rollback).toMatch(/refund_failed/)
    expect(rollback).toContain('DROP TRIGGER IF EXISTS booking_closing_status_guard ON public.calendar_events')
  })

  it('the secret is not in the settings columns a user can read, nor is the address id', () => {
    const grant = sql.match(/GRANT SELECT \(([^)]*)\)\s+ON TABLE public\.booking_payment_settings TO authenticated/)
    expect(grant![1]).not.toContain('webhook_path_id')
    expect(grant![1]).not.toContain('version')
  })

  it('fixes the money races in the database: atomic swap, versioned insert, decision column, terminal refund state', () => {
    expect(sql).toMatch(/PERFORM 1 FROM public\.booking_payment_settings WHERE account_id = p_account_id FOR UPDATE/)
    expect(sql).toMatch(/FROM public\.booking_payment_settings WHERE account_id = \(p_row->>'account_id'\)::uuid FOR SHARE/)
    expect(sql).toContain("'refund_failed'")
    expect(sql).toMatch(/cancel_decision IS NULL OR cancel_decision IN \('refund', 'keep'\)/)
    expect(sql).toMatch(/d\.cancel_decision = 'keep' THEN 'keep'/)
  })

  it('refuses to leave a closed bill by changing the appointment (trigger), and caps an agent\'s discount at 20%', () => {
    expect(sql).toMatch(/CREATE TRIGGER booking_closing_status_guard BEFORE UPDATE OF status ON public\.calendar_events/)
    expect(sql).toMatch(/p_discount_cents::bigint \* 5 > v_sum/)
    expect(sql).toContain("USING ERRCODE = 'AG018'")
  })

  it('no sweep reason acts on a closed bill or a read-only account', () => {
    const fn = sql.slice(sql.indexOf('CREATE FUNCTION public.booking_deposits_to_settle('))
    expect(fn).toContain('NOT oc.has_open')
    expect(fn).toContain('w.writable')
    expect(fn).toContain("'no_deposit'")
  })

  it('has a SQL test that never commits', () => {
    expect(dbTest).toMatch(/^BEGIN;$/m)
    expect(dbTest.trimEnd().endsWith('ROLLBACK;')).toBe(true)
    expect(dbTest).not.toMatch(/^COMMIT;$/m)
  })
})
