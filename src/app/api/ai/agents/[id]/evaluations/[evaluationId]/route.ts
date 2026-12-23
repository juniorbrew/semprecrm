import { NextResponse } from 'next/server';
import { requireModule, requireRole } from '@/lib/auth/account';
import { LAB_UUID_RE } from '@/lib/ai/lab-receipt';
import { labApiError, labRateLimit, requireLabAgent } from '@/lib/ai/lab-evaluations-store';

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string; evaluationId: string }> }) {
  try {
    const ctx = await requireRole('admin'); await requireModule(ctx, 'ai');
    const limited = labRateLimit(ctx, 'write'); if (limited) return limited;
    const { id, evaluationId } = await params; await requireLabAgent(ctx, id);
    if (!LAB_UUID_RE.test(evaluationId)) return NextResponse.json({ error: 'Evaluation not found' }, { status: 404 });
    const { data, error } = await ctx.supabase.from('ai_lab_evaluations').delete()
      .eq('account_id', ctx.accountId).eq('agent_id', id).eq('id', evaluationId).select('id').maybeSingle();
    if (error) throw new Error('Evaluation deletion failed');
    if (!data) return NextResponse.json({ error: 'Evaluation not found' }, { status: 404 });
    return new NextResponse(null, { status: 204 });
  } catch (err) { return labApiError(err); }
}
