import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ role: 'admin' as string | null, module: true, tables: {} as Record<string, Record<string, unknown>[]>, rpc: vi.fn(), error: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => ({ rpc: h.rpc }) }));
vi.mock('@/lib/auth/account', async original => {
  const actual = await original<typeof import('@/lib/auth/account')>();
  const { makeFakeDb } = await import('@/lib/ai/fake-db.test-helper');
  return { ...actual,
    requireRole: vi.fn(async () => {
      if (!h.role) throw new actual.UnauthorizedError();
      if (h.role !== 'admin') throw new actual.ForbiddenError();
      return { accountId: ACC, userId: USER, supabase: makeFakeDb(h.tables) };
    }),
    requireModule: vi.fn(async () => { if (!h.module) throw new actual.ModuleNotIncludedError('ai'); }),
  };
});
import { GET, POST } from './route';
import { DELETE } from './[evaluationId]/route';
import { prepareLabReceipt } from '@/lib/ai/lab-receipt';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
const ACC = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const EVAL = '55555555-5555-4555-8555-555555555555';
const scope = { accountId: ACC, userId: USER, agentId: AGENT };
const ratings = { correctness: 4, grounding: 4, commercial_rules: 4, handoff: 4, privacy: 4, clarity: 4 };
const input = { message: 'synthetic', customer_name: null, scenario_id: null, result: { text: 'authoritative', parts: ['authoritative'], model: 'test', input_tokens: 1, output_tokens: 2, cost_cents: 0.2, latency_ms: 1, knowledge: [] }, snapshot: { agent: { instructions: 'server' }, account_instructions: null } };
const req = (body?: unknown, method = 'POST') => new Request('http://localhost/api/ai/agents/evaluations', { method, body: body === undefined ? undefined : JSON.stringify(body) });
const p = (id = AGENT) => ({ params: Promise.resolve({ id }) });
const dp = (id = AGENT, evaluationId = EVAL) => ({ params: Promise.resolve({ id, evaluationId }) });
const receipt = () => prepareLabReceipt(scope, input).evaluation_receipt;
beforeEach(() => {
  __resetRateLimitForTests();
  h.role = 'admin'; h.module = true;
  h.tables = { ai_agents: [{ id: AGENT, account_id: ACC }], ai_lab_evaluations: [{ id: EVAL, account_id: ACC, agent_id: AGENT, ...input, ratings, score: 100 }] };
  h.rpc.mockReset().mockResolvedValue({ data: h.tables.ai_lab_evaluations[0], error: null });
});
describe('evaluation authorization and scope', () => {
  it.each([null, 'agent', 'viewer'])('rejects every operation for role %s', async role => {
    h.role = role;
    const expected = role ? 403 : 401;
    expect((await GET(req(undefined, 'GET'), p())).status).toBe(expected);
    expect((await POST(req({ receipt: receipt(), ratings }), p())).status).toBe(expected);
    expect((await DELETE(req(undefined, 'DELETE'), dp())).status).toBe(expected);
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it('rechecks AI entitlement on all operations', async () => {
    h.module = false;
    expect((await GET(req(undefined, 'GET'), p())).status).toBe(403);
    expect((await POST(req({ receipt: receipt(), ratings }), p())).status).toBe(403);
    expect((await DELETE(req(undefined, 'DELETE'), dp())).status).toBe(403);
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it('checks deleted, foreign and invalid agents before save or read', async () => {
    for (const id of [OTHER, 'bad']) {
      expect((await GET(req(undefined, 'GET'), p(id))).status).toBe(404);
      expect((await POST(req({ receipt: receipt(), ratings }), p(id))).status).toBe(404);
    }
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it('lists at most 50, scoped to account and agent', async () => {
    for (let i = 0; i < 60; i++) h.tables.ai_lab_evaluations.push({ id: String(i), account_id: ACC, agent_id: AGENT, created_at: String(i) });
    h.tables.ai_lab_evaluations.push({ id: 'foreign', account_id: OTHER, agent_id: AGENT }, { id: 'foreign-agent', account_id: ACC, agent_id: OTHER });
    const body = await (await GET(req(undefined, 'GET'), p())).json();
    expect(body.evaluations).toHaveLength(50); expect(body.next_cursor).toBeNull();
    expect(body.evaluations.some((r: { id: string }) => r.id.startsWith('foreign'))).toBe(false);
  });
  it('deletes only the authorized triple and does not change AI usage', async () => {
    h.tables.ai_usage = [{ cost_cents: 0.2 }];
    expect((await DELETE(req(undefined, 'DELETE'), dp(OTHER))).status).toBe(404);
    expect((await DELETE(req(undefined, 'DELETE'), dp(AGENT, 'bad'))).status).toBe(404);
    expect((await DELETE(req(undefined, 'DELETE'), dp())).status).toBe(204);
    expect(h.tables.ai_lab_evaluations).toHaveLength(0);
    expect(h.tables.ai_usage).toEqual([{ cost_cents: 0.2 }]);
  });
});
describe('explicit save boundary', () => {
  it('stops an oversized stream before consuming its remaining chunks', async () => {
    let reads = 0;
    const cancel = vi.fn();
    const body = new ReadableStream({ pull(controller) { reads++; controller.enqueue(new Uint8Array(210000)); if (reads === 4) controller.close(); }, cancel });
    const request = new Request('http://localhost', { method: 'POST', body, duplex: 'half' } as RequestInit);
    expect((await POST(request, p())).status).toBe(400);
    expect(cancel).toHaveBeenCalled(); expect(reads).toBeLessThanOrEqual(2);
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it('throttles saves and deletes with the existing adminAction budget', async () => {
    for (let i = 0; i < 30; i++) expect((await POST(req({ receipt: receipt(), ratings }), p())).status).toBe(200);
    expect((await POST(req({ receipt: receipt(), ratings }), p())).status).toBe(429);
    expect((await DELETE(req(undefined, 'DELETE'), dp())).status).toBe(429);
    expect((await GET(req(undefined, 'GET'), p())).status).toBe(200);
  });
  it('passes authenticated server payload to the privileged atomic RPC; retry returns original', async () => {
    const token = receipt();
    for (const notes of [ratings, { ...ratings, privacy: 0 }]) {
      const res = await POST(req({ receipt: token, ratings: notes }), p());
      expect(res.status).toBe(200); expect((await res.json()).evaluation.ratings.privacy).toBe(4);
    }
    expect(h.rpc).toHaveBeenCalledWith('ai_lab_save_evaluation', expect.objectContaining({ p_account_id: ACC, p_agent_id: AGENT, p_user_id: USER, p_payload: input }));
  });
  it('rejects arbitrary result/snapshot, malformed ratings, CBC and foreign receipts', async () => {
    for (const body of [{ receipt: receipt(), ratings, result: { text: 'forged' } }, { receipt: receipt(), ratings: { ...ratings, extra: 1 } }, { receipt: '0'.repeat(32) + ':00', ratings }, { receipt: prepareLabReceipt({ ...scope, userId: OTHER }, input).evaluation_receipt, ratings }, { receipt: prepareLabReceipt(scope, input, Date.now() - 3600001).evaluation_receipt, ratings }]) {
      expect((await POST(req(body), p())).status).toBe(400);
    }
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it.each([['42501', 403], ['P0002', 404], ['54000', 409], ['XX000', 500]])('handles database failure %s without exposing contents', async (code, status) => {
    h.rpc.mockResolvedValue({ data: null, error: { code, message: 'secret synthetic contents' } });
    const res = await POST(req({ receipt: receipt(), ratings }), p());
    expect(res.status).toBe(status); expect(JSON.stringify(await res.json())).not.toContain('secret');
  });
});
