import { NextResponse } from 'next/server';
import { requireModule, requireRole } from '@/lib/auth/account';
import { parseLabRatings } from '@/lib/ai/lab-evaluations';
import { readLabReceipt } from '@/lib/ai/lab-receipt';
import { LAB_EVALUATION_COLUMNS, labApiError, labRateLimit, readLabSaveBody, requireLabAgent, saveLabEvaluation } from '@/lib/ai/lab-evaluations-store';

export const dynamic = 'force-dynamic';
type Params = { params: Promise<{ id: string }> };

// Deliberate contract option: deterministic newest 50, no pagination.
export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin'); await requireModule(ctx, 'ai');
    const limited = labRateLimit(ctx, 'read'); if (limited) return limited;
    const { id } = await params; await requireLabAgent(ctx, id);
    const { data, error } = await ctx.supabase.from('ai_lab_evaluations').select(LAB_EVALUATION_COLUMNS)
      .eq('account_id', ctx.accountId).eq('agent_id', id)
      .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(50);
    if (error) throw new Error('Evaluation read failed');
    return NextResponse.json({ evaluations: data ?? [], next_cursor: null }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) { return labApiError(err); }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin'); await requireModule(ctx, 'ai');
    const limited = labRateLimit(ctx, 'write'); if (limited) return limited;
    const { id } = await params; await requireLabAgent(ctx, id);
    const body = await readLabSaveBody(request);
    const ratings = parseLabRatings(body?.ratings);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2 || typeof body.receipt !== 'string' || !ratings) {
      return NextResponse.json({ error: 'Invalid evaluation' }, { status: 400 });
    }
    const receipt = readLabReceipt(body.receipt, { accountId: ctx.accountId, userId: ctx.userId, agentId: id });
    const evaluation = await saveLabEvaluation(receipt, ratings);
    return NextResponse.json({ evaluation }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) { return labApiError(err); }
}
