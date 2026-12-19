import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The public routes of the monthly subscriptions (migration 121): the customer is the signed session, the contact never comes
// from the body, a customer reads and cancels only their own contract, and no Asaas id leaves the server.

const h = vi.hoisted(() => ({
  session: { accountId: 'acc-a', pageId: 'page-1', contactId: 'contact-1', identityId: null, issuedAt: 1 } as object | null,
  contact: 'contact-1' as string | null,
  state: 'ok',
  buy: vi.fn(),
  cancel: vi.fn(),
  plans: vi.fn(),
  mine: vi.fn(),
  limited: vi.fn<(...args: unknown[]) => null>(() => null),
}));

vi.mock('@/lib/booking-page/route', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-page/route')>();
  return {
    ...actual,
    limited: (...a: unknown[]) => h.limited(...a),
    pageContext: async () => ({ db: {}, page: { id: 'page-1', account_id: 'acc-a', slug: 's' }, state: h.state }),
    sessionOf: () => h.session,
  };
});
vi.mock('@/lib/booking-page/server', () => ({ sessionContactId: async () => h.contact }));
vi.mock('@/lib/booking-deposits/service', () => ({ defaultDeps: () => ({ now: () => new Date() }) }));
vi.mock('@/lib/booking-subscriptions/payments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-subscriptions/payments')>();
  return { ...actual, subscribeWithPix: h.buy, cancelSubscription: h.cancel };
});
vi.mock('@/lib/booking-subscriptions/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-subscriptions/service')>();
  return { ...actual, publicPlans: h.plans, listMySubscriptions: h.mine };
});

import { GET as getList, POST as postBuy } from './[slug]/assinaturas/route';
import { POST as postCancel } from './[slug]/assinaturas/[id]/cancelar/route';
import { SubscriptionError } from '@/lib/booking-subscriptions/service';

const PLAN = '00000000-0000-4000-8000-0000000000f1';
const SUB = '00000000-0000-4000-8000-0000000000d1';
const slugCtx = { params: Promise.resolve({ slug: 's' }) };
const oneCtx = (id: string) => ({ params: Promise.resolve({ slug: 's', id }) });
const req = (method: string, body?: unknown) =>
  new NextRequest('http://localhost/api/agendar/s/assinaturas', {
    method,
    headers: { 'content-type': 'application/json', host: 'localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const view = { id: SUB, status: 'pending', name: 'Mensal', price_cents: 15000, pay_expires_at: '2030-01-01T00:30:00Z', pix_payload: '0002', pix_qr: 'QR' };

beforeEach(() => {
  h.session = { accountId: 'acc-a', pageId: 'page-1', contactId: 'contact-1', identityId: null, issuedAt: 1 };
  h.contact = 'contact-1';
  h.state = 'ok';
  h.limited.mockReset().mockReturnValue(null);
  h.buy.mockReset().mockResolvedValue({ ok: true, subscription: view });
  h.cancel.mockReset().mockResolvedValue('ending');
  h.plans.mockReset().mockResolvedValue([{ id: PLAN, name: 'Mensal', price_cents: 15000, items: [{ service: 'Corte', qty: 4 }] }]);
  h.mine.mockReset().mockResolvedValue([{ id: SUB, name: 'Mensal', state: 'active', items: [] }]);
});

describe('GET /assinaturas', () => {
  it('shows the plans to anyone and the customer’s own subscriptions only when signed in', async () => {
    const signedIn = await (await getList(req('GET'), slugCtx)).json();
    expect(signedIn.plans).toHaveLength(1);
    expect(signedIn.mine).toHaveLength(1);
    expect(h.mine).toHaveBeenCalledWith(expect.anything(), 'acc-a', 'contact-1');
    h.session = null;
    const signedOut = await (await getList(req('GET'), slugCtx)).json();
    expect(signedOut.plans).toHaveLength(1);
    expect(signedOut.mine).toEqual([]);
  });

  it('a page that is not fully usable sells nothing', async () => {
    h.state = 'unavailable';
    expect((await (await getList(req('GET'), slugCtx)).json()).plans).toEqual([]);
  });
});

describe('POST /assinaturas (subscribe with Pix)', () => {
  it('is limited per IP AND per page (each purchase makes a subscription in the company Asaas)', async () => {
    await postBuy(req('POST', { plano: PLAN, cpf: '52998224725' }), slugCtx);
    const call = h.limited.mock.calls.find((c) => c[2] === 'subscription-buy')!;
    expect(call[3]).toMatchObject({ limit: 10 });
    expect(call[4]).toMatchObject({ limit: 60 });
  });

  it('needs the confirmed session (401), also when the session has no contact yet', async () => {
    h.session = null;
    expect((await postBuy(req('POST', { plano: PLAN, cpf: '52998224725' }), slugCtx)).status).toBe(401);
    h.session = { accountId: 'acc-a', pageId: 'page-1', contactId: null, identityId: 'i1', issuedAt: 1 };
    h.contact = null;
    expect((await postBuy(req('POST', { plano: PLAN, cpf: '52998224725' }), slugCtx)).status).toBe(401);
    expect(h.buy).not.toHaveBeenCalled();
  });

  it('the contact and the account come from the session, never from the body; no Asaas id in the answer', async () => {
    const res = await postBuy(req('POST', { plano: PLAN, cpf: '52998224725', contact_id: 'someone-else', account_id: 'acc-b' }), slugCtx);
    expect(res.status).toBe(200);
    expect(h.buy).toHaveBeenCalledWith(expect.anything(), expect.anything(), { accountId: 'acc-a', contactId: 'contact-1', planId: PLAN, cpf: '52998224725' });
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, id: SUB, pix: { status: 'pending', cents: 15000, pix_payload: '0002' } });
    expect(JSON.stringify(body)).not.toMatch(/asaas|cus_|pay_|sub_/);
  });

  it('a bad plan id is a 400; a bad CPF is a 400 with the reason; unavailable is a 409; a failed charge is a 422', async () => {
    expect((await postBuy(req('POST', { plano: 'nope', cpf: '1' }), slugCtx)).status).toBe(400);
    h.buy.mockResolvedValueOnce({ ok: false, kind: 'cpf', message: 'CPF inválido' });
    const cpf = await postBuy(req('POST', { plano: PLAN, cpf: '1' }), slugCtx);
    expect(cpf.status).toBe(400);
    expect((await cpf.json()).reason).toBe('cpf');
    h.buy.mockResolvedValueOnce({ ok: false, kind: 'unavailable', message: 'indisponível' });
    expect((await postBuy(req('POST', { plano: PLAN, cpf: '52998224725' }), slugCtx)).status).toBe(409);
    h.buy.mockResolvedValueOnce({ ok: false, kind: 'charge', message: 'Não foi possível gerar o Pix agora.' });
    expect((await postBuy(req('POST', { plano: PLAN, cpf: '52998224725' }), slugCtx)).status).toBe(422);
  });

  it('refuses a post from another site and a page that is not usable', async () => {
    const evil = new NextRequest('http://localhost/api/agendar/s/assinaturas', {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: 'localhost', origin: 'https://evil.example' },
      body: JSON.stringify({ plano: PLAN, cpf: '52998224725' }),
    });
    expect((await postBuy(evil, slugCtx)).status).toBe(403);
    h.state = 'unavailable';
    expect((await postBuy(req('POST', { plano: PLAN, cpf: '52998224725' }), slugCtx)).status).toBe(503);
    expect(h.buy).not.toHaveBeenCalled();
  });
});

describe('POST /assinaturas/[id]/cancelar', () => {
  it('cancels the customer’s own contract: the contact comes from the session', async () => {
    const res = await postCancel(req('POST', { contact_id: 'someone-else' }), oneCtx(SUB));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, state: 'ending' });
    expect(h.cancel).toHaveBeenCalledWith(expect.anything(), expect.anything(), { accountId: 'acc-a', id: SUB, contactId: 'contact-1' });
  });

  it('tells the screen when Asaas has not confirmed yet (state pending)', async () => {
    h.cancel.mockResolvedValueOnce('pending');
    expect(await (await postCancel(req('POST', {}), oneCtx(SUB))).json()).toEqual({ ok: true, state: 'pending' });
  });

  it('still works when the page is not fully usable (the customer can always stop being charged)', async () => {
    h.state = 'unavailable';
    expect((await postCancel(req('POST', {}), oneCtx(SUB))).status).toBe(200);
  });

  it('signed out is a 401, a bad id a 404, someone else’s contract the error of the service', async () => {
    h.session = null;
    expect((await postCancel(req('POST', {}), oneCtx(SUB))).status).toBe(401);
    h.session = { accountId: 'acc-a', pageId: 'page-1', contactId: 'contact-1', identityId: null, issuedAt: 1 };
    expect((await postCancel(req('POST', {}), oneCtx('x'))).status).toBe(404);
    h.cancel.mockRejectedValueOnce(new SubscriptionError('Assinatura não encontrada.', 404));
    expect((await postCancel(req('POST', {}), oneCtx(SUB))).status).toBe(404);
  });
});
