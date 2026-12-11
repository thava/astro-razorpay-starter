// HTTP-level tests against the BUILT server with fake keys. Fully offline: every path here
// either never reaches Razorpay or is rejected before it would.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hmac, login, postJson, sendWebhook, startServer, type TestServer } from '../helpers/server';

const WEBHOOK_SECRET = 'whsec_api';
const env = {
  RAZORPAY_KEY_ID: 'rzp_test_api',
  RAZORPAY_KEY_SECRET: 'api-secret',
  RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  APP_NAME: 'shop-web',
  APP_INSTANCE_ID: 'api',
};
const ours = { app: 'shop-web', instance: 'api' };

let s: TestServer;
let cookie = '';
beforeAll(async () => {
  s = await startServer(env);
  cookie = await login(s, 'buyer@example.com'); // first user → id 1
});
afterAll(() => s?.stop());

describe('static and public pages', () => {
  it('serves the gallery, previews and login page', async () => {
    const home = await fetch(`${s.url}/`);
    expect(home.status).toBe(200);
    expect(await home.text()).toMatch(/Subscribe/);
    const svg = await fetch(`${s.url}/preview/neon-grid.svg`);
    expect(svg.headers.get('content-type')).toMatch(/svg/);
    expect((await fetch(`${s.url}/login/`)).status).toBe(200);
  });
});

describe('access control without a session', () => {
  it('redirects /account to login and refuses API calls', async () => {
    const acc = await fetch(`${s.url}/account`, { redirect: 'manual' });
    expect(acc.status).toBe(303);
    expect(acc.headers.get('location')).toMatch(/\/login\?next=\/account/);
    expect((await postJson(`${s.url}/api/subscription/create`, {})).status).toBe(401);
    expect((await postJson(`${s.url}/api/subscription/cancel`, {})).status).toBe(401);
    expect((await postJson(`${s.url}/api/subscription/verify`, {})).status).toBe(401);
  });
  it('refuses downloads and receipts without a valid token', async () => {
    expect((await fetch(`${s.url}/api/download/neon-grid`)).status).toBe(403);
    expect((await fetch(`${s.url}/api/download/neon-grid?token=forged.token`)).status).toBe(403);
    expect((await fetch(`${s.url}/purchase?token=nope`)).status).toBe(403);
    expect((await fetch(`${s.url}/api/download/no-such-thing`)).status).toBe(404);
  });
});

describe('one-time checkout validation (before any Razorpay call)', () => {
  it('create-order rejects unknown products', async () => {
    expect((await postJson(`${s.url}/api/create-order`, { productId: 'nope' })).status).toBe(400);
  });
  it('verify-payment rejects missing fields and bad signatures', async () => {
    expect((await postJson(`${s.url}/api/verify-payment`, {})).status).toBe(400);
    const res = await postJson(`${s.url}/api/verify-payment`, {
      razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', razorpay_signature: hmac('order_1|pay_1', 'wrong'),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/signature/);
  });
});

describe('magic-link login', () => {
  it('validates the email and never leaks the link in production builds', async () => {
    expect((await postJson(`${s.url}/api/auth/request-link`, { email: 'nope' })).status).toBe(400);
    const res = await postJson(`${s.url}/api/auth/request-link`, { email: 'x@example.com' });
    expect(await res.json()).toEqual({ ok: true }); // no devLink outside `pnpm dev`
  });
  it('links are single use', async () => {
    const before = s.logs().length;
    await postJson(`${s.url}/api/auth/request-link`, { email: 'once@example.com' });
    await new Promise((r) => setTimeout(r, 100));
    const link = s.logs().slice(before).match(/magic link for \S+: (\S+)/)![1].replace(/^https?:\/\/[^/]+/, s.url);
    const first = await fetch(link, { redirect: 'manual' });
    expect(first.headers.get('set-cookie')).toMatch(/bd_session=.*HttpOnly.*SameSite=Lax/i);
    const again = await fetch(link, { redirect: 'manual' });
    expect(again.headers.get('location')).toMatch(/error=expired/);
  });
  it('a session opens /account', async () => {
    const acc = await fetch(`${s.url}/account`, { headers: { Cookie: cookie } });
    expect(acc.status).toBe(200);
    expect(await acc.text()).toMatch(/buyer@example\.com/);
  });
});

describe('webhooks', () => {
  const orderPaid = (orderId: string, notes: Record<string, string>, payment: Record<string, unknown> = {}) => ({
    entity: 'event', event: 'order.paid', contains: ['payment', 'order'], created_at: 1765400000,
    payload: {
      payment: { entity: { id: `pay_${orderId}`, amount: 19900, currency: 'INR', email: 'buyer@example.com', ...payment } },
      order: { entity: { id: orderId, amount: 19900, amount_paid: 19900, currency: 'INR', notes } },
    },
  });
  const purchase = (orderId: string) => s.db().prepare('SELECT * FROM purchases WHERE order_id = ?').get(orderId) as Record<string, unknown> | undefined;

  it('rejects unsigned and wrongly signed deliveries', async () => {
    const res = await fetch(`${s.url}/api/razorpay-webhook`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(400);
    expect((await sendWebhook(s.url, 'wrong-secret', { event: 'x' })).status).toBe(400);
    expect((await sendWebhook(s.url, WEBHOOK_SECRET, 'not json')).status).toBe(400);
  });
  it('stores events with their raw body and dedupes retries by event id', async () => {
    const body = { entity: 'event', event: 'payment.failed', contains: [], payload: {}, created_at: 1 };
    expect(await (await sendWebhook(s.url, WEBHOOK_SECRET, body, 'evt_dup')).json()).toEqual({ ok: true });
    expect(await (await sendWebhook(s.url, WEBHOOK_SECRET, body, 'evt_dup')).json()).toEqual({ ok: true, duplicate: true });
    const row = s.db().prepare('SELECT event, body FROM webhook_events WHERE id = ?').get('evt_dup') as { event: string; body: string };
    expect(row.event).toBe('payment.failed');
    expect(JSON.parse(row.body)).toEqual(body);
  });
  it('order.paid records OUR purchases (app + instance tag)', async () => {
    await sendWebhook(s.url, WEBHOOK_SECRET, orderPaid('order_ours', { ...ours, productId: 'neon-grid', userId: '1' }), 'evt_op1');
    expect(purchase('order_ours')).toMatchObject({ product_id: 'neon-grid', user_id: 1, email: 'buyer@example.com', amount: 19900, seen_webhook: 1, seen_verify: 0 });
  });
  it.each([
    ['another app', { app: 'blog-web', instance: 'api', productId: 'neon-grid' }],
    ['another instance', { app: 'shop-web', instance: 'staging', productId: 'neon-grid' }],
    ['an untagged order nobody verified here', { productId: 'neon-grid' }],
    ['an order without our product', { ...ours }],
  ])('ignores order.paid for %s', async (_, notes) => {
    const id = `order_${Math.random().toString(36).slice(2)}`;
    expect((await sendWebhook(s.url, WEBHOOK_SECRET, orderPaid(id, notes as Record<string, string>), `evt_${id}`)).status).toBe(200);
    expect(purchase(id)).toBeUndefined();
  });
  it('ignores order.paid of subscription invoices (renewals are not purchases)', async () => {
    await sendWebhook(s.url, WEBHOOK_SECRET, orderPaid('order_inv', { ...ours, productId: 'neon-grid' }, { invoice_id: 'inv_1' }), 'evt_inv');
    expect(purchase('order_inv')).toBeUndefined();
  });
});

describe('purchases on the account page and downloads', () => {
  it('lists the purchase with a working download link, logged as via=purchase at ₹0', async () => {
    const html = await (await fetch(`${s.url}/account`, { headers: { Cookie: cookie } })).text();
    expect(html).toMatch(/Your purchases/);
    const href = html.match(/href="(\/api\/download\/neon-grid\?token=[^"]+)"/)![1].replaceAll('&amp;', '&');
    const dl = await fetch(`${s.url}${href}`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toMatch(/neon-grid-3840x2160\.svg/);
    const row = s.db().prepare("SELECT via, ref, charged, list_price FROM downloads WHERE product_id = 'neon-grid'").get();
    expect(row).toEqual({ via: 'purchase', ref: 'order_ours', charged: 0, list_price: expect.any(Number) });
  });
  it('cancel needs an active Pass', async () => {
    const res = await postJson(`${s.url}/api/subscription/cancel`, { when: 'now' }, cookie);
    expect(res.status).toBe(400);
  });
  it('logout ends the session', async () => {
    await postJson(`${s.url}/api/auth/logout`, {}, cookie);
    expect((await fetch(`${s.url}/account`, { headers: { Cookie: cookie }, redirect: 'manual' })).status).toBe(303);
  });
});
