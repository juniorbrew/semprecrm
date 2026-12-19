import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

// Contract of migration 120 (pacotes de sessões), read as text so a regression shows up without a database. The behaviour
// itself (isolation, the race for the last session, expiry, AG019...) runs on a real Postgres:
// supabase/tests/booking_packages.sql and booking_packages_race.sql.

const sql = readFileSync(join(process.cwd(), 'supabase/migrations/120_booking_packages.sql'), 'utf8')
const rollback = readFileSync(join(process.cwd(), 'supabase/rollback/120_rollback.sql'), 'utf8')
const dbTest = readFileSync(join(process.cwd(), 'supabase/tests/booking_packages.sql'), 'utf8')
const raceTest = readFileSync(join(process.cwd(), 'supabase/tests/booking_packages_race.sql'), 'utf8')

const tables = ['booking_packages', 'booking_client_packages', 'booking_client_package_items', 'booking_package_uses']
const functions = [...sql.matchAll(/CREATE (?:OR REPLACE )?FUNCTION (public\.\w+)\(/g)].map((m) => m[1])

describe('migration 120 contract', () => {
  it('runs in one transaction with a lock timeout', () => {
    expect(sql).toMatch(/^BEGIN;$/m)
    expect(sql).toMatch(/^COMMIT;$/m)
    expect(sql).toMatch(/SET LOCAL lock_timeout/)
  })

  it('the four tables have row level security and are read by agent+ of the account only', () => {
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
    const grant = sql.match(/GRANT SELECT \(([^)]*)\)\s+ON TABLE public\.booking_client_packages TO authenticated/)
    expect(grant).not.toBeNull()
    for (const secret of ['pix_payload', 'pix_qr', 'asaas_payment_id', 'asaas_customer_id', 'last_checked_at']) expect(grant![1]).not.toContain(secret)
  })

  it('every function has a fixed search_path, an owner and a narrow grant (076 rule)', () => {
    expect(functions).toEqual([
      'public.booking_packages_check',
      'public.booking_client_package_items_check',
      'public.booking_package_session_values',
      'public.booking_package_add_items',
      'public.booking_package_sell_counter',
      'public.booking_package_create_pix',
      'public.booking_package_mark_paid',
      'public.booking_package_void_pending',
      'public.booking_package_cancel',
      'public.booking_contact_package_items',
      'public.booking_packages_to_settle',
      'public.booking_closing_commission',
      'public.booking_close_appointment',
      'public.booking_reopen_closing',
      'public.booking_commission_summary',
      'public.booking_commission_lines',
      'public.booking_cash_summary',
      'public.booking_cash_close_day',
      'public.booking_deposits_to_settle',
    ])
    for (const fn of functions) {
      const start = Math.max(sql.indexOf(`CREATE OR REPLACE FUNCTION ${fn}(`), sql.indexOf(`CREATE FUNCTION ${fn}(`))
      const header = sql.slice(start, sql.indexOf('$$', start))
      expect(header, fn).toContain('SET search_path = public, pg_temp')
      expect(sql, fn).toMatch(new RegExp(`REVOKE ALL ON FUNCTION ${fn.replace('.', '\\.')}\\([^)]*\\) FROM PUBLIC, anon, authenticated`))
    }
    // The public API is for the service role, after the route checked the role; the internal helper is for nobody.
    for (const fn of ['booking_package_sell_counter', 'booking_package_create_pix', 'booking_package_mark_paid', 'booking_package_cancel', 'booking_close_appointment', 'booking_contact_package_items']) {
      expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO service_role;`))
    }
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.booking_package_add_items\([^)]*\) FROM PUBLIC, anon, authenticated, service_role/)
    expect(sql).not.toMatch(/GRANT EXECUTE ON FUNCTION[^;]*authenticated/)
    expect(sql).toContain('SECURITY DEFINER')
  })

  it('the role is checked inside the functions: agent+ sells, admin+ cancels', () => {
    const sell = sql.slice(sql.indexOf('FUNCTION public.booking_package_sell_counter('), sql.indexOf('FUNCTION public.booking_package_create_pix('))
    expect(sell).toContain("NOT IN ('owner', 'admin', 'agent')")
    expect(sell).toContain("USING ERRCODE = 'AG019'")
    const cancel = sql.slice(sql.indexOf('FUNCTION public.booking_package_cancel('), sql.indexOf('FUNCTION public.booking_contact_package_items('))
    expect(cancel).toContain("NOT IN ('owner', 'admin')")
    expect(cancel).toContain("'booking.package_cancelled'")
  })

  it('a session can never be negative or over the quantity (CHECK), and is taken with a row lock', () => {
    expect(sql).toMatch(/CHECK \(used >= 0 AND used <= qty\)/)
    expect(sql).toMatch(/FOR UPDATE OF cp, i/)
    expect(sql).toContain("USING ERRCODE = 'AG022'")
    expect(sql).toMatch(/UPDATE public\.booking_client_package_items i SET used = i\.used - 1/)
  })

  it('the session is only usable when active, valid, of the same client and the same service', () => {
    const close = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.booking_close_appointment('), sql.indexOf('FUNCTION public.booking_reopen_closing('))
    expect(close).toContain("v_it.status <> 'active'")
    expect(close).toContain('v_it.expires_at <= now()')
    expect(close).toContain('v_it.contact_id IS DISTINCT FROM v_ev.contact_id')
    expect(close).toContain('v_it.service_id IS DISTINCT FROM v_ev.service_id')
  })

  it('the commission base adds the value of the sessions, and the value cannot be changed afterwards', () => {
    expect(sql).toMatch(/v_base := public\.booking_cents_sum\(NEW\.items\) - NEW\.discount_cents \+ NEW\.package_cents/)
    expect(sql).toMatch(/NEW\.package_cents IS DISTINCT FROM OLD\.package_cents/)
  })

  it('the Pix of a package is saved only against the same connection and the same catalog price', () => {
    const fn = sql.slice(sql.indexOf('FUNCTION public.booking_package_create_pix('), sql.indexOf('FUNCTION public.booking_package_mark_paid('))
    expect(fn).toContain('FOR SHARE')
    expect(fn).toContain("USING ERRCODE = 'AG017'")
    expect(fn).toContain('v_pkg.price_cents <> (p_row->>\'price_cents\')::integer')
    expect(sql).toMatch(/uq_booking_client_packages_pending[^;]*WHERE status = 'pending'/)
  })

  it('the cash register counts counter sales with the methods and Pix online apart', () => {
    const cash = sql.slice(sql.indexOf('FUNCTION public.booking_cash_summary('), sql.indexOf('FUNCTION public.booking_cash_close_day('))
    expect(cash).toContain("'packages_counter_cents'")
    expect(cash).toContain("'packages_pix_cents'")
    expect(cash).toContain("cp.source = 'counter' AND cp.status <> 'cancelled'")
    expect(cash).toContain("source = 'pix' AND status = 'active'")
  })

  it('the session pays the service (AG024), a paid deposit refuses it (AG025), coverage reserves sessions, the cancel locks in the closing order', () => {
    const close = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.booking_close_appointment('), sql.indexOf('FUNCTION public.booking_reopen_closing('))
    expect(close).toContain("USING ERRCODE = 'AG024'")
    expect(close).toContain("USING ERRCODE = 'AG025'")
    expect(close).toContain('IF v_marked <> v_pkg_n THEN')
    const settle = sql.slice(sql.indexOf('CREATE FUNCTION public.booking_deposits_to_settle('))
    expect(settle).toContain('(e2.created_at, e2.id) < (e.created_at, e.id)')
    // Cancel: the advisory lock comes BEFORE the row FOR UPDATE.
    const cancel = sql.slice(sql.indexOf('FUNCTION public.booking_package_cancel('), sql.indexOf('FUNCTION public.booking_contact_package_items('))
    expect(cancel.indexOf('pg_advisory_xact_lock')).toBeGreaterThan(-1)
    expect(cancel.indexOf('pg_advisory_xact_lock')).toBeLessThan(cancel.indexOf('FOR UPDATE'))
    // A pending Pix cancelled by an admin keeps the actor and the reason, and is audited.
    const voidFn = sql.slice(sql.indexOf('FUNCTION public.booking_package_void_pending('), sql.indexOf('FUNCTION public.booking_package_cancel('))
    expect(voidFn).toContain('p_actor_id UUID DEFAULT NULL')
    expect(voidFn).toContain("'booking.package_cancelled'")
  })

  it('ships a rollback that drops what it created, keeps 117 and 119, and warns first', () => {
    expect(rollback).toMatch(/READ FIRST/)
    for (const table of tables) expect(rollback).toContain(`DROP TABLE IF EXISTS public.${table}`)
    expect(rollback).toContain('ALTER TABLE public.booking_closings DROP COLUMN IF EXISTS package_cents')
    // Nothing of 117 / 119 is dropped: no table, no column of theirs.
    for (const kept of ['booking_closings;', 'booking_deposits;', 'booking_cash_days;', 'booking_payment_settings;', 'booking_asaas_customers;']) {
      expect(rollback).not.toContain(`DROP TABLE IF EXISTS public.${kept}`)
    }
    expect(rollback).not.toMatch(/DROP COLUMN IF EXISTS (commission|resource_id)/)
    // The functions it replaces go back to their 119 / 117 text.
    expect(rollback).toContain('CREATE OR REPLACE FUNCTION public.booking_close_appointment(')
    expect(rollback).toContain('CREATE FUNCTION public.booking_deposits_to_settle(')
    expect(rollback).toContain('DROP FUNCTION IF EXISTS public.booking_close_appointment(uuid, uuid, uuid, jsonb, integer, jsonb, uuid[])')
    expect(rollback).toMatch(/^BEGIN;$/m)
    expect(rollback).toMatch(/^COMMIT;$/m)
  })

  it('has SQL tests that never leave anything behind', () => {
    expect(dbTest).toMatch(/^BEGIN;$/m)
    expect(dbTest.trimEnd().endsWith("\\echo 'booking_packages.sql: all assertions passed'")).toBe(true)
    expect(dbTest).toMatch(/^ROLLBACK;$/m)
    expect(dbTest).not.toMatch(/^COMMIT;$/m)
    // The race test commits its fixtures (a second connection must see them) and deletes them.
    expect(raceTest).toContain('dblink')
    expect(raceTest).toMatch(/DELETE FROM accounts WHERE id = v_acc/)
  })
})
