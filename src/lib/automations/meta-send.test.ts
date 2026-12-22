import { beforeEach, describe, expect, it, vi } from 'vitest'

// ------------------------------------------------------------
// Automation template sends persist the substituted body (wacrm #483).
// Before, content_text was unconditionally null, so every automation
// template send rendered as an empty inbox bubble.
// ------------------------------------------------------------

const h = vi.hoisted(() => ({
  templates: [] as Record<string, unknown>[],
  inserts: [] as { table: string; row: Record<string, unknown> }[],
  updates: [] as { table: string; row: Record<string, unknown> }[],
  assertConversationOwned: vi.fn(async () => {}),
  writable: true,
  sendTemplateMessage: vi.fn<(...a: unknown[]) => Promise<{ messageId: string }>>(async () => ({
    messageId: 'wamid.TPL',
  })),
}))

vi.mock('@/lib/plans-server', () => ({ accountIsWritable: async () => h.writable }))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.TXT' })),
  sendTemplateMessage: (...a: unknown[]) => h.sendTemplateMessage(...a),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'token' }))
vi.mock('@/lib/whatsapp/qr-engine-send', () => ({
  assertConversationOwned: (...a: unknown[]) => h.assertConversationOwned(...(a as [])),
  conversationChannel: vi.fn(async () => 'official'),
  engineSendViaQr: vi.fn(),
  loadTemplateBody: vi.fn(),
  renderTemplateBody: vi.fn(),
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      let op: 'select' | 'insert' | 'update' = 'select'
      let row: Record<string, unknown> = {}
      const resolve = () => {
        if (op === 'insert') {
          h.inserts.push({ table, row })
          return { data: null, error: null }
        }
        if (op === 'update') {
          h.updates.push({ table, row })
          return { data: null, error: null }
        }
        if (table === 'contacts') return { data: { id: 'c-1', phone: '5511999990000' }, error: null }
        if (table === 'whatsapp_config')
          return { data: { phone_number_id: 'pn-1', access_token: 'enc' }, error: null }
        if (table === 'message_templates') return { data: h.templates, error: null }
        return { data: null, error: null }
      }
      const b: Record<string, unknown> = {
        select: () => b,
        eq: () => b,
        insert: (r: Record<string, unknown>) => ((op = 'insert'), (row = r), b),
        update: (r: Record<string, unknown>) => ((op = 'update'), (row = r), b),
        maybeSingle: async () => resolve(),
        single: async () => resolve(),
        then: (f: (v: unknown) => unknown, r?: (e: unknown) => unknown) =>
          Promise.resolve(resolve()).then(f, r),
      }
      return b
    },
  }),
}))

import { conversationChannel, engineSendViaQr } from '@/lib/whatsapp/qr-engine-send'
import { sendTextMessage } from '@/lib/whatsapp/meta-api'
import { AccountReadOnlyError } from '@/lib/billing/read-only'
import { engineSendText, engineSendTemplate } from './meta-send'

const ARGS = {
  accountId: 'acct-1',
  userId: 'u-1',
  conversationId: 'conv-1',
  contactId: 'c-1',
  templateName: 'boas_vindas',
  language: 'pt_BR',
  params: ['Maria'],
}

beforeEach(() => {
  h.writable = true
  h.templates = []
  h.inserts = []
  h.updates = []
  h.sendTemplateMessage.mockClear()
  h.assertConversationOwned.mockReset()
  h.assertConversationOwned.mockImplementation(async () => {})
})

describe('engineSendTemplate — tenant scope', () => {
  it('refuses a conversation of another account/contact before calling Meta', async () => {
    h.assertConversationOwned.mockRejectedValueOnce(new Error('conversation not found for this account/contact'))
    await expect(engineSendTemplate(ARGS)).rejects.toThrow(/conversation not found/)
    expect(h.assertConversationOwned).toHaveBeenCalledWith(expect.anything(), 'acct-1', 'c-1', 'conv-1')
    expect(h.sendTemplateMessage).not.toHaveBeenCalled()
    expect(h.inserts).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })
})

describe('engineSendTemplate — body persistence (wacrm #483)', () => {
  it('stores the rendered body and uses it as the conversation preview', async () => {
    h.templates = [
      {
        id: 't-1',
        user_id: 'u-1',
        name: 'boas_vindas',
        language: 'pt_BR',
        body_text: 'Oi {{1}}, bem-vinda!',
      },
    ]
    await engineSendTemplate(ARGS)

    const msg = h.inserts.find((i) => i.table === 'messages')?.row
    expect(msg).toMatchObject({
      sender_type: 'bot',
      content_type: 'template',
      content_text: 'Oi Maria, bem-vinda!',
      template_name: 'boas_vindas',
      message_id: 'wamid.TPL',
    })
    expect(h.updates.find((u) => u.table === 'conversations')?.row).toMatchObject({
      last_message_text: 'Oi Maria, bem-vinda!',
    })
    // The Meta wire payload is unchanged on this path.
    expect(h.sendTemplateMessage).toHaveBeenCalledWith(
      expect.objectContaining({ templateName: 'boas_vindas', language: 'pt_BR', params: ['Maria'] }),
    )
  })

  it('falls back to the template tag when the account has no local row', async () => {
    await engineSendTemplate(ARGS)
    expect(h.inserts.find((i) => i.table === 'messages')?.row).toMatchObject({ content_text: null })
    expect(h.updates.find((u) => u.table === 'conversations')?.row).toMatchObject({
      last_message_text: '[template:boas_vindas]',
    })
  })
})

describe('engineSendTemplate — webhook stub (migration 053)', () => {
  it('refuses a needs_sync template before calling Meta', async () => {
    h.templates = [
      { id: 't-1', user_id: 'u-1', name: 'boas_vindas', language: 'pt_BR', body_text: '', needs_sync: true },
    ]
    await expect(engineSendTemplate(ARGS)).rejects.toThrow(/Sync from Meta/)
    expect(h.sendTemplateMessage).not.toHaveBeenCalled()
    expect(h.inserts).toHaveLength(0)
  })
})

describe('engineSendText — agent name line (scheduled message)', () => {
  it('official: Meta gets the name line, the row and the preview keep the plain text', async () => {
    await engineSendText({ accountId: 'acct-1', userId: 'u-1', conversationId: 'conv-1', contactId: 'c-1', text: '*Ana:*\noi', storedText: 'oi', agentId: 'u-1' })
    expect(sendTextMessage).toHaveBeenCalledWith(expect.objectContaining({ text: '*Ana:*\noi' }))
    expect(h.inserts.find((i) => i.table === 'messages')?.row).toMatchObject({ content_text: 'oi', sender_type: 'agent' })
    expect(h.updates.find((u) => u.table === 'conversations')?.row).toMatchObject({ last_message_text: 'oi' })
  })

  it('QR: the stored text is handed to the gateway sender', async () => {
    vi.mocked(conversationChannel).mockResolvedValueOnce('qr')
    vi.mocked(engineSendViaQr).mockResolvedValueOnce({ whatsapp_message_id: 'w' })
    await engineSendText({ accountId: 'acct-1', userId: 'u-1', conversationId: 'conv-1', contactId: 'c-1', text: '*Ana:*\noi', storedText: 'oi', agentId: 'u-1' })
    expect(engineSendViaQr).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ text: '*Ana:*\noi', storedText: 'oi' }))
  })
})

describe('engineSendText — QR priority', () => {
  const TEXT = { accountId: 'acct-1', userId: 'u-1', conversationId: 'conv-1', contactId: 'c-1', text: 'oi' }

  it('passes an explicit interactive priority to the gateway send', async () => {
    vi.mocked(conversationChannel).mockResolvedValueOnce('qr')
    vi.mocked(engineSendViaQr).mockResolvedValueOnce({ whatsapp_message_id: 'w' })
    await engineSendText({ ...TEXT, priority: 'interactive' })
    expect(engineSendViaQr).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ priority: 'interactive' }))
  })

  it('leaves the priority unset (bulk by default) for callers that do not ask', async () => {
    vi.mocked(conversationChannel).mockResolvedValueOnce('qr')
    vi.mocked(engineSendViaQr).mockResolvedValueOnce({ whatsapp_message_id: 'w' })
    await engineSendText(TEXT)
    expect(vi.mocked(engineSendViaQr).mock.calls.at(-1)?.[1]).not.toHaveProperty('priority')
  })

  it('sends a scheduled human message (agentId) as interactive — never paced like an automation', async () => {
    vi.mocked(conversationChannel).mockResolvedValueOnce('qr')
    vi.mocked(engineSendViaQr).mockResolvedValueOnce({ whatsapp_message_id: 'w' })
    await engineSendText({ ...TEXT, agentId: 'agent-1' })
    expect(engineSendViaQr).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ priority: 'interactive', agentId: 'agent-1' }),
    )
  })
})

describe('engine senders — read-only / blocked account', () => {
  it('refuses text and template sends before touching Meta, the channel or the database', async () => {
    h.writable = false
    await expect(engineSendText({ accountId: 'acct-1', userId: 'u-1', conversationId: 'conv-1', contactId: 'c-1', text: 'oi' })).rejects.toBeInstanceOf(AccountReadOnlyError)
    await expect(engineSendTemplate(ARGS)).rejects.toBeInstanceOf(AccountReadOnlyError)
    expect(conversationChannel).not.toHaveBeenCalled()
    expect(h.sendTemplateMessage).not.toHaveBeenCalled()
    expect(h.inserts).toHaveLength(0)
  })
})
