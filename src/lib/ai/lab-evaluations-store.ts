import { NextResponse } from 'next/server';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { ForbiddenError, UnauthorizedError, type AccountContext } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { aiErrorResponse } from './http';
import { LabReceiptError, LAB_UUID_RE, LAB_RECEIPT_MAX_CHARS, type LabReceipt } from './lab-receipt';
import { KB_LIMITS, kbQueryFromMessages, selectKbHits } from './knowledge';
import type { LabEvaluation, LabRatings, LabResult } from './lab-evaluations';

export const LAB_EVALUATION_COLUMNS = 'id, created_at, scenario_id, message, customer_name, result, snapshot, ratings, score';
export function labRateLimit(ctx: AccountContext, operation: 'read' | 'write') {
  const limit = checkRateLimit(`ai:lab:${operation}:${ctx.userId}`, RATE_LIMITS.adminAction);
  return limit.success ? null : rateLimitResponse(limit);
}

/** Same bounded stream pattern as the existing platform lead PATCH route. */
export async function readLabSaveBody(request: Request): Promise<Record<string, unknown> | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LAB_RECEIPT_MAX_CHARS + 1000) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch { return null; }
  finally { reader.releaseLock(); }
}
class LabStoreError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function labApiError(err: unknown) {
  if (err instanceof UnauthorizedError || err instanceof ForbiddenError) return aiErrorResponse(err);
  if (err instanceof LabReceiptError) return NextResponse.json({ error: err.message }, { status: 400 });
  if (err instanceof LabStoreError) return NextResponse.json({ error: err.message }, { status: err.status });
  // DB/provider/crypto errors can contain sensitive input. Never log them.
  return NextResponse.json({ error: 'Failed to process evaluation' }, { status: 500 });
}

export async function requireLabAgent(ctx: AccountContext, id: string): Promise<void> {
  if (!LAB_UUID_RE.test(id)) throw new LabStoreError(404, 'AI agent not found');
  const { data, error } = await ctx.supabase.from('ai_agents').select('id').eq('account_id', ctx.accountId).eq('id', id).maybeSingle();
  if (error) throw new LabStoreError(500, 'Failed to load AI agent');
  if (!data) throw new LabStoreError(404, 'AI agent not found');
}

export async function saveLabEvaluation(receipt: LabReceipt, ratings: LabRatings): Promise<LabEvaluation> {
  const { data, error } = await supabaseAdmin().rpc('ai_lab_save_evaluation', {
    p_account_id: receipt.accountId, p_agent_id: receipt.agentId, p_user_id: receipt.userId, p_test_id: receipt.testId,
    p_payload: { message: receipt.message, customer_name: receipt.customer_name, scenario_id: receipt.scenario_id, result: receipt.result, snapshot: receipt.snapshot },
    p_ratings: ratings,
  });
  if (error) {
    if (error.code === '42501') throw new LabStoreError(403, 'Forbidden');
    if (error.code === 'P0002') throw new LabStoreError(404, 'AI agent not found');
    if (error.code === '54000') throw new LabStoreError(409, 'Evaluation history is full (1000 per agent). Delete evaluations before saving more.');
    throw new LabStoreError(500, 'Failed to save evaluation');
  }
  if (!data) throw new LabStoreError(500, 'Failed to save evaluation');
  return data as LabEvaluation;
}

/** One SQL statement binds each published chunk to its used version. */
export async function loadLabKnowledge(ctx: AccountContext, message: string): Promise<LabResult['knowledge']> {
  const query = kbQueryFromMessages([{ sender_type: 'customer', content_text: message }]);
  if (!query) return [];
  const { data, error } = await ctx.supabase.rpc('ai_lab_search_knowledge', { p_account_id: ctx.accountId, p_query: query, p_limit: KB_LIMITS.promptMaxChunks });
  if (error) throw new LabStoreError(500, 'Failed to load published knowledge');
  return selectKbHits((data ?? []) as Required<LabResult['knowledge'][number]>[]).map(({ title, item_id, chunk_id, version_no, content }) => ({ title, item_id, chunk_id, version_no, content }));
}
