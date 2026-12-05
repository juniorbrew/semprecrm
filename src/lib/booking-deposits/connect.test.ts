import { describe, expect, it } from 'vitest'

import { makeFakeDb } from '@/lib/lgpd/fake-db.test-helper'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'

import { TenantAsaasError, type TenantAsaas } from './asaas'
import { connectAsaas, disconnectAsaas, isPlausibleKey, saveDepositRules, type ConnectDeps } from './connect'
import { hashToken, TOKEN_RE } from './core'

const ACC = '00000000-0000-4000-8000-00000000000a'
const KEY = '$aact_SECRET_company_key_0123456789'
const SITE = 'https://app.exemplo.test'

function world(opts: { settings?: Record<string, unknown> | null; deposits?: Record<string, unknown>[] } = {}) {
  const calls: string[] = []
  const hooks: { url: string; authToken: string; email: string }[] = []
  const state = { failKey: null as TenantAsaasError | null, failWebhook: false }
  const apis: Record<string, string> = {}
  const deps: ConnectDeps = {
    api: (env, key): TenantAsaas => {
      apis[`${env}:${key === KEY ? 'new' : 'other'}`] = 'used'
      return {
        checkKey: async () => {
          calls.push(`checkKey:${env}`)
          if (state.failKey) throw state.failKey
        },
        createWebhook: async (input: { url: string; authToken: string; email: string }) => {
          calls.push('createWebhook')
          if (state.failWebhook) throw new TenantAsaasError('no', 400)
          hooks.push({ url: input.url, authToken: input.authToken, email: input.email })
          return { id: 'wh_new' }
        },
        deleteWebhook: async (id: string) => {
          calls.push(`deleteWebhook:${id}:${key === KEY ? 'new' : 'old'}`)
        },
      } as unknown as TenantAsaas
    },
    decryptKey: (e) => (e === 'enc-old' ? 'old-key-value-0123456789' : decrypt(e)),
    encryptKey: encrypt,
  }
  const tables = {
    booking_payment_settings: opts.settings === null || opts.settings === undefined ? [] : [{ account_id: ACC, ...opts.settings }],
    booking_deposits: opts.deposits ?? [],
  }
  type Row = Record<string, unknown>
  const t = tables as unknown as Record<string, Row[]>
  /** booking_payments_change as SQL does it: refuse (AG017) while a deposit is open, then replace the connection. */
  const fake = makeFakeDb(t, {
    rpc: (fn, args) => {
      if (fn !== 'booking_payments_change') return { data: null, error: { message: `no rpc ${fn}` } }
      calls.push(`rpc:change:${args.p_check_open ? 'checked' : 'unchecked'}`)
      const open = t.booking_deposits.some(
        (d) => d.account_id === args.p_account_id && (d.status === 'pending' || (d.status === 'paid' && !['completed', 'no_show'].includes((d.event_status as string) ?? 'scheduled'))),
      )
      if (args.p_check_open && open) return { data: null, error: { code: 'AG017', message: 'booking_payments_busy' } }
      const patch = args.p_patch as Row
      const row = t.booking_payment_settings.find((r) => r.account_id === args.p_account_id)
      const next = { account_id: args.p_account_id, ...(row ?? {}), asaas_env: patch.asaas_env ?? null, asaas_key_enc: patch.asaas_key_enc ?? null, webhook_token_hash: patch.webhook_token_hash ?? null, webhook_path_id: patch.webhook_path_id ?? null, asaas_webhook_id: patch.asaas_webhook_id ?? null, ...('deposit_mode' in patch ? { deposit_mode: patch.deposit_mode } : {}) }
      if (row) Object.assign(row, next)
      else t.booking_payment_settings.push(next)
      return { data: next, error: null }
    },
  })
  return { ...fake, deps, calls, hooks, state, tables, row: () => tables.booking_payment_settings[0] as Record<string, unknown> | undefined }
}

const connect = (w: ReturnType<typeof world>, over: Record<string, unknown> = {}) =>
  connectAsaas(w.db, w.deps, { accountId: ACC, env: 'sandbox', key: KEY, siteUrl: SITE, notifyEmail: 'dono@empresa.test', ...over } as never)

describe('connectAsaas', () => {
  it('checks the key, creates the notice in the company Asaas and saves the key encrypted, the secret only hashed', async () => {
    const w = world()
    expect(await connect(w)).toEqual({ ok: true })
    expect(w.calls).toEqual(['checkKey:sandbox', 'createWebhook', 'rpc:change:unchecked'])
    const hook = w.hooks[0]
    expect(hook.authToken).toMatch(TOKEN_RE)
    const pathId = hook.url.split('/').pop() as string
    expect(pathId).toMatch(/^[0-9a-f]{32}$/)
    expect(hook.url).toBe(`${SITE}/api/agendar/pagamento/${pathId}`)
    // The secret travels only in the header Asaas sends back, never in the URL (URLs reach proxy logs).
    expect(hook.url).not.toContain(hook.authToken)
    expect(hook.email).toBe('dono@empresa.test')
    const saved = w.row()!
    expect(saved).toMatchObject({ asaas_env: 'sandbox', asaas_webhook_id: 'wh_new', webhook_token_hash: hashToken(hook.authToken), webhook_path_id: pathId })
    expect(saved.asaas_key_enc).not.toBe(KEY)
    expect(decrypt(saved.asaas_key_enc as string)).toBe(KEY)
    // Neither the key nor the token itself is stored in clear anywhere.
    expect(JSON.stringify(w.tables)).not.toContain(KEY)
    expect(JSON.stringify(w.tables)).not.toContain(hook.authToken)
  })

  it('never says the key in any answer', async () => {
    const w = world()
    w.state.failKey = new TenantAsaasError('x', 401)
    const r = await connect(w)
    expect(JSON.stringify(r)).not.toContain(KEY)
  })

  it('a key Asaas refuses is a clear 400 and nothing is created or saved', async () => {
    const w = world()
    w.state.failKey = new TenantAsaasError('x', 401)
    const r = await connect(w)
    expect(r).toMatchObject({ ok: false, status: 400 })
    expect(!r.ok && r.message).toMatch(/testes/)
    expect(w.calls).toEqual(['checkKey:sandbox'])
    expect(w.row()).toBeUndefined()
  })

  it('an Asaas outage is a 502, not a "wrong key"', async () => {
    const w = world()
    w.state.failKey = new TenantAsaasError('x', 0)
    expect(await connect(w)).toMatchObject({ ok: false, status: 502 })
  })

  it('a notice that cannot be created saves nothing', async () => {
    const w = world()
    w.state.failWebhook = true
    expect(await connect(w)).toMatchObject({ ok: false, status: 502 })
    expect(w.row()).toBeUndefined()
  })

  it('refuses a key that is not a key and a site address that is not https', async () => {
    const w = world()
    expect(await connect(w, { key: 'short' })).toMatchObject({ ok: false, status: 400 })
    expect(await connect(w, { key: `${KEY} rm -rf` })).toMatchObject({ ok: false, status: 400 })
    expect(await connect(w, { siteUrl: 'http://localhost:3101' })).toMatchObject({ ok: false, status: 409 })
    expect(await connect(w, { siteUrl: null })).toMatchObject({ ok: false, status: 409 })
    expect(w.calls).toEqual([])
    expect(isPlausibleKey(KEY)).toBe(true)
  })

  it('reconnecting removes the old notice with the old key and issues a NEW token', async () => {
    const w = world({
      settings: { asaas_env: 'production', asaas_key_enc: 'enc-old', webhook_token_hash: hashToken('d'.repeat(64)), asaas_webhook_id: 'wh_old', deposit_mode: 'fixed', deposit_fixed_cents: 3000, hold_minutes: 45 },
    })
    expect(await connect(w)).toEqual({ ok: true })
    expect(w.calls).toEqual(['checkKey:sandbox', 'createWebhook', 'rpc:change:checked', 'deleteWebhook:wh_old:old'])
    // new first, old last
    expect(w.row()).toMatchObject({ asaas_env: 'sandbox', asaas_webhook_id: 'wh_new', deposit_mode: 'fixed', deposit_fixed_cents: 3000, hold_minutes: 45 })
    expect(w.row()!.webhook_token_hash).not.toBe(hashToken('d'.repeat(64)))
  })

  it('does not swap the Asaas while a deposit is waiting for payment or for its refund', async () => {
    const pending = world({ settings: { asaas_key_enc: 'enc-old', asaas_env: 'production', webhook_token_hash: hashToken('d'.repeat(64)) }, deposits: [{ account_id: ACC, status: 'pending' }] })
    expect(await connect(pending)).toMatchObject({ ok: false, status: 409 })
    expect(pending.calls).toContain('deleteWebhook:wh_new:new')
    const refunding = world({ settings: { asaas_key_enc: 'enc-old', asaas_env: 'production', webhook_token_hash: hashToken('d'.repeat(64)) }, deposits: [{ account_id: ACC, status: 'paid', refund_requested_at: '2030-01-01' }] })
    expect(await connect(refunding)).toMatchObject({ ok: false, status: 409 })
  })

  it('busy at the moment of saving: the new notice is deleted and the old connection is untouched', async () => {
    const w = world({ settings: { asaas_key_enc: 'enc-old', asaas_env: 'production', webhook_token_hash: hashToken('d'.repeat(64)), webhook_path_id: 'e'.repeat(32), asaas_webhook_id: 'wh_old' }, deposits: [{ account_id: ACC, status: 'pending' }] })
    expect(await connect(w)).toMatchObject({ ok: false, status: 409 })
    expect(w.calls).toContain('deleteWebhook:wh_new:new')
    expect(w.calls).not.toContain('deleteWebhook:wh_old:old')
    expect(w.row()).toMatchObject({ asaas_key_enc: 'enc-old', asaas_webhook_id: 'wh_old' })
  })

  it('a paid deposit of an appointment that is not finished also blocks; one of a finished appointment does not', async () => {
    const base = { asaas_key_enc: 'enc-old', asaas_env: 'production', webhook_token_hash: hashToken('d'.repeat(64)) }
    const open = world({ settings: base, deposits: [{ account_id: ACC, status: 'paid', event_status: 'confirmed' }] })
    expect(await connect(open)).toMatchObject({ ok: false, status: 409 })
    const done = world({ settings: base, deposits: [{ account_id: ACC, status: 'paid', event_status: 'completed' }, { account_id: ACC, status: 'kept' }, { account_id: ACC, status: 'refunded' }] })
    expect(await connect(done)).toEqual({ ok: true })
  })

  it('another account\'s waiting deposit does not block this one', async () => {
    const w = world({ settings: { asaas_key_enc: 'enc-old', asaas_env: 'production', webhook_token_hash: hashToken('d'.repeat(64)) }, deposits: [{ account_id: 'other', status: 'pending' }] })
    expect(await connect(w)).toEqual({ ok: true })
  })
})

describe('disconnectAsaas', () => {
  const connected = { asaas_env: 'sandbox', asaas_key_enc: 'enc-old', webhook_token_hash: hashToken('d'.repeat(64)), asaas_webhook_id: 'wh_old', deposit_mode: 'percent', deposit_percent: 30, hold_minutes: 30 }

  it('removes the notice, wipes the key and the token and turns the deposit off', async () => {
    const w = world({ settings: connected })
    expect(await disconnectAsaas(w.db, w.deps, ACC)).toEqual({ ok: true })
    expect(w.calls).toEqual(['rpc:change:checked', 'deleteWebhook:wh_old:old'])
    expect(w.row()).toMatchObject({ asaas_env: null, asaas_key_enc: null, webhook_token_hash: null, asaas_webhook_id: null, deposit_mode: 'none' })
  })

  it('still disconnects when the notice cannot be removed (revoked key)', async () => {
    const w = world({ settings: connected })
    const original = w.deps.api
    w.deps.api = (env, key) => ({ ...original(env, key), deleteWebhook: async () => { throw new TenantAsaasError('revoked', 401) } }) as TenantAsaas
    expect(await disconnectAsaas(w.db, w.deps, ACC)).toEqual({ ok: true })
    expect(w.row()!.asaas_key_enc).toBeNull()
  })

  it('refuses while a deposit is waiting', async () => {
    const w = world({ settings: connected, deposits: [{ account_id: ACC, status: 'pending' }] })
    expect(await disconnectAsaas(w.db, w.deps, ACC)).toMatchObject({ ok: false, status: 409 })
    expect(w.row()!.asaas_key_enc).toBe('enc-old')
  })

  it('is a no-op when nothing is connected', async () => {
    const w = world()
    expect(await disconnectAsaas(w.db, w.deps, ACC)).toEqual({ ok: true })
    expect(w.calls).toEqual([])
  })
})

describe('saveDepositRules', () => {
  const rules = { deposit_mode: 'percent' as const, deposit_fixed_cents: null, deposit_percent: 30, hold_minutes: 30 }

  it('turns the deposit on only while the Asaas is connected', async () => {
    const off = world()
    expect(await saveDepositRules(off.db, ACC, rules)).toMatchObject({ ok: false, status: 409 })
    expect(off.row()).toBeUndefined()
    const on = world({ settings: { asaas_env: 'sandbox', asaas_key_enc: 'enc-old', webhook_token_hash: hashToken('d'.repeat(64)) } })
    expect(await saveDepositRules(on.db, ACC, rules)).toEqual({ ok: true })
    expect(on.row()).toMatchObject({ deposit_mode: 'percent', deposit_percent: 30, hold_minutes: 30 })
  })

  it('updates a connected row instead of upserting (Postgres checks the INSERT row, without the key, first)', async () => {
    // Found on the local DB: the upsert always failed "deposit needs a key" for an already connected company.
    const on = world({ settings: { asaas_env: 'sandbox', asaas_key_enc: 'enc-old', webhook_token_hash: hashToken('d'.repeat(64)) } })
    const from = on.db.from.bind(on.db)
    on.db.from = (table: string) => {
      const q = from(table)
      if (table === 'booking_payment_settings') q.upsert = () => { throw new Error('upsert would hit the CHECK in Postgres') }
      return q
    }
    expect(await saveDepositRules(on.db, ACC, rules)).toEqual({ ok: true })
    expect(on.row()).toMatchObject({ deposit_mode: 'percent', asaas_key_enc: 'enc-old' })
  })

  it('"no deposit" can be saved without an Asaas', async () => {
    const w = world()
    expect(await saveDepositRules(w.db, ACC, { deposit_mode: 'none', deposit_fixed_cents: null, deposit_percent: null, hold_minutes: 20 })).toEqual({ ok: true })
    expect(w.row()).toMatchObject({ deposit_mode: 'none', hold_minutes: 20 })
  })
})
