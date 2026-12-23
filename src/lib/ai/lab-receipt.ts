import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { LAB_SCENARIOS } from './lab-scenarios';
import type { LabEvaluation } from './lab-evaluations';

export const LAB_RECEIPT_TTL_MS = 60 * 60 * 1000;
export const LAB_PAYLOAD_MAX_BYTES = 100_000;
export const LAB_RECEIPT_MAX_CHARS = LAB_PAYLOAD_MAX_BYTES * 2 + 100;
export const LAB_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type LabScope = { accountId: string; userId: string; agentId: string };
export type LabReceiptInput = Pick<LabEvaluation, 'message' | 'customer_name' | 'scenario_id' | 'result' | 'snapshot'>;
export class LabReceiptError extends Error {
  constructor() { super('Invalid or expired evaluation receipt'); }
}

const uuid = z.string().regex(LAB_UUID_RE);
const counter = z.number().int().nonnegative();
const schema = z.object({
  purpose: z.literal('ai_lab_evaluation'), testId: uuid,
  accountId: uuid, userId: uuid, agentId: uuid,
  issuedAt: counter, expiresAt: counter,
  message: z.string().trim().min(1).max(1000), customer_name: z.string().max(80).nullable(),
  scenario_id: z.string().refine(id => LAB_SCENARIOS.some(s => s.id === id)).nullable(),
  result: z.object({
    text: z.string().max(50000), parts: z.array(z.string().max(50000)).min(1).max(10),
    model: z.string().min(1).max(100), input_tokens: counter, output_tokens: counter,
    cost_cents: z.number().nonnegative(), latency_ms: counter,
    knowledge: z.array(z.object({
      title: z.string().max(200), item_id: uuid, version_no: z.number().int().positive(),
      chunk_id: uuid, content: z.string().max(6500),
    }).strict()).max(5),
  }).strict(),
  snapshot: z.object({ agent: z.record(z.string(), z.unknown()), account_instructions: z.string().max(20000).nullable() }).strict(),
}).strict();
export type LabReceipt = z.infer<typeof schema>;

export function assertLabReceiptReady(): void {
  encrypt('ai_lab_evaluation');
}

export function prepareLabReceipt(scope: LabScope, input: LabReceiptInput, now = Date.now()) {
  const payload = schema.parse({ ...input, ...scope, purpose: 'ai_lab_evaluation', testId: randomUUID(), issuedAt: now, expiresAt: now + LAB_RECEIPT_TTL_MS });
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json) > LAB_PAYLOAD_MAX_BYTES) throw new LabReceiptError();
  return { evaluation_receipt: encrypt(json), evaluation_expires_at: new Date(payload.expiresAt).toISOString() };
}

export function readLabReceipt(receipt: unknown, scope: LabScope, now = Date.now()): LabReceipt {
  try {
    // Reject CBC before calling the backwards-compatible shared decryptor.
    if (typeof receipt !== 'string' || receipt.length > LAB_RECEIPT_MAX_CHARS || !/^[a-f0-9]{24}:(?:[a-f0-9]{2})+:[a-f0-9]{32}$/i.test(receipt)) throw new LabReceiptError();
    const payload = schema.parse(JSON.parse(decrypt(receipt)));
    if (payload.accountId !== scope.accountId || payload.userId !== scope.userId || payload.agentId !== scope.agentId ||
      payload.issuedAt > now || payload.expiresAt <= now || payload.expiresAt - payload.issuedAt !== LAB_RECEIPT_TTL_MS) throw new LabReceiptError();
    return payload;
  } catch { throw new LabReceiptError(); }
}
