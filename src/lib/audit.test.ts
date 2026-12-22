import { describe, expect, it, vi } from 'vitest'

import {
  AUDIT_ACTIONS,
  AUDIT_ACTION_LABELS,
  AUDIT_ACTION_LIST,
  AUDIT_METADATA_MAX_BYTES,
  CLIENT_AUDIT_ACTIONS,
  auditActionLabel,
  isAuditAction,
  logAudit,
  sanitizeAuditMetadata,
  sanitizeClientAuditMetadata,
} from './audit'

type Row = Record<string, unknown>

function makeAdmin(opts: { insertError?: { message: string } | null; profile?: Row | null; throwOnInsert?: boolean } = {}) {
  const inserted: Row[] = []
  const admin = {
    from(table: string) {
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: opts.profile ?? null, error: null }),
            }),
          }),
        }
      }
      if (table === 'audit_log') {
        return {
          insert: async (row: Row) => {
            if (opts.throwOnInsert) throw new Error('boom')
            inserted.push(row)
            return { error: opts.insertError ?? null }
          },
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { admin: admin as any, inserted }
}

describe('audit catalogue', () => {
  it('has a label in both languages for every action', () => {
    for (const action of AUDIT_ACTION_LIST) {
      expect(AUDIT_ACTION_LABELS['pt-BR'][action]).toBeTruthy()
      expect(AUDIT_ACTION_LABELS['en-US'][action]).toBeTruthy()
    }
    expect(Object.keys(AUDIT_ACTION_LABELS['pt-BR'])).toHaveLength(AUDIT_ACTION_LIST.length)
  })

  it('contains the 22 spec actions plus account.registration_updated (042)', () => {
    expect(AUDIT_ACTION_LIST).toHaveLength(53)
    expect(AUDIT_ACTION_LIST).toContain('account.registration_updated')
    expect(AUDIT_ACTION_LIST).toContain('member.role_changed')
    expect(AUDIT_ACTION_LIST).toContain('plan.changed')
    expect(AUDIT_ACTION_LIST).toContain('mfa.disabled')
    expect(AUDIT_ACTION_LIST).toContain('ai.knowledge_changed')
    expect(AUDIT_ACTION_LIST).toContain('billing.checkout')
    expect(AUDIT_ACTION_LIST).toContain('ai.agents_changed')
    expect(AUDIT_ACTION_LIST).toContain('meta_channel.taken_over')
    expect(AUDIT_ACTION_LIST).toContain('meta_channel.lost')
    for (const a of ['booking.payments_connected', 'booking.payments_disconnected', 'booking.deposit_settings_updated', 'booking.closed', 'booking.reopened', 'booking.deposit_refunded', 'booking.deposit_kept', 'booking.deposit_refund_failed', 'booking.contact_signed_out']) {
      expect(AUDIT_ACTION_LIST).toContain(a)
    }
  })

  it('isAuditAction accepts catalogue keys only', () => {
    expect(isAuditAction('contact.deleted')).toBe(true)
    expect(isAuditAction('contact.made_up')).toBe(false)
    expect(isAuditAction(42)).toBe(false)
    expect(isAuditAction(null)).toBe(false)
  })

  it('auditActionLabel falls back to the raw key for unknown actions', () => {
    expect(auditActionLabel('member.removed', 'pt-BR')).toBe('Membro removido')
    expect(auditActionLabel('member.removed', 'en-US')).toBe('Member removed')
    expect(auditActionLabel('weird.action', 'pt-BR')).toBe('weird.action')
  })

  it('client-recordable actions are a strict subset that excludes server-owned ones', () => {
    for (const a of CLIENT_AUDIT_ACTIONS) expect(isAuditAction(a)).toBe(true)
    expect(CLIENT_AUDIT_ACTIONS.has(AUDIT_ACTIONS.PLAN_CHANGED)).toBe(false)
    expect(CLIENT_AUDIT_ACTIONS.has(AUDIT_ACTIONS.MEMBER_ROLE_CHANGED)).toBe(false)
    expect(CLIENT_AUDIT_ACTIONS.has(AUDIT_ACTIONS.CONTACT_DELETED)).toBe(true)
  })
})

describe('sanitizeAuditMetadata', () => {
  it('returns {} for non-objects', () => {
    expect(sanitizeAuditMetadata(null)).toEqual({})
    expect(sanitizeAuditMetadata('x')).toEqual({})
    expect(sanitizeAuditMetadata([1, 2])).toEqual({})
  })

  it('deep-copies plain objects and drops undefined/functions', () => {
    const out = sanitizeAuditMetadata({ a: 1, b: undefined, c: () => 1, d: { e: 'x' } })
    expect(out).toEqual({ a: 1, d: { e: 'x' } })
  })

  it('replaces oversize payloads with a marker', () => {
    const big = { blob: 'x'.repeat(AUDIT_METADATA_MAX_BYTES + 10) }
    const out = sanitizeAuditMetadata(big)
    expect(out.truncated).toBe(true)
    expect(typeof out.bytes).toBe('number')
  })
})

describe('logAudit', () => {
  it('writes the row and resolves the actor name from profiles', async () => {
    const { admin, inserted } = makeAdmin({ profile: { full_name: 'Ana', email: 'ana@x.com' } })
    const ok = await logAudit(admin, {
      accountId: 'acc-1',
      actorUserId: 'user-1',
      action: AUDIT_ACTIONS.MEMBER_ROLE_CHANGED,
      entityType: 'member',
      entityId: 'user-2',
      metadata: { from: 'agent', to: 'admin' },
    })
    expect(ok).toBe(true)
    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({
      account_id: 'acc-1',
      actor_user_id: 'user-1',
      actor_name: 'Ana',
      action: 'member.role_changed',
      entity_type: 'member',
      entity_id: 'user-2',
      metadata: { from: 'agent', to: 'admin' },
    })
  })

  it('uses the explicit actor name and null actor for platform actions', async () => {
    const { admin, inserted } = makeAdmin()
    await logAudit(admin, {
      accountId: 'acc-1',
      actorUserId: null,
      actorName: 'Platform admin',
      action: AUDIT_ACTIONS.PLAN_CHANGED,
      entityType: 'plan',
    })
    expect(inserted[0]).toMatchObject({
      actor_user_id: null,
      actor_name: 'Platform admin',
      entity_id: null,
      metadata: {},
    })
  })

  it('never throws — insert error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin } = makeAdmin({ insertError: { message: 'relation missing' } })
    const ok = await logAudit(admin, {
      accountId: 'acc-1',
      actorUserId: null,
      action: AUDIT_ACTIONS.ACCOUNT_RENAMED,
      entityType: 'account',
    })
    expect(ok).toBe(false)
    expect(spy).toHaveBeenCalled()
  })

  it('never throws — client throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin } = makeAdmin({ throwOnInsert: true })
    await expect(
      logAudit(admin, {
        accountId: 'acc-1',
        actorUserId: null,
        action: AUDIT_ACTIONS.ACCOUNT_RENAMED,
        entityType: 'account',
      }),
    ).resolves.toBe(false)
  })

  it('refuses actions outside the catalogue', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin, inserted } = makeAdmin()
    const ok = await logAudit(admin, {
      accountId: 'acc-1',
      actorUserId: null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      action: 'nope.nope' as any,
      entityType: 'account',
    })
    expect(ok).toBe(false)
    expect(inserted).toHaveLength(0)
  })
})

describe('sanitizeClientAuditMetadata', () => {
  it('keeps only the allowlisted scalar fields for the action', () => {
    expect(
      sanitizeClientAuditMetadata(AUDIT_ACTIONS.DEAL_DELETED, {
        name: 'Deal',
        value: 10,
        contact_id: null,
        note: 'admin approved a refund of R$ 10.000',
        nested: { a: 1 },
      }),
    ).toEqual({ name: 'Deal', value: 10, contact_id: null })
  })

  it('drops objects as values, clips strings and bounds ids', () => {
    const out = sanitizeClientAuditMetadata(AUDIT_ACTIONS.CONTACT_DELETED, {
      contact_name: { evil: true },
      phone: 'x'.repeat(5000),
      ids: [...Array.from({ length: 500 }, (_, i) => `id-${i}`), 42, 'y'.repeat(100)],
      bulk: true,
    })
    expect(out.contact_name).toBeUndefined()
    expect((out.phone as string).length).toBe(200)
    expect((out.ids as string[]).length).toBe(200)
    expect(out.bulk).toBe(true)
  })

  it('returns {} for non-objects', () => {
    expect(sanitizeClientAuditMetadata(AUDIT_ACTIONS.COMPANY_DELETED, 'x')).toEqual({})
    expect(sanitizeClientAuditMetadata(AUDIT_ACTIONS.COMPANY_DELETED, [1])).toEqual({})
  })
})
