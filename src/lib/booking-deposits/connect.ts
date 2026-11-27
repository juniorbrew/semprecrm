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
import { hashToken, newWebhookToken, type DepositRules } from './core'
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

/** Deposits that depend on the connected Asaas: changing or removing it would orphan them. */
async function openDepositCount(db: SupabaseClient, accountId: string): Promise<number> {
  const pending = await db.from('booking_deposits').select('id', { count: 'exact', head: true }).eq('account_id', accountId).eq('status', 'pending')
  if (pending.error) throw new Error('deposit count failed')
  const refunding = await db
    .from('booking_deposits')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', accountId)
    .eq('status', 'paid')
    .not('refund_requested_at', 'is', null)
  if (refunding.error) throw new Error('deposit count failed')
  return (pending.count ?? 0) + (refunding.count ?? 0)
}

const BUSY = 'Há sinais aguardando pagamento ou devolução. Espere terminarem para trocar ou desconectar o Asaas.'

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
  if (current?.asaas_key_enc && (await openDepositCount(db, input.accountId)) > 0) return { ok: false, status: 409, message: BUSY }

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

  // A new connection replaces the old notice: remove it first (best effort, with the OLD key).
  if (current?.asaas_key_enc && current.asaas_webhook_id && current.asaas_env && (current.asaas_env === 'production' || current.asaas_env === 'sandbox')) {
    try {
      await deps.api(current.asaas_env, deps.decryptKey(current.asaas_key_enc)).deleteWebhook(current.asaas_webhook_id)
    } catch {
      // The old key may be revoked already; the new notice uses a new token, so the old one is dead either way.
    }
  }

  const token = newWebhookToken()
  let webhookId: string
  try {
    webhookId = (
      await api.createWebhook({
        name: 'SempreCRM - sinal do agendamento',
        url: `${siteUrl}/api/agendar/pagamento/${token}`,
        email: input.notifyEmail,
        authToken: token,
      })
    ).id
  } catch {
    return { ok: false, status: 502, message: 'Não foi possível criar o aviso de pagamento no Asaas. Confira se a chave tem permissão para avisos (webhooks).' }
  }

  const save = await db.from('booking_payment_settings').upsert(
    {
      account_id: input.accountId,
      asaas_env: input.env,
      asaas_key_enc: deps.encryptKey(input.key),
      webhook_token_hash: hashToken(token),
      asaas_webhook_id: webhookId,
    },
    { onConflict: 'account_id' },
  )
  if (save.error) {
    await api.deleteWebhook(webhookId).catch(() => undefined)
    return { ok: false, status: 500, message: 'Não foi possível salvar. Tente novamente.' }
  }
  return { ok: true }
}

export async function disconnectAsaas(db: SupabaseClient, deps: ConnectDeps, accountId: string): Promise<ConnectResult> {
  const current = await loadSettings(db, accountId)
  if (!current?.asaas_key_enc) return { ok: true }
  if ((await openDepositCount(db, accountId)) > 0) return { ok: false, status: 409, message: BUSY }

  if (current.asaas_webhook_id && (current.asaas_env === 'production' || current.asaas_env === 'sandbox')) {
    try {
      await deps.api(current.asaas_env, deps.decryptKey(current.asaas_key_enc)).deleteWebhook(current.asaas_webhook_id)
    } catch {
      // Revoked key or a notice the company already removed: the data on our side is what matters.
    }
  }
  const res = await db
    .from('booking_payment_settings')
    .update({ asaas_env: null, asaas_key_enc: null, webhook_token_hash: null, asaas_webhook_id: null, deposit_mode: 'none' })
    .eq('account_id', accountId)
  if (res.error) return { ok: false, status: 500, message: 'Não foi possível salvar. Tente novamente.' }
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
  const res = await db.from('booking_payment_settings').upsert({ account_id: accountId, ...rules }, { onConflict: 'account_id' })
  if (res.error) return { ok: false, status: 500, message: 'Não foi possível salvar. Tente novamente.' }
  return { ok: true }
}
