import { describe, expect, it } from 'vitest';
import { encrypt } from '@/lib/whatsapp/encryption';
import { prepareLabReceipt, readLabReceipt, LAB_RECEIPT_TTL_MS } from './lab-receipt';

const scope = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', agentId: '33333333-3333-4333-8333-333333333333' };
const input = { message: 'synthetic', customer_name: null, scenario_id: 'buy', result: { text: 'reply', parts: ['reply'], model: 'test', input_tokens: 1, output_tokens: 2, cost_cents: 0.2, latency_ms: 3, knowledge: [] }, snapshot: { agent: { instructions: 'approved' }, account_instructions: null } };
const now = 1791800000000;
describe('authenticated evaluation receipts', () => {
  it('encrypts the authoritative payload, purpose, scope, UUID and one-hour TTL', () => {
    const prepared = prepareLabReceipt(scope, input, now);
    expect(prepared.evaluation_receipt).not.toContain('synthetic');
    expect(prepared.evaluation_receipt.split(':')).toHaveLength(3);
    expect(prepared.evaluation_expires_at).toBe(new Date(now + LAB_RECEIPT_TTL_MS).toISOString());
    expect(readLabReceipt(prepared.evaluation_receipt, scope, now)).toMatchObject({ ...input, ...scope, purpose: 'ai_lab_evaluation', testId: expect.any(String) });
  });
  it('rejects tampering, CBC, foreign purpose, oversize and malformed data with one generic error', () => {
    const prepared = prepareLabReceipt(scope, input, now);
    const payload = readLabReceipt(prepared.evaluation_receipt, scope, now);
    for (const bad of [prepared.evaluation_receipt.slice(0, -1) + 'x', '0'.repeat(32) + ':00', 'x'.repeat(300001), encrypt(JSON.stringify({ ...payload, purpose: 'other' })), encrypt('{}'), encrypt(JSON.stringify({ ...payload, result: null }))]) {
      expect(() => readLabReceipt(bad, scope, now)).toThrow('Invalid or expired evaluation receipt');
    }
  });
  it('rejects any mismatched identity, expiry and future issue time', () => {
    const { evaluation_receipt: receipt } = prepareLabReceipt(scope, input, now);
    for (const key of ['accountId', 'userId', 'agentId'] as const) {
      expect(() => readLabReceipt(receipt, { ...scope, [key]: '44444444-4444-4444-8444-444444444444' }, now)).toThrow();
    }
    expect(() => readLabReceipt(receipt, scope, now + LAB_RECEIPT_TTL_MS)).toThrow();
    expect(() => readLabReceipt(receipt, scope, now - 1)).toThrow();
  });
  it('caps content before creating a receipt', () => {
    expect(() => prepareLabReceipt(scope, { ...input, result: { ...input.result, text: 'x'.repeat(100001) } }, now)).toThrow();
  });
});
