import { describe, expect, it } from 'vitest';

import { commissionPercent, resourcePatchSchema, resourceSchema } from './schemas';

describe('commission percent', () => {
  it('0 to 100 with at most two decimals', () => {
    for (const ok of [0, 10, 12.34, 100, 0.01]) expect(commissionPercent.safeParse(ok).success).toBe(true);
    for (const bad of [-0.01, 100.01, 12.345, Number.NaN]) expect(commissionPercent.safeParse(bad).success).toBe(false);
  });

  it('a professional takes a default and a percent per service; empty is null', () => {
    const s = '11111111-1111-4111-8111-111111111111';
    const r = resourceSchema.parse({ name: 'Ana', commission_percent: 15, service_commissions: { [s]: 40 } });
    expect(r.commission_percent).toBe(15);
    expect(resourceSchema.parse({ name: 'Ana' }).commission_percent).toBeNull();
    expect(resourceSchema.safeParse({ name: 'Ana', commission_percent: 101 }).success).toBe(false);
    expect(resourceSchema.safeParse({ name: 'Ana', service_commissions: { notauuid: 10 } }).success).toBe(false);
    expect(resourceSchema.parse({ name: 'Ana', service_commissions: { [s]: null } }).service_commissions).toEqual({ [s]: null });
  });

  it('a patch that does not mention it leaves it alone', () => {
    expect('commission_percent' in resourcePatchSchema.parse({ name: 'Ana' })).toBe(false);
  });
});
