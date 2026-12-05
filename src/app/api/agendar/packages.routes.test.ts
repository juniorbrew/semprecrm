import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The public routes of the session packages (migration 120): the customer is the signed session, the contact never comes
// from the body, the Pix is made for the catalog price, and a customer only reads their own packages.

const h = vi.hoisted(() => ({
  session: { accountId: 'acc-a', pageId: 'page-1', contactId: 'contact-1', identityId: null, issuedAt: 1 } as object | null,
  contact: 'contact-1' as string | null,
  state: 'ok',
  buy: vi.fn(),
  own: vi.fn(),
  catalog: vi.fn(),
  limited: vi.fn<(...args: unknown[]) => null>(() => null),
  mine: vi.fn(),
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
vi.mock('@/lib/booking-packages/payments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-packages/payments')>();
  return { ...actual, buyPackageWithPix: h.buy, ownPackageStatus: h.own };
});
vi.mock('@/lib/booking-packages/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-packages/service')>();
  return { ...actual, publicCatalog: h.catalog, listMyPackages: h.mine };
});

import { GET as getList, POST as postBuy } from './[slug]/pacotes/route';
import { GET as getOne } from './[slug]/pacotes/[id]/route';

const PKG = '00000000-0000-4000-8000-0000000000f1';
const slugCtx = { params: Promise.resolve({ slug: 's' }) };
const oneCtx = (id: string) => ({ params: Promise.resolve({ slug: 's', id }) });
const req = (method: string, body?: unknown) =>
  new NextRequest('http://localhost/api/agendar/s/pacotes', {
    method,
    headers: { 'content-type': 'application/json', host: 'localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const view = { id: 'cp1', status: 'pending', name: '10 cortes', price_cents: 30000, pay_expires_at: '2030-01-01T00:30:00Z', pix_payload: '0002', pix_qr: 'QR' };

beforeEach(() => {
  h.session = { accountId: 'acc-a', pageId: 'page-1', contactId: 'contact-1', identityId: null, issuedAt: 1 };
  h.contact = 'contact-1';
  h.state = 'ok';
  h.buy.mockReset().mockResolvedValue({ ok: true, package: view });
  h.own.mockReset().mockResolvedValue(view);
  h.catalog.mockReset().mockResolvedValue([{ id: PKG, name: '10 cortes', price_cents: 30000, validity_days: 90, items: [{ service: 'Corte', qty: 10 }] }]);
  h.mine.mockReset().mockResolvedValue([{ id: 'cp0', name: 'Meu', status: 'active', items: [] }]);
});

describe('GET /pacotes', () => {
  it('shows the packages on sale to anyone and the customer’s own packages only when signed in', async () => {
    const signedIn = await (await getList(req('GET'), slugCtx)).json();
    expect(signedIn.packages).toHaveLength(1);
    expect(signedIn.mine).toHaveLength(1);
    expect(h.mine).toHaveBeenCalledWith(expect.anything(), 'acc-a', 'contact-1');
    h.session = null;
    const signedOut = await (await getList(req('GET'), slugCtx)).json();
    expect(signedOut.packages).toHaveLength(1);
    expect(signedOut.mine).toEqual([]);
  });

  it('a page that is not fully usable sells nothing', async () => {
    h.state = 'unavailable';
    expect((await (await getList(req('GET'), slugCtx)).json()).packages).toEqual([]);
  });
});

describe('POST /pacotes (buy with Pix)', () => {
  it('is limited per IP AND per page (each purchase makes a charge in the company Asaas)', async () => {
    await postBuy(req('POST', { pacote: PKG, cpf: '52998224725' }), slugCtx);
    const call = h.limited.mock.calls.find((c) => c[2] === 'package-buy')!;
    expect(call[3]).toMatchObject({ limit: 10 });
    expect(call[4]).toMatchObject({ limit: 60, windowMs: 10 * 60_000 });
  });

  it('needs the confirmed session (401); a session without a contact yet is also asked to sign in', async () => {
    h.session = null;
    expect((await postBuy(req('POST', { pacote: PKG, cpf: '52998224725' }), slugCtx)).status).toBe(401);
    h.session = { accountId: 'acc-a', pageId: 'page-1', contactId: null, identityId: 'i1', issuedAt: 1 };
    h.contact = null;
    expect((await postBuy(req('POST', { pacote: PKG, cpf: '52998224725' }), slugCtx)).status).toBe(401);
    expect(h.buy).not.toHaveBeenCalled();
  });

  it('the contact and the account come from the session, never from the body; the answer carries the Pix screen shape', async () => {
    const res = await postBuy(req('POST', { pacote: PKG, cpf: '52998224725', contact_id: 'someone-else', account_id: 'acc-b' }), slugCtx);
    expect(res.status).toBe(200);
    expect(h.buy).toHaveBeenCalledWith(expect.anything(), expect.anything(), { accountId: 'acc-a', contactId: 'contact-1', packageId: PKG, cpf: '52998224725' });
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, id: 'cp1', pix: { status: 'pending', cents: 30000, expires_at: view.pay_expires_at, pix_payload: '0002' } });
    // No Asaas ids, no catalog ids beyond the package of the customer.
    expect(JSON.stringify(body)).not.toMatch(/asaas|cus_|pay_/);
  });

  it('a bad package id is a 400; a bad CPF is a 400 with the reason; an unavailable package is a 409', async () => {
    expect((await postBuy(req('POST', { pacote: 'nope', cpf: '1' }), slugCtx)).status).toBe(400);
    h.buy.mockResolvedValueOnce({ ok: false, kind: 'cpf', message: 'Informe um CPF válido para pagar o pacote.' });
    const cpf = await postBuy(req('POST', { pacote: PKG, cpf: '1' }), slugCtx);
    expect(cpf.status).toBe(400);
    expect((await cpf.json()).reason).toBe('cpf');
    h.buy.mockResolvedValueOnce({ ok: false, kind: 'unavailable', message: 'indisponível' });
    expect((await postBuy(req('POST', { pacote: PKG, cpf: '52998224725' }), slugCtx)).status).toBe(409);
    h.buy.mockResolvedValueOnce({ ok: false, kind: 'charge', message: 'Não foi possível gerar o Pix agora.' });
    expect((await postBuy(req('POST', { pacote: PKG, cpf: '52998224725' }), slugCtx)).status).toBe(422);
  });

  it('refuses a form post from another site and a page that is read-only', async () => {
    const evil = new NextRequest('http://localhost/api/agendar/s/pacotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: 'localhost', origin: 'https://evil.example' },
      body: JSON.stringify({ pacote: PKG, cpf: '52998224725' }),
    });
    expect((await postBuy(evil, slugCtx)).status).toBe(403);
    h.state = 'unavailable';
    expect((await postBuy(req('POST', { pacote: PKG, cpf: '52998224725' }), slugCtx)).status).toBe(503);
    expect(h.buy).not.toHaveBeenCalled();
  });
});

describe('GET /pacotes/[id] (the Pix screen)', () => {
  it('answers the customer’s own package in the Pix screen shape (paid / expired are mapped)', async () => {
    h.own.mockResolvedValueOnce({ ...view, status: 'active', pix_payload: null, pix_qr: null });
    const res = await getOne(req('GET'), oneCtx(PKG));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'paid', cents: 30000, pix_payload: null, name: '10 cortes' });
    expect(h.own).toHaveBeenCalledWith(expect.anything(), expect.anything(), { accountId: 'acc-a', contactId: 'contact-1', id: PKG });
  });

  it('someone else’s package is a 404; signed out is a 401; a bad id is a 404', async () => {
    h.own.mockResolvedValueOnce(null);
    expect((await getOne(req('GET'), oneCtx(PKG))).status).toBe(404);
    expect((await getOne(req('GET'), oneCtx('x'))).status).toBe(404);
    h.session = null;
    expect((await getOne(req('GET'), oneCtx(PKG))).status).toBe(401);
  });
});
