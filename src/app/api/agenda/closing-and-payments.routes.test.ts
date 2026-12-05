import { beforeEach, describe, expect, it, vi } from 'vitest';

// Route-level checks for the closing and the payments settings: who may do what, read-only accounts,
// validation, that the account and the actor come from the session only, and that no secret is answered.

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  readOnly: false,
  anonymous: false,
  tables: {} as Record<string, Row[]>,
  rpcCalls: [] as { fn: string; args: Record<string, unknown> }[],
  rpcError: null as { code: string; message: string } | null,
  connectCalls: [] as unknown[],
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));

vi.mock('@/lib/booking-deposits/connect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-deposits/connect')>();
  return {
    ...actual,
    connectAsaas: vi.fn(async (_db: unknown, _deps: unknown, input: unknown) => {
      h.connectCalls.push(input);
      return { ok: true };
    }),
    disconnectAsaas: vi.fn(async () => ({ ok: true })),
  };
});

vi.mock('@/lib/audit-server', () => ({ audit: vi.fn(async () => true) }));

vi.mock('@/lib/automations/admin-client', async () => {
  const { makeFakeDb } = await import('@/lib/lgpd/fake-db.test-helper');
  return {
    supabaseAdmin: () =>
      makeFakeDb(h.tables, {
        rpc: (fn, args) => {
          h.rpcCalls.push({ fn, args });
          return h.rpcError ? { data: null, error: h.rpcError } : { data: { id: 'closing-1', event_id: args.p_event_id }, error: null };
        },
      }).db,
  };
});

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/account')>();
  const { hasMinRole } = await import('@/lib/auth/roles');
  const { makeFakeDb } = await import('@/lib/lgpd/fake-db.test-helper');
  const ctx = () => {
    const fake = makeFakeDb(h.tables);
    const db = fake.db as { auth?: unknown };
    db.auth = { getUser: async () => ({ data: { user: { email: 'dono@empresa.test' } } }) };
    return { supabase: db, userId: 'user-a', accountId: 'acc-a', role: h.role, account: { id: 'acc-a', name: 'X' } };
  };
  return {
    ...actual,
    requireRole: vi.fn(async (min: 'admin') => {
      if (h.anonymous) throw new actual.UnauthorizedError();
      if (!hasMinRole(h.role as 'admin', min)) throw new actual.ForbiddenError('Insufficient role');
      return ctx();
    }),
    requireModule: vi.fn(async (_c: unknown, _m: string, opts: { allowReadOnly?: boolean } = {}) => {
      if (h.readOnly && !opts.allowReadOnly) throw new actual.ReadOnlyError('trial_expired');
    }),
  };
});

import { GET as getFechar, POST as postFechar } from './appointments/[id]/fechar/route';
import { POST as postReabrir } from './appointments/[id]/reabrir/route';
import { GET as getPagamentos, PUT as putPagamentos } from './pagamentos/route';
import { DELETE as deleteConexao, POST as postConexao } from './pagamentos/conexao/route';
import { connectAsaas } from '@/lib/booking-deposits/connect';

const EV = '11111111-1111-4111-8111-111111111111';
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (body: unknown) => new Request('http://x/api', { method: 'POST', body: JSON.stringify(body) });
const bill = { items: [{ label: 'Corte', cents: 8000 }], discount_cents: 0, payments: [{ method: 'pix', cents: 8000 }] };

beforeEach(() => {
  h.role = 'admin';
  h.readOnly = false;
  h.anonymous = false;
  h.rpcCalls = [];
  h.rpcError = null;
  h.connectCalls = [];
  vi.mocked(connectAsaas).mockClear();
  h.tables = {
    calendar_events: [{ id: EV, account_id: 'acc-a', status: 'confirmed', service_id: 's1' }],
    agenda_services: [{ id: 's1', account_id: 'acc-a', name: 'Corte', price_cents: 8000 }],
    booking_deposits: [],
    booking_closings: [],
    booking_payment_settings: [
      { account_id: 'acc-a', asaas_env: 'sandbox', deposit_mode: 'percent', deposit_fixed_cents: null, deposit_percent: 30, hold_minutes: 30, asaas_key_enc: 'SECRET-ENC', webhook_token_hash: 'h'.repeat(64) },
    ],
  };
});

describe('fechar (POST)', () => {
  it('401 without a session, 403 for a viewer, 402 on a read-only account', async () => {
    h.anonymous = true;
    expect((await postFechar(post(bill), params(EV))).status).toBe(401);
    h.anonymous = false;
    h.role = 'viewer';
    expect((await postFechar(post(bill), params(EV))).status).toBe(403);
    h.role = 'agent';
    h.readOnly = true;
    expect((await postFechar(post(bill), params(EV))).status).toBe(402);
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('an agent closes: the database function gets the SESSION account and user, not what the body says', async () => {
    h.role = 'agent';
    const res = await postFechar(post({ ...bill, account_id: 'acc-b', actor_id: 'someone-else', deposit_cents: 99999 }), params(EV));
    expect(res.status).toBe(200);
    expect(h.rpcCalls).toHaveLength(1);
    expect(h.rpcCalls[0]).toMatchObject({
      fn: 'booking_close_appointment',
      args: { p_account_id: 'acc-a', p_event_id: EV, p_actor_id: 'user-a', p_discount_cents: 0 },
    });
  });

  it('takes the deposit off from OUR record, ignoring any value in the body', async () => {
    h.role = 'agent';
    h.tables.booking_deposits = [{ account_id: 'acc-a', event_id: EV, cents: 2400, status: 'paid', refund_requested_at: null }];
    // Paying the full 8000 with a 2400 deposit already paid is refused before the database.
    expect((await postFechar(post({ ...bill, deposit_cents: 0 }), params(EV))).status).toBe(400);
    expect(h.rpcCalls).toHaveLength(0);
    const ok = await postFechar(post({ ...bill, payments: [{ method: 'cash', cents: 5600 }] }), params(EV));
    expect(ok.status).toBe(200);
    expect((await ok.json()).deposit_cents).toBe(2400);
  });

  it('another account\'s deposit is not taken off (its row is not read)', async () => {
    h.role = 'agent';
    h.tables.booking_deposits = [{ account_id: 'acc-b', event_id: EV, cents: 2400, status: 'paid', refund_requested_at: null }];
    expect((await postFechar(post(bill), params(EV))).status).toBe(200);
  });

  it('refuses invalid bodies and ids', async () => {
    h.role = 'agent';
    expect((await postFechar(post({ ...bill, items: [] }), params(EV))).status).toBe(400);
    expect((await postFechar(post({ ...bill, payments: [{ method: 'cheque', cents: 8000 }] }), params(EV))).status).toBe(400);
    expect((await postFechar(post({ ...bill, items: [{ label: 'x', cents: -1 }] }), params(EV))).status).toBe(400);
    expect((await postFechar(post(bill), params('not-a-uuid'))).status).toBe(404);
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('shows the database refusal as a message with its status', async () => {
    h.role = 'agent';
    h.rpcError = { code: 'AG014', message: 'x' };
    const res = await postFechar(post(bill), params(EV));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/sinal/);
    h.rpcError = { code: '42501', message: 'forbidden' };
    expect((await postFechar(post(bill), params(EV))).status).toBe(403);
  });
});

describe('closing: attendants and admins', () => {
  it('an agent above 20% is refused before the database; an admin is not capped', async () => {
    h.role = 'agent';
    const over = { items: [{ label: 'Corte', cents: 8000 }], discount_cents: 2000, payments: [{ method: 'pix', cents: 6000 }] };
    expect((await postFechar(post(over), params(EV))).status).toBe(400);
    expect(h.rpcCalls).toHaveLength(0);
    h.role = 'admin';
    expect((await postFechar(post(over), params(EV))).status).toBe(200);
  });

  it('GET tells an agent the cap and lets an already-completed appointment without a closing be closed', async () => {
    h.role = 'agent';
    h.tables.calendar_events[0].status = 'completed';
    const body = await (await getFechar(new Request('http://x/api'), params(EV))).json();
    expect(body).toMatchObject({ can_close: true, discount_limit_pct: 20 });
    h.role = 'admin';
    expect((await (await getFechar(new Request('http://x/api'), params(EV))).json()).discount_limit_pct).toBeNull();
  });
});

describe('fechar (GET)', () => {
  it('shows the price, the deposit situation and who may reopen; a viewer cannot', async () => {
    h.role = 'agent';
    h.tables.booking_deposits = [{ account_id: 'acc-a', event_id: EV, cents: 2400, status: 'paid', expires_at: 'x', pix_payload: 'SECRET-PIX', asaas_payment_id: 'pay_1' }];
    const res = await getFechar(new Request('http://x/api'), params(EV));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'confirmed', service: { name: 'Corte', price_cents: 8000 }, can_close: true, can_reopen: false });
    expect(body.deposit).toEqual({ cents: 2400, status: 'paid', expires_at: 'x' });
    expect(JSON.stringify(body)).not.toMatch(/SECRET-PIX|pay_1/);
    h.role = 'viewer';
    expect((await getFechar(new Request('http://x/api'), params(EV))).status).toBe(403);
  });

  it('an appointment of another account is a 404', async () => {
    h.role = 'agent';
    h.tables.calendar_events = [{ id: EV, account_id: 'acc-b', status: 'confirmed', service_id: 's1' }];
    expect((await getFechar(new Request('http://x/api'), params(EV))).status).toBe(404);
  });
});

describe('reabrir', () => {
  it('only admin or owner: an agent gets 403 and the database is never asked', async () => {
    h.role = 'agent';
    expect((await postReabrir(post({}), params(EV))).status).toBe(403);
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('an admin reopens, as themself', async () => {
    h.role = 'admin';
    expect((await postReabrir(post({}), params(EV))).status).toBe(200);
    expect(h.rpcCalls[0]).toEqual({ fn: 'booking_reopen_closing', args: { p_account_id: 'acc-a', p_event_id: EV, p_actor_id: 'user-a' } });
  });

  it('a read-only account cannot reopen', async () => {
    h.readOnly = true;
    expect((await postReabrir(post({}), params(EV))).status).toBe(402);
  });
});

describe('payments settings', () => {
  it('GET never answers the key, the token or the notice id', async () => {
    const res = await getPagamentos();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ connected: true, env: 'sandbox', deposit_mode: 'percent', deposit_fixed_cents: null, deposit_percent: 30, hold_minutes: 30 });
    expect(JSON.stringify(body)).not.toMatch(/SECRET-ENC|hhhh/);
  });

  it('is admin only', async () => {
    h.role = 'agent';
    expect((await getPagamentos()).status).toBe(403);
    expect((await putPagamentos(post({ deposit_mode: 'none', deposit_fixed_cents: null, deposit_percent: null, hold_minutes: 30 }))).status).toBe(403);
    expect((await postConexao(post({ env: 'sandbox', key: 'x'.repeat(30) }))).status).toBe(403);
    expect((await deleteConexao()).status).toBe(403);
    expect(connectAsaas).not.toHaveBeenCalled();
  });

  it('saves the rules and refuses nonsense', async () => {
    const good = await putPagamentos(post({ deposit_mode: 'fixed', deposit_fixed_cents: 3000, deposit_percent: null, hold_minutes: 45 }));
    expect(good.status).toBe(200);
    expect(await good.json()).toMatchObject({ deposit_mode: 'fixed', deposit_fixed_cents: 3000, hold_minutes: 45 });
    expect((await putPagamentos(post({ deposit_mode: 'fixed', deposit_fixed_cents: 50, deposit_percent: null, hold_minutes: 45 }))).status).toBe(400);
    expect((await putPagamentos(post({ deposit_mode: 'percent', deposit_fixed_cents: null, deposit_percent: 101, hold_minutes: 45 }))).status).toBe(400);
    expect((await putPagamentos(post({ deposit_mode: 'none', deposit_fixed_cents: null, deposit_percent: null, hold_minutes: 5 }))).status).toBe(400);
  });

  it('a read-only account cannot change anything', async () => {
    h.readOnly = true;
    expect((await putPagamentos(post({ deposit_mode: 'none', deposit_fixed_cents: null, deposit_percent: null, hold_minutes: 30 }))).status).toBe(402);
    expect((await postConexao(post({ env: 'sandbox', key: 'x'.repeat(30) }))).status).toBe(402);
    expect((await deleteConexao()).status).toBe(402);
    expect((await getPagamentos()).status).toBe(200); // reading still works
  });

  it('connect uses the session account and answers no key', async () => {
    const key = '$aact_super_secret_key_0123456789';
    const res = await postConexao(post({ env: 'sandbox', key, account_id: 'acc-b' }));
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).not.toContain(key);
    expect(h.connectCalls[0]).toMatchObject({ accountId: 'acc-a', env: 'sandbox', key, notifyEmail: 'dono@empresa.test' });
  });

  it('connect refuses an unknown environment and no body', async () => {
    expect((await postConexao(post({ env: 'staging', key: 'x'.repeat(30) }))).status).toBe(400);
    expect((await postConexao(post({}))).status).toBe(400);
    expect(connectAsaas).not.toHaveBeenCalled();
  });
});
