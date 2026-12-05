import { describe, expect, it } from 'vitest'

import { ASAAS_URLS, createTenantAsaas, describeDepositFailure, PIX_KEY_MESSAGE, TenantAsaasError } from './asaas'

interface Call {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}

function fakeFetch(answers: Array<{ status?: number; body?: unknown; text?: string; throws?: boolean }>) {
  const calls: Call[] = []
  const f = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    })
    const a = answers.shift() ?? { status: 200, body: {} }
    if (a.throws) throw new Error('socket hang up')
    const status = a.status ?? 200
    return new Response(a.text ?? (a.body === undefined ? '' : JSON.stringify(a.body)), { status })
  }) as unknown as typeof fetch
  return { f, calls }
}

const KEY = 'aact_SECRET_company_key_123'
const client = (answers: Parameters<typeof fakeFetch>[0], baseUrl: string = ASAAS_URLS.sandbox) => {
  const { f, calls } = fakeFetch(answers)
  return { api: createTenantAsaas({ baseUrl, apiKey: KEY, fetch: f }), calls }
}

describe('createTenantAsaas', () => {
  it('uses the base URL it was given and sends the key only in the access_token header', async () => {
    const { api, calls } = client([{ body: { id: 'cus_1' } }], 'https://api.asaas.com/v3/')
    await api.createCustomer({ name: 'Ana', cpfCnpj: '12345678909', externalReference: 'c1' })
    expect(calls[0].url).toBe('https://api.asaas.com/v3/customers')
    expect(calls[0].headers.access_token).toBe(KEY)
    expect(JSON.stringify(calls[0].body)).not.toContain(KEY)
    expect(calls[0].url).not.toContain(KEY)
  })

  it('knows both environments', () => {
    expect(ASAAS_URLS.production).toBe('https://api.asaas.com/v3')
    expect(ASAAS_URLS.sandbox).toBe('https://api-sandbox.asaas.com/v3')
  })

  it('creates the customer with the CPF (sent to Asaas) and its notifications off', async () => {
    const { api, calls } = client([{ body: { id: 'cus_1' } }])
    expect(await api.createCustomer({ name: 'Ana', cpfCnpj: '12345678909', mobilePhone: '11987654321', externalReference: 'c1' })).toEqual({ id: 'cus_1' })
    expect(calls[0].body).toMatchObject({ name: 'Ana', cpfCnpj: '12345678909', mobilePhone: '11987654321', notificationDisabled: true })
  })

  it('creates a Pix charge due today in reais', async () => {
    const { api, calls } = client([{ body: { id: 'pay_1' } }])
    await api.createPixPayment({ customer: 'cus_1', value: 24, dueDate: '2030-01-07', description: 'Sinal', externalReference: 'ev1' })
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toMatch(/\/payments$/)
    expect(calls[0].body).toMatchObject({ billingType: 'PIX', value: 24, dueDate: '2030-01-07', customer: 'cus_1', externalReference: 'ev1' })
  })

  it('reads the QR code and refuses an incomplete answer', async () => {
    const { api } = client([{ body: { encodedImage: 'QUJD', payload: '000201', expirationDate: '2030-01-08 23:59:59' } }, { body: { encodedImage: 'QUJD' } }])
    expect(await api.getPixQrCode('pay_1')).toMatchObject({ encodedImage: 'QUJD', payload: '000201' })
    await expect(api.getPixQrCode('pay_1')).rejects.toBeInstanceOf(TenantAsaasError)
  })

  it('reads a deleted charge as 200 with deleted: true, whatever the status says', async () => {
    const { api } = client([{ body: { id: 'pay_1', customer: 'cus_1', value: 24, status: 'PENDING', deleted: true } }])
    expect(await api.getPayment('pay_1')).toEqual({ id: 'pay_1', customer: 'cus_1', value: 24, status: 'PENDING', deleted: true, refundInProgress: false })
  })

  it('sees a refund still in progress in the refunds list (finished or cancelled ones do not count)', async () => {
    const base = { id: 'pay_1', customer: 'cus_1', value: 24, status: 'RECEIVED' }
    const { api } = client([
      { body: { ...base, refunds: [{ status: 'AWAITING_CRITICAL_ACTION_AUTHORIZATION', value: 24 }] } },
      { body: { ...base, refunds: [{ status: 'CANCELLED', value: 24 }] } },
      { body: { ...base, refunds: null } },
    ])
    expect((await api.getPayment('pay_1'))?.refundInProgress).toBe(true)
    expect((await api.getPayment('pay_1'))?.refundInProgress).toBe(false)
    expect((await api.getPayment('pay_1'))?.refundInProgress).toBe(false)
  })

  it('answers null for a 404 charge and keeps real errors as errors', async () => {
    const { api } = client([{ status: 404, body: { errors: [{ description: 'not found' }] } }, { status: 500, body: {} }])
    expect(await api.getPayment('pay_1')).toBeNull()
    await expect(api.getPayment('pay_1')).rejects.toMatchObject({ status: 500 })
  })

  it('deletes a charge; deleting twice (200) or a missing one (404) is fine', async () => {
    const { api, calls } = client([{ body: { deleted: true, id: 'pay_1' } }, { body: { deleted: true, id: 'pay_1' } }, { status: 404, body: {} }])
    await api.deletePayment('pay_1')
    await api.deletePayment('pay_1')
    await api.deletePayment('pay_1')
    expect(calls.map((c) => c.method)).toEqual(['DELETE', 'DELETE', 'DELETE'])
  })

  it('a refund is a POST to /refund', async () => {
    const { api, calls } = client([{ body: { id: 'pay_1', status: 'REFUND_REQUESTED' } }])
    await api.refundPayment('pay_1', 'Sinal devolvido')
    expect(calls[0].url).toMatch(/\/payments\/pay_1\/refund$/)
    expect(calls[0].method).toBe('POST')
  })

  it('registers the webhook with the token as authToken and the payment events', async () => {
    const { api, calls } = client([{ body: { id: 'wh_1' } }])
    await api.createWebhook({ name: 'SempreCRM', url: 'https://x.test/api/agendar/pagamento/abc', email: 'a@b.test', authToken: 'tok' })
    expect(calls[0].body).toMatchObject({ authToken: 'tok', enabled: true, apiVersion: 3, url: 'https://x.test/api/agendar/pagamento/abc' })
    expect((calls[0].body as { events: string[] }).events).toEqual(expect.arrayContaining(['PAYMENT_RECEIVED', 'PAYMENT_REFUNDED']))
  })

  it('keeps Asaas descriptions in the error but never the key, the body or the full path id', async () => {
    const { api } = client([{ status: 400, body: { errors: [{ code: 'invalid_object', description: 'O CPF informado é inválido' }] } }])
    const err = (await api.createCustomer({ name: 'Ana', cpfCnpj: '1', externalReference: 'c1' }).catch((e: unknown) => e)) as TenantAsaasError
    expect(err).toBeInstanceOf(TenantAsaasError)
    expect(err.status).toBe(400)
    expect(err.descriptions).toEqual(['O CPF informado é inválido'])
    expect(err.message).not.toContain(KEY)
    expect(err.message).not.toContain('cpfCnpj')
  })

  it('a network failure is an error with status 0 and no details', async () => {
    const { api } = client([{ throws: true }])
    await expect(api.checkKey()).rejects.toMatchObject({ status: 0 })
  })

  it('refuses an id that would change the path', async () => {
    const { api, calls } = client([])
    await expect(api.getPayment('../../customers')).rejects.toBeInstanceOf(TenantAsaasError)
    await expect(api.deletePayment('pay_1/refund')).rejects.toBeInstanceOf(TenantAsaasError)
    expect(calls).toHaveLength(0)
  })

  it('an HTML error page from a proxy is a 502, not a crash', async () => {
    const { api } = client([{ status: 200, text: '<html>oops</html>' }])
    await expect(api.checkKey()).rejects.toMatchObject({ status: 502 })
  })
})

describe('describeDepositFailure', () => {
  it('a missing Pix key is said plainly', () => {
    const e = new TenantAsaasError('x', 400, ['Para criar cobranças Pix é necessário ter uma chave Pix cadastrada.'])
    expect(describeDepositFailure(e, 'charge')).toEqual({ message: PIX_KEY_MESSAGE, pixKey: true })
  })

  it('a QR that cannot be made after the charge was accepted is the same cause', () => {
    expect(describeDepositFailure(new TenantAsaasError('x', 400, ['Não foi possível gerar o QR Code']), 'qr').pixKey).toBe(true)
    expect(describeDepositFailure(new TenantAsaasError('x', 500), 'qr').pixKey).toBe(false)
  })

  it('a refused CPF asks the customer to check it', () => {
    const r = describeDepositFailure(new TenantAsaasError('x', 400, ['O CPF informado é inválido']), 'customer')
    expect(r.message).toMatch(/CPF/)
    expect(r.pixKey).toBe(false)
  })

  it('a revoked key is "unavailable", without telling the customer why', () => {
    expect(describeDepositFailure(new TenantAsaasError('x', 401), 'charge').message).toMatch(/indisponível/)
  })

  it('anything else is a generic retry message that leaks nothing', () => {
    const r = describeDepositFailure(new Error(`boom ${KEY}`), 'charge')
    expect(r.message).toMatch(/Tente novamente/)
    expect(r.message).not.toContain(KEY)
  })
})
