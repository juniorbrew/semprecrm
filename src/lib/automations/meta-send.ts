import { sendTextMessage, sendTemplateMessage } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils'
import { supabaseAdmin } from './admin-client'
import { assertWhatsAppChannel, isMetaMessagingChannel } from '@/lib/meta-messaging/channels'
import { engineSendMessaging, templateSkip } from '@/lib/meta-messaging/engine-send'
import { AccountReadOnlyError } from '@/lib/billing/read-only'
import { accountIsWritable } from '@/lib/plans-server'
import {
  resolveTemplateRow,
  templateContentText,
} from '@/lib/whatsapp/template-body'
import { TEMPLATE_NEEDS_SYNC_ERROR } from '@/lib/whatsapp/template-row-guard'
import {
  assertConversationOwned,
  conversationChannel,
  engineSendViaQr,
  loadTemplateBody,
  renderTemplateBody,
} from '@/lib/whatsapp/qr-engine-send'

// ------------------------------------------------------------
// Automation-side Meta sender.
//
// Mirrors the logic in src/app/api/whatsapp/send/route.ts but uses
// the service-role client (engine has no cookies) and accepts the
// user / conversation / contact identifiers the engine already has
// on hand. Kept here (rather than refactoring the user-facing send
// route) to avoid risk to the working manual-send path — they can
// converge in a later refactor.
// ------------------------------------------------------------

interface SendTextArgs {
  /** Account-level tenancy key. Drives contact + whatsapp_config
   *  lookups so an automation authored by user A still sends through
   *  the WhatsApp number user B saved on the same account. */
  accountId: string
  /** Original author of the automation/flow — used for INSERT audit
   *  columns (messages.sender_id-ish) and for resolving the agent's
   *  identity in logs. Not consulted for tenancy. */
  userId: string
  conversationId: string
  contactId: string
  text: string
  /** Which engine sent it (migrations 059/066) — the bubble's sender label. Default 'automation'. */
  origin?: 'automation' | 'ai' | 'csat' | 'api'
  /** Public API idempotency claim (migration 093), stored on the message row. */
  apiRequestId?: string
  /**
   * QR channel only. Immediate replies to a customer who just wrote (out-of-hours
   * notice, survey thanks) pass `interactive` so the gateway queue never refuses them.
   * Default: `bulk` (paced).
   */
  priority?: 'interactive' | 'bulk'
  /**
   * A human agent's message sent later (scheduled messages, migration 092):
   * persisted as `sender_type='agent'` authored by this user, exactly like a
   * manual reply, and never paced like an automation.
   */
  agentId?: string
  /** Text kept on the message row and the list preview when it differs from what the customer gets (agent name line). */
  storedText?: string
}

interface SendTemplateArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  templateName: string
  language?: string
  params?: string[]
}

export async function engineSendText(args: SendTextArgs): Promise<{ whatsapp_message_id: string }> {
  return sendViaMeta({ ...args, kind: 'text' })
}

export async function engineSendTemplate(
  args: SendTemplateArgs,
): Promise<{ whatsapp_message_id: string }> {
  return sendViaMeta({ ...args, kind: 'template' })
}

type SendInput =
  | (SendTextArgs & { kind: 'text' })
  | (SendTemplateArgs & { kind: 'template' })

async function sendViaMeta(input: SendInput): Promise<{ whatsapp_message_id: string }> {
  const db = supabaseAdmin()

  // Read-only mode (trial ended / payment overdue) or blocked: nothing is
  // sent on the account's behalf. Inbound never goes through here.
  if (!(await accountIsWritable(db, input.accountId))) throw new AccountReadOnlyError()

  // QR channel (migration 026): the conversation lives on the WhatsApp
  // Web session, so deliver through the gateway. Templates don't exist
  // there — send the rendered body as plain text instead.
  // Instagram / Messenger (part C): its own sender — 24 h window, no templates, Meta Graph API.
  const channel = await conversationChannel(db, input.conversationId)
  if (isMetaMessagingChannel(channel)) {
    if (input.kind === 'template') throw templateSkip(channel)
    return engineSendMessaging(db, {
      accountId: input.accountId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      content: { kind: 'text', text: input.text },
      origin: input.agentId ? undefined : (input.origin ?? 'automation'),
      agentId: input.agentId,
      storedText: input.storedText,
      apiRequestId: input.apiRequestId,
    })
  }
  if (assertWhatsAppChannel(channel) === 'qr') {
    // Anti-ban pacing is the gateway's job (bulk queue); a `throttled` answer
    // propagates so the automation engine / AI / CSAT can park and retry.
    if (input.kind === 'template') {
      const body = await loadTemplateBody(db, input.accountId, input.templateName, input.language)
      if (!body) {
        throw new Error(
          `template "${input.templateName}" not found locally — cannot send it as text on the QR channel`,
        )
      }
      const text = renderTemplateBody(body, input.params ?? [])
      return engineSendViaQr(db, {
        origin: 'automation',
        accountId: input.accountId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        text,
        contentType: 'text',
        templateName: input.templateName,
        preview: text,
      })
    }
    return engineSendViaQr(db, {
      origin: input.agentId ? undefined : (input.origin ?? 'automation'),
      agentId: input.agentId,
      apiRequestId: input.apiRequestId,
      accountId: input.accountId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      text: input.text,
      storedText: input.storedText,
      contentType: 'text',
      // A scheduled human message (agentId) is never paced, like a manual reply.
      ...(input.kind === 'text' && (input.priority || input.agentId)
        ? { priority: input.priority ?? 'interactive' }
        : {}),
    })
  }

  // Scope the contact + config lookups by account_id, not user_id.
  // The engine uses the service-role client (bypassing RLS); without
  // this filter, an authenticated user could fire their own
  // automations against another tenant's contact UUID and send via
  // their own WhatsApp config to that contact's phone. The 017
  // migration moved both tables to account-scoped tenancy, so the
  // check is the same defense-in-depth as before, just keyed on the
  // new tenancy column.
  const { data: contact, error: contactErr } = await db
    .from('contacts')
    .select('id, phone')
    .eq('id', input.contactId)
    .eq('account_id', input.accountId)
    .maybeSingle()
  if (contactErr || !contact?.phone) {
    throw new Error('contact not found for this account')
  }

  const sanitized = sanitizePhoneForMeta(contact.phone)
  if (!isValidE164(sanitized)) {
    throw new Error(`contact phone invalid: ${contact.phone}`)
  }
  await assertConversationOwned(db, input.accountId, input.contactId, input.conversationId)

  const { data: config, error: configErr } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', input.accountId)
    .single()
  if (configErr || !config) {
    throw new Error('WhatsApp not configured for this account')
  }

  const accessToken = decrypt(config.access_token)

  // Local template row — read for the body we persist below (wacrm
  // #483), not for the Meta payload (the wire shape is deliberately
  // unchanged here). A missing row is fine: the send still goes out, we
  // just can't reconstruct the text the customer saw.
  const resolvedTemplate =
    input.kind === 'template'
      ? await resolveTemplateRow(db, input.accountId, input.templateName, input.language)
      : null
  if (resolvedTemplate?.needsSync) {
    // Webhook stub (migration 053) — refuse rather than send a template
    // with no components that Meta would reject.
    throw new Error(TEMPLATE_NEEDS_SYNC_ERROR)
  }
  const templateRow = resolvedTemplate?.row ?? null

  const attempt = async (phone: string): Promise<string> => {
    if (input.kind === 'template') {
      const r = await sendTemplateMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        templateName: input.templateName,
        language: input.language,
        params: input.params,
      })
      return r.messageId
    }
    const r = await sendTextMessage({
      phoneNumberId: config.phone_number_id,
      accessToken,
      to: phone,
      text: input.text,
    })
    return r.messageId
  }

  // Same phone-variant retry as /api/whatsapp/send — Meta sandbox and
  // numbers registered with/without a trunk 0 both require this to
  // reliably land a message.
  const variants = phoneVariants(sanitized)
  let workingPhone = sanitized
  let waMessageId = ''
  let lastError: unknown = null
  for (const v of variants) {
    try {
      waMessageId = await attempt(v)
      workingPhone = v
      lastError = null
      break
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!isRecipientNotAllowedError(msg)) throw err
      lastError = err
    }
  }
  if (lastError) throw lastError

  if (workingPhone !== sanitized) {
    await db.from('contacts').update({ phone: workingPhone }).eq('id', contact.id)
  }

  // Persist the sent message so it appears in the inbox with a real
  // Meta message id. sender_type='bot' distinguishes automation sends
  // from manual agent sends.
  const content_type = input.kind === 'template' ? 'template' : 'text'
  // Templates persist the substituted body, same as the manual send
  // route. This was unconditionally null, so every automation template
  // send rendered as an empty bubble (wacrm #483).
  const content_text =
    input.kind === 'text'
      ? (input.storedText ?? input.text)
      : templateContentText(templateRow, input.params ?? [])
  const template_name = input.kind === 'template' ? input.templateName : null

  const agentId = input.kind === 'text' ? input.agentId : undefined
  const { error: msgErr } = await db.from('messages').insert({
    conversation_id: input.conversationId,
    sender_type: agentId ? 'agent' : 'bot',
    ...(agentId ? { sender_id: agentId } : {}),
    origin: agentId ? null : (input.kind === 'text' && input.origin) || 'automation',
    ...(input.kind === 'text' && input.apiRequestId ? { api_request_id: input.apiRequestId } : {}),
    content_type,
    content_text,
    template_name,
    message_id: waMessageId,
    status: 'sent',
  })
  if (msgErr) {
    // Meta already has the message; record the DB error but don't pretend
    // the send failed. The engine wraps this in a log line.
    throw new Error(`sent to Meta but DB insert failed: ${msgErr.message}`)
  }

  // Satisfaction-survey bubbles (origin 'csat') go out on CLOSED conversations:
  // they must not move the conversation in the list nor become its preview.
  if (input.kind === 'text' && input.origin === 'csat') return { whatsapp_message_id: waMessageId }

  await db
    .from('conversations')
    .update({
      last_message_text:
        input.kind === 'template'
          ? (content_text ?? `[template:${input.templateName}]`)
          : (input.storedText ?? input.text),
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', input.conversationId)
    .eq('account_id', input.accountId)

  return { whatsapp_message_id: waMessageId }
}
