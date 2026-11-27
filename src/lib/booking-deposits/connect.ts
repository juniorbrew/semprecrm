// ============================================================
// Settings → Pagamentos: connect / disconnect the company's own Asaas, and the deposit rules.
//
// Connecting: the key is checked against Asaas (GET /myAccount/status), the payment notice (webhook)
// is created in the COMPANY's Asaas with a fresh random token, and the key is saved encrypted. The
// token is kept only as a SHA-256; the key is never returned, logged or put in an error.
// Everything runs with the service-role client after the route has authenticated an admin: users have
// no write path to these tables (migration 117).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { decrypt, encrypt } from '@/lib/whatsapp/encryption'

import { ASAAS_URLS, createTenantAsaas, TenantAsaasError, type AsaasEnv, type TenantAsaas } from './asaas'
import { hashToken, newWebhookPathId, newWebhookToken, type DepositRules } from './core'
import { loadSettings, type PaymentSettings } from './service'

export type ConnectResult = { ok: true } | { ok: false; status: number; message: string }

export interface ConnectDeps {
  /** The company's Asaas for a key + environment (tests pass a fake). */
  api(env: AsaasEnv, key: string): TenantAsaas
  /** The stored key of the account, decrypted, to remove the old webhook. */
  decryptKey(encrypted: string): string
  encryptKey(plain: string): string
}

export function defaultConnectDeps(): ConnectDeps {
  return {
    api: (env, apiKey) => createTenantAsaas({ baseUrl: ASAAS_URLS[env], apiKey }),
    decryptKey: decrypt,
    encryptKey: encrypt,
  }
}

const KEY_RE = /^[A-Za-z0-9$_.:-]{20,300}$/

export function isPlausibleKey(key: unknown): key is string {
  return typeof key === 'string' && KEY_RE.test(key)
}

const BUSY = 'Há sinais aguardando pagamento ou devolução, ou de atendimentos ainda não encerrados. Espere terminarem para trocar ou desconectar o Asaas.'

/**
 * Saves the connection through booking_payments_change: the database locks the settings row and refuses (AG017)
 * while a deposit is pending or paid for an appointment that is not finished, so the swap cannot race a charge.
 */
async function saveConnection(
  db: SupabaseClient,
  accountId: string,
  patch: Record<string, unknown>,
  checkOpen: boolean,
): Promise<'ok' | 'busy' | 'error'> {
  const res = await db.rpc('booking_payments_change', { p_account_id: accountId, p_patch: patch, p_check_open: checkOpen })
  if (!res.error) return 'ok'
  return res.error.code === 'AG017' ? 'busy' : 'error'
}

export async function connectAsaas(
  db: SupabaseClient,
  deps: ConnectDeps,
  input: { accountId: string; env: AsaasEnv; key: string; siteUrl: string | null; notifyEmail: string },
): Promise<ConnectResult> {
  if (!/^https:\/\/[^/\s]+/.test(input.siteUrl ?? '')) {
    return { ok: false, status: 409, message: 'O endereço público (https) do sistema não está configurado. Fale com o suporte.' }
  }
  const siteUrl = (input.siteUrl as string).replace(/\/+$/, '')
  if (!isPlausibleKey(input.key)) return { ok: false, status: 400, message: 'A chave do Asaas parece incompleta. Copie a chave inteira.' }

  const current = await loadSettings(db, input.accountId)
  const api = deps.api(input.env, input.key)
  try {
    await api.checkKey()
  } catch (err) {
    const denied = err instanceof TenantAsaasError && (err.status === 401 || err.status === 403)
    return {
      ok: false,
      status: denied ? 400 : 502,
      message: denied
        ? `O Asaas não aceitou esta chave no ambiente de ${input.env === 'sandbox' ? 'testes' : 'produção'}. Confira a chave e o ambiente.`
        : 'Não foi possível falar com o Asaas agora. Tente novamente.',
    }
  }

  // New notice FIRST, saved SECOND, old notice removed LAST: a failure in between never leaves the company without one.
  const token = newWebhookToken()
  const pathId = newWebhookPathId()
  let webhookId: string
  try {
    webhookId = (
      await api.createWebhook({
        name: 'SempreCRM - sinal do agendamento',
        url: `${siteUrl}/api/agendar/pagamento/${pathId}`,
        email: input.notifyEmail,
        authToken: token,
      })
    ).id
  } catch {
    return { ok: false, status: 502, message: 'Não foi possível criar o aviso de pagamento no Asaas. Confira se a chave tem permissão para avisos (webhooks).' }
  }

  const saved = await saveConnection(
    db,
    input.accountId,
    {
      asaas_env: input.env,
      asaas_key_enc: deps.encryptKey(input.key),
      webhook_token_hash: hashToken(token),
      webhook_path_id: pathId,
      asaas_webhook_id: webhookId,
    },
    !!current?.asaas_key_enc,
  )
  if (saved !== 'ok') {
    await api.deleteWebhook(webhookId).catch(() => undefined)
    return saved === 'busy'
      ? { ok: false, status: 409, message: BUSY }
      : { ok: false, status: 500, message: 'Não foi possível salvar. Tente novamente.' }
  }

  if (current?.asaas_key_enc && current.asaas_webhook_id && (current.asaas_env === 'production' || current.asaas_env === 'sandbox')) {
    try {
      await deps.api(current.asaas_env, deps.decryptKey(current.asaas_key_enc)).deleteWebhook(current.asaas_webhook_id)
    } catch {
      // The old key may be revoked already; the old address and secret are dead either way.
    }
  }
  return { ok: true }
}

export async function disconnectAsaas(db: SupabaseClient, deps: ConnectDeps, accountId: string): Promise<ConnectResult> {
  const current = await loadSettings(db, accountId)
  if (!current?.asaas_key_enc) return { ok: true }
  const saved = await saveConnection(
    db,
    accountId,
    { asaas_env: null, asaas_key_enc: null, webhook_token_hash: null, webhook_path_id: null, asaas_webhook_id: null, deposit_mode: 'none' },
    true,
  )
  if (saved !== 'ok') {
    return saved === 'busy'
      ? { ok: false, status: 409, message: BUSY }
      : { ok: false, status: 500, message: 'Não foi possível salvar. Tente novamente.' }
  }
  if (current.asaas_webhook_id && (current.asaas_env === 'production' || current.asaas_env === 'sandbox')) {
    try {
      await deps.api(current.asaas_env, deps.decryptKey(current.asaas_key_enc)).deleteWebhook(current.asaas_webhook_id)
    } catch {
      // Revoked key or a notice the company already removed: the data on our side is what matters.
    }
  }
  return { ok: true }
}

/** Saves the deposit rules. A deposit can only be turned on while the Asaas is connected. */
export async function saveDepositRules(
  db: SupabaseClient,
  accountId: string,
  rules: DepositRules & { hold_minutes: number },
): Promise<ConnectResult> {
  const current: PaymentSettings | null = await loadSettings(db, accountId)
  if (rules.deposit_mode !== 'none' && !current?.asaas_key_enc) {
    return { ok: false, status: 409, message: 'Conecte o Asaas da empresa antes de ligar o sinal.' }
  }
  // Not an upsert: Postgres checks the INSERT row (without the key) against the CHECKs before it sees the
  // conflict, so "deposit needs a key" would always refuse an existing, connected row.
  const res = current
    ? await db.from('booking_payment_settings').update(rules).eq('account_id', accountId)
    : await db.from('booking_payment_settings').insert({ account_id: accountId, ...rules })
  if (res.error) return { ok: false, status: 500, message: 'Não foi possível salvar. Tente novamente.' }
  return { ok: true }
}
