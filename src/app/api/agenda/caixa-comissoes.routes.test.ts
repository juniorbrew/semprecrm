import { beforeEach, describe, expect, it, vi } from 'vitest';

// Route-level checks for the cash register and the commissions (migration 119): who may call what, that the
// account and the actor come from the session only, and that the database function (not Node) does the sums.

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  readOnly: false,
  anonymous: false,
  rpcCalls: [] as { fn: string; args: Record<string, unknown> }[],
  rpcError: null as { code: string; message: string } | null,
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));
vi.mock('@/lib/audit-server', () => ({ audit: vi.fn(async () => true) }));

vi.mock('@/lib/automations/admin-client', async () => {
  const { makeFakeDb } = await import('@/lib/lgpd/fake-db.test-helper');
  const answer = (fn: string) => {
    if (fn === 'booking_cash_summary') return { day: '2030-01-10', closings: 2, cash_cents: 4000, cash_day: null };
    if (fn === 'booking_commission_summary') return [{ resource_id: 'r1', resource_name: 'Ana', appointments: 2, base_cents: 15000, commission_cents: 1500 }];
    if (fn === 'booking_commission_lines' || fn === 'booking_cash_closings') return [];
    return { id: 'x' };
  };
  return {
    supabaseAdmin: () =>
      makeFakeDb({ accounts: [{ id: 'acc-a', preferences: { business_hours: { timezone: 'America/Sao_Paulo' } } }] } as never, {
        rpc: (fn, args) => {
          h.rpcCalls.push({ fn, args });
          return h.rpcError ? { data: null, error: h.rpcError } : { data: answer(fn), error: null };
        },
      }).db,
  };
});

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/account')>();
  const { hasMinRole } = await import('@/lib/auth/roles');
  const { makeFakeDb } = await import('@/lib/lgpd/fake-db.test-helper');
  return {
    ...actual,
    requireRole: vi.fn(async (min: 'admin') => {
      if (h.anonymous) throw new actual.UnauthorizedError();
      if (!hasMinRole(h.role as 'admin', min)) throw new actual.ForbiddenError('Insufficient role');
      return { supabase: makeFakeDb({}).db, userId: 'user-a', accountId: 'acc-a', role: h.role, account: { id: 'acc-a', name: 'X' } };
    }),
    requireModule: vi.fn(async (_c: unknown, _m: string, opts: { allowReadOnly?: boolean } = {}) => {
      if (h.readOnly && !opts.allowReadOnly) throw new actual.ReadOnlyError('trial_expired');
    }),
  };
});

import { GET as getCaixa, POST as postCaixa } from './caixa/route';
import { POST as postReabrirDia } from './caixa/reabrir/route';
import { GET as getComissoes } from './comissoes/route';

const get = (path: string) => new Request(`http://x${path}`);
const post = (body: unknown) => new Request('http://x/api', { method: 'POST', body: JSON.stringify(body) });
const check = { day: '2030-01-10', opening_cents: 5000, counted_cents: 9000, note: 'ok' };

beforeEach(() => {
  h.role = 'admin';
  h.readOnly = false;
  h.anonymous = false;
  h.rpcCalls = [];
  h.rpcError = null;
});

describe('caixa', () => {
  it('only admin or owner: 401 without a session, 403 for agent and viewer, nothing reaches the database', async () => {
    h.anonymous = true;
    expect((await getCaixa(get('/api/agenda/caixa?day=2030-01-10'))).status).toBe(401);
    h.anonymous = false;
    for (const role of ['viewer', 'agent']) {
      h.role = role;
      expect((await getCaixa(get('/api/agenda/caixa?day=2030-01-10'))).status).toBe(403);
      expect((await postCaixa(post(check))).status).toBe(403);
      expect((await postReabrirDia(post({ day: '2030-01-10' }))).status).toBe(403);
    }
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('GET asks the database for the sums of the day with the session account and user', async () => {
    h.role = 'owner';
    const res = await getCaixa(get('/api/agenda/caixa?day=2030-01-10'));
    expect(res.status).toBe(200);
    expect((await res.json()).summary.cash_cents).toBe(4000);
    expect(h.rpcCalls.map((c) => c.fn).sort()).toEqual(['booking_cash_closings', 'booking_cash_summary']);
    expect(h.rpcCalls[0].args).toMatchObject({ p_account_id: 'acc-a', p_actor_id: 'user-a', p_day: '2030-01-10' });
  });

  it('GET without a day uses today in the account zone; a bad day is a 400', async () => {
    expect((await getCaixa(get('/api/agenda/caixa'))).status).toBe(200);
    expect((await getCaixa(get('/api/agenda/caixa?day=2030-02-31'))).status).toBe(400);
  });

  it('POST checks the drawer with the session user, not the body; validates the money; refuses a read-only account', async () => {
    const res = await postCaixa(post({ ...check, account_id: 'acc-b', actor_id: 'other' }));
    expect(res.status).toBe(200);
    expect(h.rpcCalls[0]).toMatchObject({ fn: 'booking_cash_close_day', args: { p_account_id: 'acc-a', p_actor_id: 'user-a', p_day: '2030-01-10', p_opening_cents: 5000, p_counted_cents: 9000, p_note: 'ok' } });
    expect((await postCaixa(post({ ...check, counted_cents: -1 }))).status).toBe(400);
    expect((await postCaixa(post({ ...check, opening_cents: 1.5 }))).status).toBe(400);
    h.readOnly = true;
    expect((await postCaixa(post(check))).status).toBe(402);
  });

  it('database refusals reach the person with a status and a message', async () => {
    h.rpcError = { code: 'AG020', message: 'x' };
    const res = await postCaixa(post(check));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/Atualize a tela/);
  });

  it('reopening a day goes through the database function', async () => {
    const res = await postReabrirDia(post({ day: '2030-01-10' }));
    expect(res.status).toBe(200);
    expect(h.rpcCalls[0]).toMatchObject({ fn: 'booking_cash_reopen_day', args: { p_account_id: 'acc-a', p_actor_id: 'user-a', p_day: '2030-01-10' } });
  });
});

describe('comissoes', () => {
  it('any member with the calendar module may ask; the database decides what comes back', async () => {
    for (const role of ['viewer', 'agent', 'admin']) {
      h.role = role;
      const res = await getComissoes(get('/api/agenda/comissoes?from=2030-01-01&to=2030-01-31'));
      expect(res.status).toBe(200);
      expect((await res.json()).rows[0].commission_cents).toBe(1500);
    }
    expect(h.rpcCalls.every((c) => c.fn === 'booking_commission_summary' && c.args.p_actor_id === 'user-a' && c.args.p_account_id === 'acc-a')).toBe(true);
  });

  it('401 without a session; the period defaults to the current month', async () => {
    h.anonymous = true;
    expect((await getComissoes(get('/api/agenda/comissoes'))).status).toBe(401);
    h.anonymous = false;
    const body = await (await getComissoes(get('/api/agenda/comissoes'))).json();
    expect(body.from).toMatch(/^\d{4}-\d{2}-01$/);
    expect(body.to >= body.from).toBe(true);
  });

  it('with resource_id it lists that professional closings; bad input is a 400; a 42501 from the database is a 403', async () => {
    const r1 = '22222222-2222-4222-8222-222222222222';
    const res = await getComissoes(get(`/api/agenda/comissoes?from=2030-01-01&to=2030-01-31&resource_id=${r1}`));
    expect(res.status).toBe(200);
    expect(h.rpcCalls[0]).toMatchObject({ fn: 'booking_commission_lines', args: { p_resource_id: r1 } });
    expect((await getComissoes(get('/api/agenda/comissoes?from=nope&to=2030-01-31'))).status).toBe(400);
    expect((await getComissoes(get('/api/agenda/comissoes?from=2030-01-01&to=2030-01-31&resource_id=x'))).status).toBe(400);
    h.rpcError = { code: '42501', message: 'forbidden' };
    expect((await getComissoes(get(`/api/agenda/comissoes?from=2030-01-01&to=2030-01-31&resource_id=${r1}`))).status).toBe(403);
  });
});
