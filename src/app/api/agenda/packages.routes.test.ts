import { beforeEach, describe, expect, it, vi } from 'vitest';

// Route-level checks for the session packages (migration 120): who may do what, that the account and the actor come from
// the session only, validation, the database refusals reaching the person, and the session used when closing a bill.

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  readOnly: false,
  anonymous: false,
  tables: {} as Record<string, Row[]>,
  rpcCalls: [] as { fn: string; args: Record<string, unknown> }[],
  rpcError: null as { code: string; message: string } | null,
  usable: [] as Row[],
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));
vi.mock('@/lib/audit-server', () => ({ audit: vi.fn(async () => true) }));

vi.mock('@/lib/booking-deposits/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-deposits/service')>();
  return { ...actual, defaultDeps: () => ({ ...actual.defaultDeps(), client: () => ({ deletePayment: async () => undefined, getPayment: async () => null }) }) };
});

vi.mock('@/lib/automations/admin-client', async () => {
  const { makeFakeDb } = await import('@/lib/lgpd/fake-db.test-helper');
  return {
    supabaseAdmin: () =>
      makeFakeDb(h.tables, {
        rpc: (fn, args) => {
          h.rpcCalls.push({ fn, args });
          if (h.rpcError) return { data: null, error: h.rpcError };
          if (fn === 'booking_contact_package_items') return { data: h.usable, error: null };
          return { data: { id: 'x', status: 'active', price_cents: 30000, event_id: args.p_event_id }, error: null };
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

import { GET as getFechar, POST as postFechar } from './appointments/[id]/fechar/route';
import { GET as getCatalog, POST as postCatalog } from './pacotes/route';
import { PATCH as patchCatalog } from './pacotes/[id]/route';
import { GET as getSold, POST as postSell } from './pacotes/vendidos/route';
import { POST as postCancel } from './pacotes/vendidos/[id]/cancelar/route';

const SVC = '00000000-0000-4000-8000-0000000000a1';
const PKG = '00000000-0000-4000-8000-0000000000f1';
const OTHER_PKG = '00000000-0000-4000-8000-0000000000f2';
const CP1 = '00000000-0000-4000-8000-0000000000d0';
const CONTACT = '00000000-0000-4000-8000-0000000000c1';
const EVENT = '00000000-0000-4000-8000-0000000000e1';
const ITEM = '00000000-0000-4000-8000-0000000000b1';
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (path = '/api') => new Request(`http://x${path}`);
const send = (body: unknown, method = 'POST') => new Request('http://x/api', { method, body: JSON.stringify(body) });
const pkgBody = { name: '10 cortes', price_cents: 30000, validity_days: 90, items: [{ service_id: SVC, qty: 10 }], on_page: true, active: true };
const sale = { contact_id: CONTACT, package_id: PKG, payments: [{ method: 'cash', cents: 30000 }] };
const closing = { items: [{ label: 'Corte (pacote)', cents: 0 }], discount_cents: 0, payments: [] };

beforeEach(() => {
  h.role = 'admin';
  h.readOnly = false;
  h.anonymous = false;
  h.rpcCalls = [];
  h.rpcError = null;
  h.usable = [];
  h.tables = {
    booking_packages: [
      { id: PKG, account_id: 'acc-a', name: '10 cortes', price_cents: 30000, validity_days: 90, items: [{ service_id: SVC, qty: 10 }], on_page: true, active: true, created_at: '2030-01-02' },
      { id: 'p-old', account_id: 'acc-a', name: 'Antigo', price_cents: 10000, validity_days: null, items: [{ service_id: SVC, qty: 2 }], on_page: false, active: false, created_at: '2030-01-01' },
      { id: OTHER_PKG, account_id: 'acc-b', name: 'De outra empresa', price_cents: 10000, validity_days: null, items: [], on_page: true, active: true, created_at: '2030-01-03' },
    ],
    booking_client_packages: [
      { id: CP1, account_id: 'acc-a', contact_id: CONTACT, name: '10 cortes', price_cents: 30000, status: 'active', source: 'counter', sold_at: '2030-01-05T10:00:00Z', expires_at: null, cancel_reason: null },
      { id: 'cp2', account_id: 'acc-b', contact_id: 'other', name: 'Outro', price_cents: 100, status: 'active', source: 'counter', sold_at: '2030-01-06T10:00:00Z', expires_at: null, cancel_reason: null },
    ],
    booking_client_package_items: [{ id: ITEM, client_package_id: CP1, account_id: 'acc-a', service_id: SVC, qty: 10, used: 3, session_value_cents: 3000 }],
    contacts: [{ id: CONTACT, account_id: 'acc-a', name: 'Ana', phone: '+5511999990001' }],
    agenda_services: [{ id: SVC, account_id: 'acc-a', name: 'Corte', price_cents: 4000 }],
    calendar_events: [{ id: EVENT, account_id: 'acc-a', status: 'confirmed', service_id: SVC, contact_id: CONTACT }],
    booking_closings: [],
    booking_deposits: [],
  };
});

describe('catalog', () => {
  it('401 without a session, 403 for a viewer', async () => {
    h.anonymous = true;
    expect((await getCatalog()).status).toBe(401);
    h.anonymous = false;
    h.role = 'viewer';
    expect((await getCatalog()).status).toBe(403);
  });

  it('an agent reads the active packages of THEIR company and cannot edit; an admin sees all and can', async () => {
    h.role = 'agent';
    const a = await (await getCatalog()).json();
    expect(a.can_edit).toBe(false);
    expect(a.catalog.map((p: Row) => p.id)).toEqual([PKG]);
    h.role = 'admin';
    const b = await (await getCatalog()).json();
    expect(b.can_edit).toBe(true);
    expect(b.catalog.map((p: Row) => p.id).sort()).toEqual(['p-old', PKG].sort());
  });

  it('only admin or owner creates: the account comes from the session, not the body', async () => {
    h.role = 'agent';
    expect((await postCatalog(send(pkgBody))).status).toBe(403);
    expect(h.tables.booking_packages).toHaveLength(3);
    h.role = 'owner';
    const res = await postCatalog(send({ ...pkgBody, account_id: 'acc-b' }));
    expect(res.status).toBe(201);
    const created = h.tables.booking_packages.at(-1)!;
    expect(created).toMatchObject({ account_id: 'acc-a', name: '10 cortes' });
  });

  it('validates the package (price, items, validity) and refuses a read-only account', async () => {
    for (const bad of [{ ...pkgBody, price_cents: 50 }, { ...pkgBody, items: [] }, { ...pkgBody, validity_days: 0 }, { ...pkgBody, name: '' }, { ...pkgBody, items: [{ service_id: SVC, qty: 0 }] }]) {
      expect((await postCatalog(send(bad))).status).toBe(400);
    }
    h.readOnly = true;
    expect((await postCatalog(send(pkgBody))).status).toBe(402);
    expect(h.tables.booking_packages).toHaveLength(3);
  });

  it('PATCH: admin only, scoped to the company (a package of another one is a 404)', async () => {
    h.role = 'agent';
    expect((await patchCatalog(send({ active: false }, 'PATCH'), ctx(PKG))).status).toBe(403);
    h.role = 'admin';
    expect((await patchCatalog(send({ active: false }, 'PATCH'), ctx(PKG))).status).toBe(200);
    expect(h.tables.booking_packages.find((p) => p.id === PKG)?.active).toBe(false);
    expect((await patchCatalog(send({ active: false }, 'PATCH'), ctx(OTHER_PKG))).status).toBe(404);
    expect(h.tables.booking_packages.find((p) => p.id === OTHER_PKG)?.active).toBe(true);
    expect((await patchCatalog(send({}, 'PATCH'), ctx(PKG))).status).toBe(400);
  });
});

describe('packages sold', () => {
  it('lists what is left of each package, only of the session company', async () => {
    h.role = 'agent';
    const res = await getSold(get('/api/agenda/pacotes/vendidos'));
    expect(res.status).toBe(200);
    const { sold } = await res.json();
    expect(sold).toHaveLength(1);
    expect(sold[0]).toMatchObject({ id: CP1, contact_name: 'Ana', status: 'active', items: [{ service: 'Corte', qty: 10, used: 3 }] });
    h.role = 'viewer';
    expect((await getSold(get())).status).toBe(403);
  });

  it('an agent sells at the counter: the actor and the account come from the session', async () => {
    h.role = 'agent';
    const res = await postSell(send({ ...sale, account_id: 'acc-b', actor_id: 'someone-else' }));
    expect(res.status).toBe(201);
    expect(h.rpcCalls).toHaveLength(1);
    expect(h.rpcCalls[0]).toMatchObject({
      fn: 'booking_package_sell_counter',
      args: { p_account_id: 'acc-a', p_actor_id: 'user-a', p_contact_id: CONTACT, p_package_id: PKG, p_payments: [{ method: 'cash', cents: 30000 }] },
    });
  });

  it('a viewer cannot sell; a read-only account cannot sell; bad payments are a 400 before the database', async () => {
    h.role = 'viewer';
    expect((await postSell(send(sale))).status).toBe(403);
    h.role = 'agent';
    h.readOnly = true;
    expect((await postSell(send(sale))).status).toBe(402);
    h.readOnly = false;
    for (const bad of [{ ...sale, payments: [] }, { ...sale, payments: [{ method: 'gold', cents: 100 }] }, { ...sale, payments: [{ method: 'cash', cents: 0 }] }, { ...sale, contact_id: 'x' }]) {
      expect((await postSell(send(bad))).status).toBe(400);
    }
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('the database refusals reach the person: checked day, unavailable package, sums, permission', async () => {
    h.role = 'agent';
    const cases: [string, number, RegExp][] = [
      ['AG019', 409, /caixa deste dia/],
      ['AG021', 404, /não encontrado/],
      ['AG015', 400, /valores não conferem/],
      ['42501', 403, /permissão/],
    ];
    for (const [code, status, text] of cases) {
      h.rpcError = { code, message: 'x' };
      const res = await postSell(send(sale));
      expect(res.status).toBe(status);
      expect((await res.json()).error).toMatch(text);
    }
    h.rpcError = { code: 'XX000', message: 'boom: secret detail' };
    const res = await postSell(send(sale));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret');
  });

  it('cancel: admin or owner only; the reason is required; the database function gets the session actor', async () => {
    h.role = 'agent';
    expect((await postCancel(send({ reason: 'x' }), ctx(CP1))).status).toBe(403);
    h.role = 'admin';
    expect((await postCancel(send({ reason: '   ' }), ctx(CP1))).status).toBe(400);
    expect((await postCancel(send({ reason: 'x' }), ctx('not-a-uuid'))).status).toBe(404);
    expect(h.rpcCalls).toHaveLength(0);
    const id = '00000000-0000-4000-8000-0000000000d1';
    h.tables.booking_client_packages.push({ id, account_id: 'acc-a', contact_id: CONTACT, name: 'x', price_cents: 100, status: 'active', source: 'counter', asaas_payment_id: null });
    const res = await postCancel(send({ reason: 'Cliente desistiu' }), ctx(id));
    expect(res.status).toBe(200);
    expect(h.rpcCalls[0]).toMatchObject({ fn: 'booking_package_cancel', args: { p_account_id: 'acc-a', p_actor_id: 'user-a', p_id: id, p_reason: 'Cliente desistiu' } });
  });

  it('cancelling a package of another company is a 404 and reaches no function', async () => {
    h.tables.booking_client_packages.push({ id: '00000000-0000-4000-8000-0000000000d2', account_id: 'acc-b', status: 'active' });
    const res = await postCancel(send({ reason: 'x' }), ctx('00000000-0000-4000-8000-0000000000d2'));
    expect(res.status).toBe(404);
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('cancelling twice: the database answers AG023 and the person is told to refresh', async () => {
    const id = '00000000-0000-4000-8000-0000000000d3';
    h.tables.booking_client_packages.push({ id, account_id: 'acc-a', status: 'cancelled' });
    h.rpcError = { code: 'AG023', message: 'x' };
    const res = await postCancel(send({ reason: 'x' }), ctx(id));
    expect(res.status).toBe(409);
  });
});

describe('closing a bill with a session', () => {
  it('GET offers the sessions the client may use, the one that expires first first', async () => {
    h.role = 'agent';
    h.usable = [{ item_id: ITEM, client_package_id: CP1, package_name: '10 cortes', qty: 10, used: 3, remaining: 7, expires_at: '2030-03-15T00:00:00Z', session_value_cents: 3000 }];
    const res = await getFechar(get(), ctx(EVENT));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.packages).toEqual([{ item_id: ITEM, package_name: '10 cortes', qty: 10, used: 3, remaining: 7, expires_at: '2030-03-15T00:00:00Z' }]);
    expect(h.rpcCalls[0]).toMatchObject({ fn: 'booking_contact_package_items', args: { p_account_id: 'acc-a', p_contact_id: CONTACT } });
    // The value of a session (the commission base) is not part of this answer.
    expect(JSON.stringify(body)).not.toContain('session_value');
  });

  it('POST passes the chosen session to the database function; the actor is the session user', async () => {
    h.role = 'agent';
    const res = await postFechar(send({ ...closing, package_item_ids: [ITEM] }), ctx(EVENT));
    expect(res.status).toBe(200);
    expect(h.rpcCalls[0]).toMatchObject({ fn: 'booking_close_appointment', args: { p_account_id: 'acc-a', p_actor_id: 'user-a', p_event_id: EVENT, p_package_item_ids: [ITEM] } });
  });

  it('without a session the list is empty; more than one session or a bad id is a 400', async () => {
    h.role = 'agent';
    await postFechar(send(closing), ctx(EVENT));
    expect(h.rpcCalls[0].args.p_package_item_ids).toEqual([]);
    h.rpcCalls = [];
    expect((await postFechar(send({ ...closing, package_item_ids: [ITEM, ITEM] }), ctx(EVENT))).status).toBe(400);
    expect((await postFechar(send({ ...closing, package_item_ids: ['x'] }), ctx(EVENT))).status).toBe(400);
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('the line of the session is marked and goes to the database as sent; its refusals reach the person', async () => {
    h.role = 'agent';
    const items = [{ label: 'Corte (pacote)', cents: 0, package: true }];
    await postFechar(send({ ...closing, items, package_item_ids: [ITEM] }), ctx(EVENT));
    expect(h.rpcCalls[0].args.p_items).toEqual(items);
    h.rpcError = { code: 'AG024', message: 'x' };
    const a = await postFechar(send({ ...closing, items, package_item_ids: [ITEM] }), ctx(EVENT));
    expect(a.status).toBe(400);
    expect((await a.json()).error).toMatch(/R\$ 0/);
    h.rpcError = { code: 'AG025', message: 'x' };
    const b = await postFechar(send({ ...closing, items, package_item_ids: [ITEM] }), ctx(EVENT));
    expect(b.status).toBe(409);
    expect((await b.json()).error).toMatch(/sinal.*já foi pago/);
  });

  it('a session that cannot be used (cancelled, expired, another client) and a package without sessions are told apart', async () => {
    h.role = 'agent';
    h.rpcError = { code: 'AG021', message: 'x' };
    const a = await postFechar(send({ ...closing, package_item_ids: [ITEM] }), ctx(EVENT));
    expect(a.status).toBe(409);
    expect((await a.json()).error).toMatch(/não pode ser usado/);
    h.rpcError = { code: 'AG022', message: 'x' };
    const b = await postFechar(send({ ...closing, package_item_ids: [ITEM] }), ctx(EVENT));
    expect(b.status).toBe(409);
    expect((await b.json()).error).toMatch(/não tem mais sessões/);
  });
});
