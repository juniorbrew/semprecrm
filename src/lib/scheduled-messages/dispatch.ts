// ============================================================
// Scheduled-message dispatch (migration 092), run by the cron every tick and
// by "enviar agora".
//
// `scheduled_messages_claim()` flips pending -> sending in ONE SQL statement
// (FOR UPDATE SKIP LOCKED), so overlapping ticks split the rows and a message
// is never sent twice. Each claimed row is then checked (author still agent+,
// LGPD, newer conversation, official 24 h window) and sent through the same
// engine senders automations use, persisted as the author's own agent
// message. Every outcome is written back: `sent`, or `failed` with a pt-BR
// reason the thread shows (+ a best-effort push to the author). Nothing fails
// silently, and a failed row is never retried on its own (retry is a click).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { hasMinRole, isAccountRole } from '@/lib/auth/roles'
import { findOtherActiveConversation } from '@/lib/conversations/find-by-contact'
import { engineSendText } from '@/lib/automations/meta-send'
import { MESSAGING_LABEL } from '@/lib/meta-messaging/channels'
import { isWithinMessagingWindow, textTooLong } from '@/lib/meta-messaging/manual-send'
import { MessagingSkipError } from '@/lib/meta-messaging/skip'
import { pauseActiveFlowRuns } from '@/lib/flows/pause-on-agent'
import { parseAccountPreferences } from '@/lib/account-preferences'
import { accountIsWritable } from '@/lib/plans-server'
import { withAgentName } from '@/lib/whatsapp/agent-name'
import { conversationUrl } from '@/lib/push/notify'
import { isPushConfigured, sendPushToUsers } from '@/lib/push/send'
import { isWithinServiceWindow } from './schedule'

export const DISPATCH_BATCH = 25
export const DISPATCH_MAX_BATCHES = 4

export interface ScheduledRow {
  id: string
  account_id: string
  conversation_id: string
  contact_id: string
  created_by: string
  content_text: string
}

/** `storedText`: the plain text for the thread when the customer gets the agent name line on top. */
export type SendScheduled = (row: ScheduledRow, storedText?: string) => Promise<{ whatsapp_message_id: string }>

export interface DispatchDeps {
  send?: SendScheduled
  notifyFailure?: (row: ScheduledRow, reason: string) => Promise<void>
  findOtherActive?: typeof findOtherActiveConversation
  /** Account not blocked (read-only mode sends nothing); defaults to the plan check. */
  writable?: (db: SupabaseClient, accountId: string) => Promise<boolean>
}

export interface DispatchResult {
  claimed: number
  sent: number
  failed: number
}

class Reject extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

const defaultSend: SendScheduled = (row, storedText) =>
  engineSendText({
    accountId: row.account_id,
    userId: row.created_by,
    agentId: row.created_by,
    conversationId: row.conversation_id,
    contactId: row.contact_id,
    text: row.content_text,
    storedText,
  })

/** Checks that must hold at send time (the world changed since scheduling). */
export async function precheck(
  db: SupabaseClient,
  row: ScheduledRow,
  now: Date,
  findOtherActive: typeof findOtherActiveConversation,
): Promise<{ authorName: string | null; channel: string | null }> {
  const { data: author } = await db
    .from('profiles')
    .select('account_role, full_name')
    .eq('user_id', row.created_by)
    .eq('account_id', row.account_id)
    .maybeSingle()
  const role = (author as { account_role?: unknown } | null)?.account_role
  const authorName = (author as { full_name?: string | null } | null)?.full_name ?? null
  if (!isAccountRole(role) || !hasMinRole(role, 'agent')) {
    throw new Reject('author_not_allowed', 'Quem agendou não pode mais enviar mensagens nesta conta.')
  }

  const { data: conv } = await db
    .from('conversations')
    .select('id, status, channel, contact_id, last_customer_message_at')
    .eq('id', row.conversation_id)
    .eq('account_id', row.account_id)
    .maybeSingle()
  const c = conv as {
    status: string
    channel: string | null
    last_customer_message_at: string | null
  } | null
  if (!c) throw new Reject('conversation_gone', 'A conversa não existe mais.')

  const { data: contact } = await db
    .from('contacts')
    .select('id, anonymized_at')
    .eq('id', row.contact_id)
    .eq('account_id', row.account_id)
    .maybeSingle()
  const k = contact as { anonymized_at: string | null } | null
  if (!k) throw new Reject('conversation_gone', 'O contato não existe mais.')
  if (k.anonymized_at) {
    throw new Reject('contact_anonymized', 'Este contato foi anonimizado (LGPD) e não pode receber mensagens.')
  }

  if (c.status === 'closed' && (await findOtherActive(db, row.contact_id, row.conversation_id))) {
    throw new Reject(
      'newer_conversation',
      'A conversa foi encerrada e o cliente já tem outra em andamento. Copie o texto e responda por ela.',
    )
  }

  // Instagram / Messenger: the same 24 h rule, with no template to fall back on.
  if (c.channel === 'instagram' || c.channel === 'messenger') {
    if (!isWithinMessagingWindow(c.last_customer_message_at, now.getTime())) {
      throw new Reject(
        'window_closed',
        `A janela de 24 h do ${MESSAGING_LABEL[c.channel]} estava encerrada no horário do envio: só é possível responder até 24 h depois da última mensagem do cliente.`,
      )
    }
    return { authorName, channel: c.channel }
  }

  if (c.channel !== 'qr' && !isWithinServiceWindow(c.last_customer_message_at, now)) {
    throw new Reject(
      'window_closed',
      'A janela de 24 h do WhatsApp estava encerrada no horário do envio: só modelos aprovados podem ser enviados até o cliente responder de novo.',
    )
  }
  return { authorName, channel: c.channel }
}

/**
 * "Show the agent's name" on: the customer gets the author's first name on top, like a manual reply.
 * If the name would push the text past the channel's limit, it goes without the name (it was valid when scheduled).
 */
async function scheduledOutText(db: SupabaseClient, row: ScheduledRow, authorName: string | null, channel: string | null): Promise<string> {
  const { data } = await db.from('accounts').select('preferences').eq('id', row.account_id).maybeSingle()
  if (!parseAccountPreferences((data as { preferences?: unknown } | null)?.preferences).show_agent_name) return row.content_text
  const out = withAgentName(row.content_text, authorName, channel)
  const tooLong = channel === 'instagram' || channel === 'messenger' ? textTooLong(channel, out) : out.length > 4096
  return tooLong ? row.content_text : out
}

/** A DB failure AFTER the provider accepted the message: it went out, never retry it. */
const ALREADY_SENT_RE = /(sent to Meta|sent via gateway) but DB insert failed/i

async function pushFailure(db: SupabaseClient, row: ScheduledRow, reason: string): Promise<void> {
  if (!isPushConfigured()) return
  await sendPushToUsers(db, [row.created_by], {
    title: 'Mensagem agendada não enviada',
    body: reason.slice(0, 140),
    url: conversationUrl(row.conversation_id),
    tag: `scheduled:${row.id}`,
  })
}

const WRITE_TRIES = 3

/**
 * Writes the outcome of a claimed row, checking the result and retrying. If
 * it never lands the row stays `sending`; the SQL sweep then parks it as
 * `maybe_sent`, which only an explicit, confirmed retry can re-send. Never
 * throws: the provider call already happened.
 */
async function writeOutcome(db: SupabaseClient, id: string, patch: Record<string, unknown>): Promise<boolean> {
  for (let i = 0; i < WRITE_TRIES; i++) {
    try {
      const { error } = await db.from('scheduled_messages').update(patch).eq('id', id).eq('status', 'sending')
      if (!error) return true
      console.error('[scheduled] outcome write failed:', error.message)
    } catch (err) {
      console.error('[scheduled] outcome write threw:', err instanceof Error ? err.message : err)
    }
  }
  return false
}

async function dispatchRow(db: SupabaseClient, row: ScheduledRow, now: Date, deps: DispatchDeps): Promise<boolean> {
  const send = deps.send ?? defaultSend
  const stamp = now.toISOString()
  try {
    if (!(await (deps.writable ?? accountIsWritable)(db, row.account_id))) {
      throw new Reject(
        'account_read_only',
        'A conta está em modo somente leitura (teste encerrado ou pagamento em atraso), então a mensagem não foi enviada. Regularize em Configurações → Plano e envie de novo.',
      )
    }
    const { authorName, channel } = await precheck(db, row, now, deps.findOtherActive ?? findOtherActiveConversation)
    const outText = await scheduledOutText(db, row, authorName, channel)
    const sent = outText === row.content_text ? await send(row) : await send({ ...row, content_text: outText }, row.content_text)
    // It is an agent's message: a running bot flow must yield, like on a manual send.
    await pauseActiveFlowRuns(row.account_id, row.contact_id, db)
    await writeOutcome(db, row.id, {
      status: 'sent',
      sent_at: stamp,
      wa_message_id: sent.whatsapp_message_id,
      updated_at: stamp,
    })
    return true
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err)
    if (!(err instanceof Reject) && ALREADY_SENT_RE.test(raw)) {
      await writeOutcome(db, row.id, {
        status: 'sent',
        sent_at: stamp,
        error_code: 'not_saved',
        error_text: 'Enviada, mas não foi gravada na conversa.',
        updated_at: stamp,
      })
      return true
    }
    // Instagram / Messenger refused on purpose by the sender (module off, disconnected, text too long…).
    const refused = err instanceof Reject || err instanceof MessagingSkipError
    const code = err instanceof Reject || err instanceof MessagingSkipError ? err.code : 'send_failed'
    const reason = refused ? err.message : `Falha ao enviar: ${raw}`.slice(0, 480)
    await writeOutcome(db, row.id, { status: 'failed', error_code: code, error_text: reason, updated_at: stamp })
    try {
      await (deps.notifyFailure ?? ((r, why) => pushFailure(db, r, why)))(row, reason)
    } catch (pushErr) {
      console.error('[scheduled] failure push threw:', pushErr instanceof Error ? pushErr.message : pushErr)
    }
    return false
  }
}

/**
 * Claims what is due (or the single row `id` for "enviar agora"/retry) and
 * sends it. Batches loop while a batch comes back full, capped per call; the
 * rest waits for the next tick.
 */
export async function runScheduledDispatch(
  db: SupabaseClient,
  opts: { now?: Date; id?: string; confirm?: boolean } & DispatchDeps = {},
): Promise<DispatchResult> {
  const now = opts.now ?? new Date()
  const out: DispatchResult = { claimed: 0, sent: 0, failed: 0 }
  for (let i = 0; i < (opts.id ? 1 : DISPATCH_MAX_BATCHES); i++) {
    const { data, error } = await db.rpc('scheduled_messages_claim', {
      p_now: now.toISOString(),
      p_limit: DISPATCH_BATCH,
      p_id: opts.id ?? null,
      p_confirm: !!opts.id && opts.confirm === true,
    })
    if (error) {
      // Migration 092 not applied yet reads as nothing to do.
      if (/42883|PGRST202|does not exist|schema cache/i.test(`${error.code ?? ''} ${error.message}`)) return out
      throw new Error(`claim failed: ${error.message}`)
    }
    const rows = (data ?? []) as ScheduledRow[]
    out.claimed += rows.length
    // Sequential: QR numbers are rate-sensitive and order matters per conversation.
    for (const row of rows) {
      if (await dispatchRow(db, row, now, opts)) out.sent++
      else out.failed++
    }
    if (rows.length < DISPATCH_BATCH) break
  }
  return out
}
