import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  conversationChannel,
  engineSendViaQr,
  mimeFromUrl,
  renderInteractiveAsText,
  renderTemplateBody,
} from './qr-engine-send'
import { isGatewayThrottled } from './qr-gateway'
import { isUncertainSend } from './uncertain-send'
import { withBulkSendBudget } from './send-budget'

// ------------------------------------------------------------
// Engine-side QR helpers: the text fallbacks for templates and
// interactive prompts, and the gateway send + persistence.
// ------------------------------------------------------------

describe('renderInteractiveAsText', () => {
  it('numbers the options and keeps header/footer', () => {
    expect(
      renderInteractiveAsText({
        headerText: 'Atendimento',
        bodyText: 'Como podemos ajudar?',
        options: ['Vendas', 'Suporte', 'Financeiro'],
        footerText: 'Responda com o número',
      }),
    ).toBe(
      '*Atendimento*\n\nComo podemos ajudar?\n\n1. Vendas\n2. Suporte\n3. Financeiro\n\n_Responda com o número_',
    )
  })

  it('works with body only', () => {
    expect(renderInteractiveAsText({ bodyText: 'Oi', options: [] })).toBe('Oi')
  })
})

describe('renderTemplateBody', () => {
  it('substitutes positional params and blanks missing ones', () => {
    expect(renderTemplateBody('Olá {{1}}, seu pedido {{2}} saiu. {{3}}', ['Ana', '#9'])).toBe(
      'Olá Ana, seu pedido #9 saiu. ',
    )
  })
})

describe('mimeFromUrl', () => {
  it('reads the extension and falls back per kind', () => {
    expect(mimeFromUrl('image', 'https://x/a.png')).toBe('image/png')
    expect(mimeFromUrl('document', 'https://x/a?b=1', 'nota.pdf')).toBe('application/pdf')
    expect(mimeFromUrl('audio', 'https://x/voice')).toBe('audio/ogg')
    expect(mimeFromUrl('document', 'https://x/blob')).toBe('application/octet-stream')
  })
})

function makeDb(state: {
  channel?: string | null
  contact?: { id: string; phone: string } | null
  inserted: Record<string, unknown>[]
  updates: Record<string, unknown>[]
}) {
  function builder(table: string) {
    const ops = { type: 'select' as string, payload: undefined as Record<string, unknown> | undefined }
    const filters: [string, unknown][] = []
    const b: Record<string, unknown> = {
      select: () => b,
      insert: (p: Record<string, unknown>) => ((ops.type = 'insert'), (ops.payload = p), b),
      update: (p: Record<string, unknown>) => ((ops.type = 'update'), (ops.payload = p), b),
      eq: (c: string, v: unknown) => (filters.push([c, v]), b),
      limit: () => b,
      maybeSingle: () => Promise.resolve(resolve()),
      then: (onF: (v: unknown) => unknown) => Promise.resolve(resolve()).then(onF),
    }
    function resolve() {
      if (table === 'conversations' && ops.type === 'select') {
        return { data: state.channel === undefined ? null : { channel: state.channel }, error: null }
      }
      if (table === 'conversations' && ops.type === 'update') {
        state.updates.push({ ...(ops.payload ?? {}), __filters: filters })
        return { data: null, error: null }
      }
      if (table === 'contacts') return { data: state.contact ?? null, error: null }
      if (table === 'messages' && ops.type === 'insert') {
        state.inserted.push(ops.payload ?? {})
        return { data: null, error: null }
      }
      return { data: null, error: null }
    }
    return b
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { from: (t: string) => builder(t) } as any
}

describe('conversationChannel', () => {
  it('returns qr / official and defaults a null channel to official', async () => {
    expect(await conversationChannel(makeDb({ channel: 'qr', inserted: [], updates: [] }), 'c')).toBe('qr')
    expect(await conversationChannel(makeDb({ channel: 'official', inserted: [], updates: [] }), 'c')).toBe('official')
    expect(await conversationChannel(makeDb({ channel: null, inserted: [], updates: [] }), 'c')).toBe('official')
  })

  it('returns the real Instagram / Messenger channel', async () => {
    expect(await conversationChannel(makeDb({ channel: 'instagram', inserted: [], updates: [] }), 'c')).toBe('instagram')
    expect(await conversationChannel(makeDb({ channel: 'messenger', inserted: [], updates: [] }), 'c')).toBe('messenger')
  })

  it('fails closed on a read error or a missing row instead of guessing official', async () => {
    const failing = (result: unknown) =>
      ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }) }) as never
    await expect(conversationChannel(failing({ data: null, error: { message: 'down' } }), 'c')).rejects.toThrow(/could not be determined/)
    await expect(conversationChannel(failing({ data: null, error: null }), 'c')).rejects.toThrow(/could not be determined/)
  })
})

describe('engineSendViaQr', () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    process.env.WA_GATEWAY_URL = 'http://gateway.test:3201'
    process.env.WA_GATEWAY_SECRET = 'shh'
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockReset()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('sends through the gateway and persists a bot row on the qr channel', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message_id: 'B-1' }), { status: 200 }),
    )
    const state = {
      channel: 'qr',
      contact: { id: 'c-1', phone: '+55 (11) 99999-0000' },
      inserted: [] as Record<string, unknown>[],
      updates: [] as Record<string, unknown>[],
    }
    const res = await engineSendViaQr(makeDb(state), {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'c-1',
      text: 'Bem-vindo!',
      contentType: 'text',
    })
    expect(res).toEqual({ whatsapp_message_id: 'B-1' })
    expect(fetchMock.mock.calls[0][0]).toBe('http://gateway.test:3201/sessions/acct-1/send')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      to: '5511999990000',
      priority: 'bulk',
      max_wait_ms: 15_000,
      text: 'Bem-vindo!',
    })
    expect(state.inserted[0]).toMatchObject({
      sender_type: 'bot',
      content_type: 'text',
      content_text: 'Bem-vindo!',
      message_id: 'B-1',
      channel: 'qr',
    })
    expect(state.updates[0]).toMatchObject({ last_message_text: 'Bem-vindo!' })
    expect(state.updates[0].__filters).toContainEqual(['account_id', 'acct-1'])
  })

  it('a scheduled agent message is persisted as that agent, not as a bot', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message_id: 'B-2' }), { status: 200 }))
    const state = {
      channel: 'qr',
      contact: { id: 'c-1', phone: '5511999990000' },
      inserted: [] as Record<string, unknown>[],
      updates: [] as Record<string, unknown>[],
    }
    await engineSendViaQr(makeDb(state), {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'c-1',
      text: 'Agendada',
      contentType: 'text',
      agentId: 'user-9',
    })
    expect(state.inserted[0]).toMatchObject({ sender_type: 'agent', sender_id: 'user-9', origin: null, channel: 'qr' })
  })

  it('agent name line: the gateway gets it, the row and the preview keep the plain text', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message_id: 'B-3' }), { status: 200 }))
    const state = {
      channel: 'qr',
      contact: { id: 'c-1', phone: '5511999990000' },
      inserted: [] as Record<string, unknown>[],
      updates: [] as Record<string, unknown>[],
    }
    await engineSendViaQr(makeDb(state), {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'c-1',
      text: '*Ana:*\nAgendada',
      storedText: 'Agendada',
      contentType: 'text',
      agentId: 'user-9',
    })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).text).toBe('*Ana:*\nAgendada')
    expect(state.inserted[0]).toMatchObject({ content_text: 'Agendada' })
    expect(state.updates[0]).toMatchObject({ last_message_text: 'Agendada' })
  })

  it('refuses a conversation outside the account/contact before sending', async () => {
    // No conversation row matches id + account_id + contact_id.
    const state = { contact: { id: 'c-1', phone: '5511999990000' }, inserted: [], updates: [] }
    await expect(
      engineSendViaQr(makeDb(state), {
        accountId: 'acct-1',
        conversationId: 'conv-of-other-tenant',
        contactId: 'c-1',
        text: 'x',
        contentType: 'text',
      }),
    ).rejects.toThrow(/conversation not found/)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.inserted).toHaveLength(0)
    expect(state.updates).toHaveLength(0)
  })

  it('refuses a contact outside the account', async () => {
    const state = { contact: null, inserted: [], updates: [] }
    await expect(
      engineSendViaQr(makeDb(state), {
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'c-x',
        text: 'x',
        contentType: 'text',
      }),
    ).rejects.toThrow(/contact not found/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('inside a spent cron budget a bulk send is refused as throttled without calling the gateway', async () => {
    const state = {
      channel: 'qr',
      contact: { id: 'c-1', phone: '+55 (11) 99999-0000' },
      inserted: [] as Record<string, unknown>[],
      updates: [] as Record<string, unknown>[],
    }
    const err = await withBulkSendBudget(0, () =>
      engineSendViaQr(makeDb(state), {
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'c-1',
        text: 'oi',
        contentType: 'text',
      }),
    ).catch((e: unknown) => e)
    expect(isGatewayThrottled(err)).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a gateway 429 throttled is a retryable GatewayRequestError, not an outage, and persists nothing', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'throttled', message: 'fila cheia' }), { status: 429 }),
    )
    const state = {
      channel: 'qr',
      contact: { id: 'c-1', phone: '+55 (11) 99999-0000' },
      inserted: [] as Record<string, unknown>[],
      updates: [] as Record<string, unknown>[],
    }
    const err = await engineSendViaQr(makeDb(state), {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'c-1',
      text: 'oi',
      contentType: 'text',
    }).catch((e: unknown) => e)
    expect(isGatewayThrottled(err)).toBe(true)
    expect(isUncertainSend(err)).toBe(false)
    expect(state.inserted).toEqual([])
  })

  it('surfaces a gateway outage as an error without persisting', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    const state = { channel: 'qr', contact: { id: 'c-1', phone: '5511999990000' }, inserted: [], updates: [] }
    await expect(
      engineSendViaQr(makeDb(state), {
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'c-1',
        text: 'x',
        contentType: 'text',
      }),
    ).rejects.toThrow(/gateway/i)
    expect(state.inserted).toHaveLength(0)
  })

  describe('send_media (flows / automations)', () => {
    beforeEach(() => {
      vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '/supabase')
      vi.stubEnv('SUPABASE_INTERNAL_URL', 'http://kong.internal:8000')
    })
    afterEach(() => vi.unstubAllEnvs())

    const send = (url: string, state = { channel: 'qr', contact: { id: 'c-1', phone: '5511999990000' }, inserted: [] as Record<string, unknown>[], updates: [] }) =>
      engineSendViaQr(makeDb(state), {
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'c-1',
        media: { url, mimetype: 'application/pdf', filename: 'a.pdf' },
        contentType: 'document',
      })

    it('own flow-media object → internal storage URL to the gateway, stored form in the row', async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message_id: 'B-9' }), { status: 200 }))
      const state = { channel: 'qr', contact: { id: 'c-1', phone: '5511999990000' }, inserted: [] as Record<string, unknown>[], updates: [] }
      const stored = '/supabase/storage/v1/object/public/flow-media/account-acct-1/1-a.pdf'
      await send(stored, state)
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).media.url).toBe(
        'http://kong.internal:8000/storage/v1/object/public/flow-media/account-acct-1/1-a.pdf',
      )
      expect(state.inserted[0]).toMatchObject({ media_url: stored })
    })

    it.each([
      './.env',
      '//etc/passwd',
      'file:///etc/passwd',
      'http://169.254.169.254/latest/meta-data/',
      'https://evil.example/a.pdf',
      '/supabase/storage/v1/object/public/flow-media/account-outra/1-a.pdf',
      '/supabase/../rest/v1/contacts',
    ])('refuses %s with status 400 and never calls the gateway', async (url) => {
      await expect(send(url)).rejects.toMatchObject({ status: 400, code: 'invalid_media_url' })
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })
})
