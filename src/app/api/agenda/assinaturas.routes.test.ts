import { beforeEach, describe, expect, it, vi } from 'vitest';

// Route-level checks for the monthly subscriptions (migration 121): who may do what, that the account and the actor come
// from the session only, validation, and a read-only account being refused. The Asaas flow is covered in
// src/lib/booking-subscriptions/payments.test.ts.

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  readOnly: false,
  anonymous: false,
  tables: {} as Record<string, Row[]>,
  rpcCalls: [] as { fn: string; args: Record<string, unknown> }[],
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));
vi.mock('@/lib/audit-server', () => ({ audit: vi.fn(async () => true) }));

vi.mock('@/lib/automations/admin-client', async () => {
  const { makeFakeDb } = await import('@/lib/lgpd/fake-db.test-helper');
  return {
    supabaseAdmin: () =>
      makeFakeDb(h.tables, {
        rpc: (fn, args) => {
          h.rpcCalls.push({ fn, args });
          return { data: { id: 'x' }, error: null };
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
      return { supabase: makeFakeDb(h.tables).db, userId: 'user-a', accountId: 'acc-a', role: h.role, account: { id: 'acc-a', name: 'X' } };
    }),
    requireModule: vi.fn(async (_c: unknown, _m: string, opts: { allowReadOnly?: boolean } = {}) => {
      if (h.readOnly && !opts.allowReadOnly) throw new actual.ReadOnlyError('trial_expired');
    }),
  };
});

import { GET as getCatalog, POST as postPlan } from './assinaturas/route';
import { PATCH as patchPlan } from './assinaturas/[id]/route';
import { GET as getSubscribers, POST as postSell } from './assinaturas/assinantes/route';
import { POST as postCancel } from './assinaturas/assinantes/[id]/cancelar/route';

const SVC = '00000000-0000-4000-8000-0000000000a1';
const PLAN = '00000000-0000-4000-8000-0000000000f1';
const OTHER_PLAN = '00000000-0000-4000-8000-0000000000f2';
const SUB = '00000000-0000-4000-8000-0000000000d0';
const CONTACT = '00000000-0000-4000-8000-0000000000c1';
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const send = (body: unknown, method = 'POST') => new Request('http://x/api', { method, body: JSON.stringify(body) });
const planBody = { name: 'Mensal', price_cents: 15000, items: [{ service_id: SVC, qty: 4 }], on_page: true, active: true };
const sale = { contact_id: CONTACT, plan_id: PLAN, cpf: '39053344705', payments: [{ method: 'cash', cents: 15000 }] };

beforeEach(() => {
  h.role = 'admin';
  h.readOnly = false;
  h.anonymous = false;
  h.rpcCalls = [];
  h.tables = {
    booking_subscription_plans: [
      { id: PLAN, account_id: 'acc-a', name: 'Mensal', price_cents: 15000, items: [{ service_id: SVC, qty: 4 }], on_page: true, active: true, created_at: '2030-01-02' },
      { id: 'p-old', account_id: 'acc-a', name: 'Antigo', price_cents: 10000, items: [{ service_id: SVC, qty: 2 }], on_page: false, active: false, created_at: '2030-01-01' },
      { id: OTHER_PLAN, account_id: 'acc-b', name: 'De outra empresa', price_cents: 10000, items: [], on_page: true, active: true, created_at: '2030-01-03' },
    ],
    booking_subscriptions: [
      { id: SUB, account_id: 'acc-a', contact_id: CONTACT, name: 'Mensal', price_cents: 15000, status: 'active', source: 'counter', sold_at: '2030-01-05T10:00:00Z', current_period_end: '2030-02-05T10:00:00Z', cancel_reason: null },
      { id: 'sub-b', account_id: 'acc-b', contact_id: 'other', name: 'Outra', price_cents: 100, status: 'active', source: 'counter', sold_at: '2030-01-06T10:00:00Z', current_period_end: null, cancel_reason: null },
    ],
    booking_client_packages: [],
    booking_client_package_items: [],
    contacts: [{ id: CONTACT, account_id: 'acc-a', name: 'Ana', phone: '+5511999990001' }],
    agenda_services: [{ id: SVC, account_id: 'acc-a', name: 'Corte', price_cents: 4000 }],
  };
});

describe('plan catalog', () => {
  it('401 without a session, 403 for a viewer', async () => {
    h.anonymous = true;
    expect((await getCatalog()).status).toBe(401);
    h.anonymous = false;
    h.role = 'viewer';
    expect((await getCatalog()).status).toBe(403);
  });

  it('an agent reads the active plans of THEIR company and cannot edit; an admin sees all and can', async () => {
    h.role = 'agent';
    const a = await (await getCatalog()).json();
    expect(a.can_edit).toBe(false);
    expect(a.catalog.map((p: Row) => p.id)).toEqual([PLAN]);
    h.role = 'admin';
    const b = await (await getCatalog()).json();
    expect(b.can_edit).toBe(true);
    expect(b.catalog.map((p: Row) => p.id).sort()).toEqual(['p-old', PLAN].sort());
  });

  it('only admin or owner creates: the account comes from the session, not the body', async () => {
    h.role = 'agent';
    expect((await postPlan(send(planBody))).status).toBe(403);
    expect(h.tables.booking_subscription_plans).toHaveLength(3);
    h.role = 'owner';
    expect((await postPlan(send({ ...planBody, account_id: 'acc-b' }))).status).toBe(201);
    expect(h.tables.booking_subscription_plans.at(-1)).toMatchObject({ account_id: 'acc-a', name: 'Mensal' });
  });

  it('validates the plan and refuses a read-only account', async () => {
    for (const bad of [{ ...planBody, price_cents: 50 }, { ...planBody, items: [] }, { ...planBody, name: '' }, { ...planBody, items: [{ service_id: SVC, qty: 0 }] }]) {
      expect((await postPlan(send(bad))).status).toBe(400);
    }
    h.readOnly = true;
    expect((await postPlan(send(planBody))).status).toBe(402);
    expect(h.tables.booking_subscription_plans).toHaveLength(3);
  });

  it('PATCH: admin only, scoped to the company (a plan of another one is a 404)', async () => {
    h.role = 'agent';
    expect((await patchPlan(send({ active: false }, 'PATCH'), ctx(PLAN))).status).toBe(403);
    h.role = 'admin';
    expect((await patchPlan(send({ active: false }, 'PATCH'), ctx(PLAN))).status).toBe(200);
    expect(h.tables.booking_subscription_plans.find((p) => p.id === PLAN)?.active).toBe(false);
    expect((await patchPlan(send({ active: false }, 'PATCH'), ctx(OTHER_PLAN))).status).toBe(404);
    expect(h.tables.booking_subscription_plans.find((p) => p.id === OTHER_PLAN)?.active).toBe(true);
  });
});

describe('subscribers', () => {
  it('lists only the session company, to agent+', async () => {
    h.role = 'agent';
    const res = await getSubscribers(new Request('http://x/api/agenda/assinaturas/assinantes'));
    expect(res.status).toBe(200);
    const { subscribers } = await res.json();
    expect(subscribers.map((s: Row) => s.id)).toEqual([SUB]);
    h.role = 'viewer';
    expect((await getSubscribers(new Request('http://x/api'))).status).toBe(403);
  });

  it('the counter sale is refused for a viewer and a read-only account, and bad bodies are a 400 before anything runs', async () => {
    h.role = 'viewer';
    expect((await postSell(send(sale))).status).toBe(403);
    h.role = 'agent';
    h.readOnly = true;
    expect((await postSell(send(sale))).status).toBe(402);
    h.readOnly = false;
    for (const bad of [{ ...sale, payments: [] }, { ...sale, cpf: '' }, { ...sale, plan_id: 'x' }, { ...sale, payments: [{ method: 'gold', cents: 100 }] }]) {
      expect((await postSell(send(bad))).status).toBe(400);
    }
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('cancelling is for admin+ only and refuses a read-only account', async () => {
    h.role = 'agent';
    expect((await postCancel(send({ reason: 'x' }), ctx(SUB))).status).toBe(403);
    h.role = 'admin';
    h.readOnly = true;
    expect((await postCancel(send({ reason: 'x' }), ctx(SUB))).status).toBe(402);
    h.readOnly = false;
    expect((await postCancel(send({ reason: '' }), ctx(SUB))).status).toBe(400);
    expect(h.rpcCalls).toHaveLength(0);
  });
});
