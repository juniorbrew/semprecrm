// ============================================================
// Asaas client for a COMPANY's own account (the deposit money goes straight to it).
//
// Not the platform's client (src/lib/billing/asaas.ts, bound to env vars): this one takes the
// base URL and the company's key as arguments. The key travels only in the `access_token`
// header; it is never put in a message, a log line or an error. Errors keep the status and
// Asaas' own descriptions (no secrets in them), never the request.
//
//   production  https://api.asaas.com/v3
//   sandbox     https://api-sandbox.asaas.com/v3
// ============================================================

import type { AsaasPaymentView } from './core'

export const ASAAS_URLS = {
  production: 'https://api.asaas.com/v3',
  sandbox: 'https://api-sandbox.asaas.com/v3',
} as const
export type AsaasEnv = keyof typeof ASAAS_URLS

export function isAsaasEnv(value: unknown): value is AsaasEnv {
  return value === 'production' || value === 'sandbox'
}

export class TenantAsaasError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Asaas' own `errors[].description` texts. */
    readonly descriptions: string[] = [],
  ) {
    super(message)
    this.name = 'TenantAsaasError'
  }
}

export interface AsaasPixQr {
  /** PNG in base64. */
  encodedImage: string
  /** The Pix copy-and-paste text. */
  payload: string
  expirationDate?: string
}

export const WEBHOOK_EVENTS = [
  'PAYMENT_CONFIRMED',
  'PAYMENT_RECEIVED',
  'PAYMENT_REFUNDED',
  'PAYMENT_DELETED',
  'PAYMENT_OVERDUE',
  'PAYMENT_REFUND_IN_PROGRESS',
] as const

export interface TenantAsaas {
  /** Throws when the key is not valid for this environment. */
  checkKey(): Promise<void>
  createCustomer(input: { name: string; cpfCnpj: string; mobilePhone?: string | null; externalReference: string }): Promise<{ id: string }>
  createPixPayment(input: { customer: string; value: number; dueDate: string; description: string; externalReference: string }): Promise<{ id: string }>
  getPixQrCode(paymentId: string): Promise<AsaasPixQr>
  /** null = 404. A deleted charge answers 200 with `deleted: true`. */
  getPayment(paymentId: string): Promise<AsaasPaymentView | null>
  /** Deleting twice also answers 200; a 404 is treated the same way. */
  deletePayment(paymentId: string): Promise<void>
  /** A monthly Pix subscription (migration 121): Asaas makes a charge every month from `nextDueDate` on. */
  createSubscription(input: { customer: string; value: number; nextDueDate: string; description: string; externalReference: string }): Promise<{ id: string }>
  /** The charges Asaas made for a subscription (the first one is the one the customer pays to start). */
  listSubscriptionPayments(subscriptionId: string): Promise<{ id: string }[]>
  /** Cancels the subscription and its charges not paid yet; a 404 (already gone) counts as done. */
  deleteSubscription(subscriptionId: string): Promise<void>
  refundPayment(paymentId: string, description: string): Promise<void>
  createWebhook(input: { name: string; url: string; email: string; authToken: string }): Promise<{ id: string }>
  deleteWebhook(webhookId: string): Promise<void>
}

export interface TenantAsaasOptions {
  baseUrl: string
  apiKey: string
  fetch?: typeof fetch
  timeoutMs?: number
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** Ids come from Asaas or from our own rows; this keeps a odd value out of the URL path. */
function safeId(id: string): string {
  if (!ID_RE.test(id)) throw new TenantAsaasError('Asaas id is not valid', 400)
  return id
}

export function createTenantAsaas(opts: TenantAsaasOptions): TenantAsaas {
  const doFetch = opts.fetch ?? fetch
  const base = opts.baseUrl.replace(/\/+$/, '')

  async function request<T>(path: string, init: { method?: string; body?: unknown } = {}, accept404 = false): Promise<T | null> {
    const method = init.method ?? 'GET'
    const label = `Asaas ${method} ${path.split('?')[0].replace(/\/[A-Za-z0-9_-]{8,}/g, '/:id')}`
    let res: Response
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { access_token: opts.apiKey, 'content-type': 'application/json', 'user-agent': 'SempreCRM' },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
        cache: 'no-store',
      })
    } catch {
      throw new TenantAsaasError(`${label} failed (no answer)`, 0)
    }
    const text = await res.text()
    let data: unknown = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      if (res.ok) throw new TenantAsaasError(`${label} returned non-JSON`, 502)
    }
    if (res.status === 404 && accept404) return null
    if (!res.ok) {
      const errors = (data as { errors?: { description?: unknown }[] } | null)?.errors ?? []
      const descriptions = errors.map((e) => (typeof e?.description === 'string' ? e.description : '')).filter(Boolean)
      throw new TenantAsaasError(`${label} failed (${res.status})`, res.status, descriptions)
    }
    return data as T
  }

  const need = <T>(v: T | null, what: string): T => {
    if (v === null || v === undefined) throw new TenantAsaasError(`${what} came back empty`, 502)
    return v
  }
  const idOf = (v: { id?: unknown } | null, what: string): { id: string } => {
    const id = need(v, what).id
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new TenantAsaasError(`${what} has no valid id`, 502)
    return { id }
  }

  return {
    async checkKey() {
      await request('/myAccount/status')
    },
    async createCustomer(input) {
      return idOf(
        await request<{ id?: unknown }>('/customers', {
          method: 'POST',
          body: {
            name: input.name,
            cpfCnpj: input.cpfCnpj,
            ...(input.mobilePhone ? { mobilePhone: input.mobilePhone } : {}),
            externalReference: input.externalReference,
            // The company's customer is not in Asaas' mailing list: no e-mail / SMS from Asaas.
            notificationDisabled: true,
          },
        }),
        'customer',
      )
    },
    async createPixPayment(input) {
      return idOf(
        await request<{ id?: unknown }>('/payments', {
          method: 'POST',
          body: {
            customer: input.customer,
            billingType: 'PIX',
            value: input.value,
            dueDate: input.dueDate,
            description: input.description,
            externalReference: input.externalReference,
          },
        }),
        'payment',
      )
    },
    async getPixQrCode(paymentId) {
      const qr = need(await request<Partial<AsaasPixQr>>(`/payments/${safeId(paymentId)}/pixQrCode`), 'pix QR code')
      if (typeof qr.encodedImage !== 'string' || typeof qr.payload !== 'string' || !qr.payload) {
        throw new TenantAsaasError('pix QR code is incomplete', 502)
      }
      return { encodedImage: qr.encodedImage, payload: qr.payload, expirationDate: qr.expirationDate }
    },
    async getPayment(paymentId) {
      const p = await request<{ id?: unknown; customer?: unknown; value?: unknown; status?: unknown; deleted?: unknown; refunds?: unknown; externalReference?: unknown; subscription?: unknown; dueDate?: unknown }>(`/payments/${safeId(paymentId)}`, {}, true)
      if (!p) return null
      return {
        id: typeof p.id === 'string' ? p.id : '',
        customer: typeof p.customer === 'string' ? p.customer : null,
        value: typeof p.value === 'number' ? p.value : Number.NaN,
        status: typeof p.status === 'string' ? p.status : '',
        deleted: p.deleted === true,
        ...(typeof p.externalReference === 'string' ? { externalReference: p.externalReference } : {}),
        ...(typeof p.subscription === 'string' ? { subscription: p.subscription } : {}),
        ...(typeof p.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.dueDate) ? { dueDate: p.dueDate } : {}),
        refundInProgress:
          Array.isArray(p.refunds) &&
          p.refunds.some((r: { status?: unknown } | null) => !!r && r.status !== 'DONE' && r.status !== 'CANCELLED'),
      }
    },
    async deletePayment(paymentId) {
      await request(`/payments/${safeId(paymentId)}`, { method: 'DELETE' }, true)
    },
    async createSubscription(input) {
      return idOf(
        await request<{ id?: unknown }>('/subscriptions', {
          method: 'POST',
          body: {
            customer: input.customer,
            billingType: 'PIX',
            cycle: 'MONTHLY',
            value: input.value,
            nextDueDate: input.nextDueDate,
            description: input.description,
            externalReference: input.externalReference,
          },
        }),
        'subscription',
      )
    },
    async listSubscriptionPayments(subscriptionId) {
      const list = await request<{ data?: { id?: unknown; dueDate?: unknown }[] }>(`/subscriptions/${safeId(subscriptionId)}/payments?limit=100`)
      // Newest first whatever order Asaas lists them in: the sweep only looks at the first few.
      return (list?.data ?? [])
        .flatMap((p) => (typeof p?.id === 'string' && ID_RE.test(p.id) ? [{ id: p.id, due: typeof p.dueDate === 'string' ? p.dueDate : '' }] : []))
        .sort((a, b) => b.due.localeCompare(a.due))
        .map((p) => ({ id: p.id }))
    },
    async deleteSubscription(subscriptionId) {
      await request(`/subscriptions/${safeId(subscriptionId)}`, { method: 'DELETE' }, true)
    },
    async refundPayment(paymentId, description) {
      await request(`/payments/${safeId(paymentId)}/refund`, { method: 'POST', body: { description: description.slice(0, 200) } })
    },
    async createWebhook(input) {
      return idOf(
        await request<{ id?: unknown }>('/webhooks', {
          method: 'POST',
          body: {
            name: input.name,
            url: input.url,
            email: input.email,
            enabled: true,
            interrupted: false,
            apiVersion: 3,
            authToken: input.authToken,
            sendType: 'SEQUENTIALLY',
            events: WEBHOOK_EVENTS,
          },
        }),
        'webhook',
      )
    },
    async deleteWebhook(webhookId) {
      await request(`/webhooks/${safeId(webhookId)}`, { method: 'DELETE' }, true)
    },
  }
}

// ------------------------------------------------------------
// Failures, in Portuguese for the person who sees them
// ------------------------------------------------------------

export const PIX_KEY_MESSAGE =
  'A empresa ainda não tem uma chave Pix cadastrada no Asaas, então não consegue receber o sinal. Avise a empresa.'

const PIX_KEY_RE = /(chave.{0,40}pix|pix.{0,40}chave|pix key|key.{0,20}pix|pix.{0,40}(n[aã]o.{0,20}(habilitad|cadastrad|configurad)|not.{0,20}(enabled|registered)))/i
const CPF_RE = /cpf|cnpj/i

/**
 * Why a charge or QR failed, as a message. `stage` tells where: a QR that cannot be made for an
 * account whose charge was accepted is, in practice, an account without a Pix key.
 */
export function describeDepositFailure(err: unknown, stage: 'customer' | 'charge' | 'qr'): { message: string; pixKey: boolean } {
  const e = err instanceof TenantAsaasError ? err : null
  const text = e ? e.descriptions.join(' ') : ''
  if (PIX_KEY_RE.test(text)) return { message: PIX_KEY_MESSAGE, pixKey: true }
  if (stage === 'qr' && e && e.status >= 400 && e.status < 500) return { message: PIX_KEY_MESSAGE, pixKey: true }
  if (e && e.status >= 400 && e.status < 500 && CPF_RE.test(text)) {
    return { message: 'O CPF informado não foi aceito. Confira os números e tente de novo.', pixKey: false }
  }
  if (e && (e.status === 401 || e.status === 403)) {
    return { message: 'O pagamento do sinal está indisponível no momento. Fale com a empresa.', pixKey: false }
  }
  return { message: 'Não foi possível gerar o Pix agora. Tente novamente em instantes.', pixKey: false }
}
