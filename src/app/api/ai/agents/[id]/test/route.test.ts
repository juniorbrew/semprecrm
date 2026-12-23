import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, model: vi.fn(), rpc: vi.fn(), cryptoUnavailable: false }));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => ({}) }));
vi.mock('@/lib/ai/run-model-call', () => ({ runModelCall: h.model }));
vi.mock('@/lib/whatsapp/encryption', async original => {
  const actual = await original<typeof import('@/lib/whatsapp/encryption')>();
  return { ...actual, encrypt: (text: string) => { if (h.cryptoUnavailable) throw new Error('synthetic key unavailable'); return actual.encrypt(text); } };
});
vi.mock('@/lib/auth/account', async original => {
  const actual = await original<typeof import('@/lib/auth/account')>();
  const { makeFakeDb } = await import('@/lib/ai/fake-db.test-helper');
  return { ...actual, requireRole: vi.fn(async () => ({ accountId: ACC, userId: USER, account: { name: 'Synthetic' }, supabase: makeFakeDb(h.tables, h.rpc) })), requireModule: vi.fn() };
});
import { POST } from './route';
import { readLabReceipt } from '@/lib/ai/lab-receipt';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
const ACC = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const ITEM = '44444444-4444-4444-8444-444444444444';
const CHUNK = '55555555-5555-4555-8555-555555555555';
const request = (body: unknown) => new Request('http://localhost/api/ai/agents/test', { method: 'POST', body: JSON.stringify(body) });
const p = { params: Promise.resolve({ id: AGENT }) };
beforeEach(() => {
  __resetRateLimitForTests(); h.cryptoUnavailable = false;
  h.tables = { ai_agents: [{ id: AGENT, account_id: ACC, name: 'Synthetic', instructions: 'server instructions', knowledge_enabled: false }], ai_settings: [{ account_id: ACC, instructions: 'account instructions' }] };
  h.model.mockReset().mockResolvedValue({ text: 'server reply', model: 'test', inputTokens: 10, outputTokens: 5, costCents: 0.25 });
  h.rpc.mockReset().mockResolvedValue({ data: [], error: null });
});
describe('evaluation opt-in', () => {
  it('leaves ordinary tests transient and unchanged', async () => {
    const res = await POST(request({ message: 'hello' }), p);
    expect(res.status).toBe(200); expect(await res.json()).not.toHaveProperty('evaluation_receipt');
    expect(h.tables.ai_lab_evaluations).toBeUndefined();
  });
  it.each([{ prepare_evaluation: 'true' }, { prepare_evaluation: true, scenario_id: 'invalid' }, { prepare_evaluation: true, scenario_id: 1 }])('rejects malformed preparation before billing %j', async fields => {
    expect((await POST(request({ message: 'hello', ...fields }), p)).status).toBe(400);
    expect(h.model).not.toHaveBeenCalled();
  });
  it('checks encryption availability before billing', async () => {
    h.cryptoUnavailable = true;
    expect((await POST(request({ message: 'hello', prepare_evaluation: true }), p)).status).toBe(500);
    expect(h.model).not.toHaveBeenCalled();
  });
  it('binds only server result, instructions and the actual published KB references', async () => {
    h.tables.ai_agents[0].knowledge_enabled = true;
    h.tables.ai_agents[0].api_key = 'synthetic forbidden snapshot field';
    h.rpc.mockResolvedValue({ data: [{ item_id: ITEM, chunk_id: CHUNK, title: 'Published', content: 'approved knowledge', version_no: 2, rank: 0.8 }], error: null });
    const res = await POST(request({ message: 'hello', prepare_evaluation: true, scenario_id: 'buy', result: { text: 'forged' }, snapshot: { api_key: 'forged' } }), p);
    expect(res.status).toBe(200);
    const body = await res.json();
    const receipt = readLabReceipt(body.evaluation_receipt, { accountId: ACC, userId: USER, agentId: AGENT });
    expect(receipt).toMatchObject({ message: 'hello', scenario_id: 'buy', result: { text: 'server reply', cost_cents: 0.25, knowledge: [{ item_id: ITEM, version_no: 2, chunk_id: CHUNK, content: 'approved knowledge' }] }, snapshot: { agent: { instructions: 'server instructions' }, account_instructions: 'account instructions' } });
    expect(h.rpc).toHaveBeenCalledWith('ai_lab_search_knowledge', expect.objectContaining({ p_account_id: ACC }));
    expect(JSON.stringify(receipt)).not.toContain('api_key');
    expect(h.tables.ai_lab_evaluations).toBeUndefined();
  });
});
