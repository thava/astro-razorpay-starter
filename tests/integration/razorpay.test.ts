// End-to-end against Razorpay TEST mode (real API calls, no real money).
//
//   keys: RAZORPAY_TEST_KEY_ID / RAZORPAY_TEST_KEY_SECRET (CI secrets), else the project .env
//         keys IF they are test keys. Skipped when none are available; refuses live keys.
//   everything created is tagged notes.app = "digital-shop-ci" + a per-run instance id, so other
//   servers sharing the test account (your dev server) ignore it; one CI plan is reused across
//   runs, and test subscriptions are cancelled afterwards.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import Razorpay from 'razorpay';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hmac, login, postJson, ROOT, runNode, sendWebhook, startServer, type TestServer } from '../helpers/server';

const fileEnv = existsSync(join(ROOT, '.env')) ? parseEnv(readFileSync(join(ROOT, '.env'), 'utf8')) : {};
const KEY_ID = process.env.RAZORPAY_TEST_KEY_ID || (fileEnv.RAZORPAY_KEY_ID?.startsWith('rzp_test_') ? fileEnv.RAZORPAY_KEY_ID : '');
const KEY_SECRET = process.env.RAZORPAY_TEST_KEY_SECRET || (KEY_ID === fileEnv.RAZORPAY_KEY_ID ? fileEnv.RAZORPAY_KEY_SECRET : '') || '';
if (KEY_ID && !KEY_ID.startsWith('rzp_test_')) throw new Error('integration tests refuse non-test keys');

const APP = 'digital-shop-ci';
const INSTANCE = `ci-${Date.now().toString(36)}`;
const WEBHOOK_SECRET = `whsec_${INSTANCE}`;

describe.skipIf(!KEY_ID || !KEY_SECRET)('Razorpay test mode (integration)', () => {
  const rzp = new Razorpay({ key_id: KEY_ID, key_secret: KEY_SECRET });
  const secrets = { RAZORPAY_KEY_ID: KEY_ID, RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET };
  const createdSubs: string[] = [];
  let s: TestServer;
  let cookie = '';
  let planId = '';

  beforeAll(async () => {
    // Reuse one CI plan instead of creating a new plan on every run.
    const plans = (await rzp.plans.all({ count: 100 })) as unknown as { items: { id: string; notes?: Record<string, string> }[] };
    planId = plans.items.find((p) => p.notes?.app === APP && p.notes?.purpose === 'integration-tests')?.id ?? '';
    if (!planId) {
      const plan = await rzp.plans.create({
        period: 'monthly', interval: 1,
        item: { name: 'Digital Shop CI plan', amount: 100, currency: 'INR' },
        notes: { app: APP, purpose: 'integration-tests' },
      });
      planId = plan.id;
    }
    s = await startServer({ ...secrets, APP_NAME: APP, APP_INSTANCE_ID: INSTANCE, RAZORPAY_PASS_PLAN_ID: planId });
    cookie = await login(s, 'ci@example.com');
  });

  afterAll(async () => {
    for (const id of createdSubs) await rzp.subscriptions.cancel(id, false).catch(() => {});
    await s?.stop();
  });

  it('pnpm check:env --online authenticates the keys', async () => {
    const { code, out } = await runNode(['scripts/check-env.mjs', '--online', '--json'], { ...secrets, DATA_DIR: s.dataDir });
    const report = JSON.parse(out) as { ok: boolean; mode: string; results: { area: string; level: string; message: string }[] };
    expect(report.mode).toBe('TEST');
    expect(report.results.find((r) => r.area === 'online' && /authenticate/.test(r.message))?.level).toBe('ok');
    expect(code).toBe(0);
  });

  describe('one-time purchase', () => {
    let orderId = '';
    it('create-order creates a tagged Razorpay order at the catalogue price', async () => {
      const res = await postJson(`${s.url}/api/create-order`, { productId: 'neon-grid' }, cookie);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { order_id: string; amount: number; key_id: string };
      orderId = body.order_id;
      expect(orderId).toMatch(/^order_/);
      expect(body.key_id).toBe(KEY_ID);
      const order = await rzp.orders.fetch(orderId);
      expect(order.notes).toMatchObject({ app: APP, instance: INSTANCE, productId: 'neon-grid', userId: '1' });
      expect(Number(order.amount)).toBe(body.amount);
    });
    it('verify-payment accepts a valid signature and unlocks the download', async () => {
      const paymentId = `pay_${INSTANCE}`;
      const res = await postJson(`${s.url}/api/verify-payment`, {
        razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: hmac(`${orderId}|${paymentId}`, KEY_SECRET),
      });
      const body = (await res.json()) as { success: boolean; downloadUrl: string };
      expect(body.success).toBe(true);
      expect((await fetch(`${s.url}${body.downloadUrl}`)).status).toBe(200);
      expect(s.db().prepare('SELECT seen_verify, seen_webhook FROM purchases WHERE order_id = ?').get(orderId)).toEqual({ seen_verify: 1, seen_webhook: 0 });
    });
    it('the order.paid webhook merges into the same purchase', async () => {
      const order = await rzp.orders.fetch(orderId);
      const evt = {
        entity: 'event', event: 'order.paid', contains: ['payment', 'order'], created_at: Math.floor(Date.now() / 1000),
        payload: {
          payment: { entity: { id: `pay_${INSTANCE}`, amount: order.amount, currency: 'INR', email: 'ci@example.com', invoice_id: null } },
          order: { entity: { id: orderId, amount: order.amount, amount_paid: order.amount, currency: 'INR', notes: order.notes } },
        },
      };
      expect((await sendWebhook(s.url, WEBHOOK_SECRET, evt, `evt_op_${INSTANCE}`)).status).toBe(200);
      expect(s.db().prepare('SELECT seen_verify, seen_webhook, email FROM purchases WHERE order_id = ?').get(orderId)).toEqual({
        seen_verify: 1, seen_webhook: 1, email: 'ci@example.com',
      });
    });
  });

  describe('Digital Shop Subscription', () => {
    let subId = '';
    it('creates a tagged subscription on the pinned plan, and reuses it while unpaid', async () => {
      const res = await postJson(`${s.url}/api/subscription/create`, {}, cookie);
      expect(res.status).toBe(200);
      subId = ((await res.json()) as { subscription_id: string }).subscription_id;
      createdSubs.push(subId);
      const sub = await rzp.subscriptions.fetch(subId);
      expect(sub.plan_id).toBe(planId);
      expect(sub.notes).toMatchObject({ app: APP, instance: INSTANCE, userId: '1' });
      const again = (await (await postJson(`${s.url}/api/subscription/create`, {}, cookie)).json()) as { subscription_id: string };
      expect(again.subscription_id).toBe(subId);
    });
    it('subscription/verify checks the reversed signature and trusts Razorpay state (unpaid → no access)', async () => {
      const paymentId = `pay_${INSTANCE}_sub`;
      const res = await postJson(
        `${s.url}/api/subscription/verify`,
        { razorpay_payment_id: paymentId, razorpay_subscription_id: subId, razorpay_signature: hmac(`${paymentId}|${subId}`, KEY_SECRET) },
        cookie,
      );
      expect(await res.json()).toMatchObject({ success: true, status: 'created', entitled: false });
    });
    it('subscription.charged syncs state from Razorpay and records the charge', async () => {
      const evt = {
        entity: 'event', event: 'subscription.charged', contains: ['subscription', 'payment'], created_at: Math.floor(Date.now() / 1000),
        payload: {
          subscription: { entity: { id: subId, status: 'active', current_start: 1, current_end: 2 } },
          payment: { entity: { id: `pay_${INSTANCE}_ren`, amount: 100, currency: 'INR', invoice_id: `inv_${INSTANCE}` } },
        },
      };
      expect((await sendWebhook(s.url, WEBHOOK_SECRET, evt, `evt_ch_${INSTANCE}`)).status).toBe(200);
      expect(s.db().prepare('SELECT status FROM subscriptions WHERE id = ?').get(subId)).toEqual({ status: 'created' }); // Razorpay's truth
      expect(s.db().prepare('SELECT subscription_id, amount, seen_webhook FROM subscription_charges WHERE payment_id = ?').get(`pay_${INSTANCE}_ren`)).toEqual({
        subscription_id: subId, amount: 100, seen_webhook: 1,
      });
    });
    it("ignores another app's subscription even though user ids collide", async () => {
      const foreign = await rzp.subscriptions.create({ plan_id: planId, total_count: 1, notes: { app: 'other-ci', instance: INSTANCE, userId: '1' } });
      createdSubs.push(foreign.id);
      const evt = { entity: 'event', event: 'subscription.activated', contains: ['subscription'], created_at: 1, payload: { subscription: { entity: { id: foreign.id } } } };
      expect((await sendWebhook(s.url, WEBHOOK_SECRET, evt, `evt_fx_${INSTANCE}`)).status).toBe(200);
      expect(s.db().prepare('SELECT 1 FROM subscriptions WHERE id = ?').get(foreign.id)).toBeUndefined();
    });
  });

  describe('scripts against the test account', () => {
    it('pnpm settlements --simulate writes the ERP files', async () => {
      const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
      const out = join(s.dataDir, 'reports');
      const { code } = await runNode(
        ['scripts/settlements.ts', '--simulate', '--from', today, '--to', today, '--out', out, '--no-enrich'],
        { ...secrets, DATA_DIR: s.dataDir, APP_NAME: APP, APP_INSTANCE_ID: INSTANCE },
        120_000,
      );
      expect(code).toBe(0);
      for (const f of ['summary.json', 'settlements.csv', 'settlement_items.csv', 'in_transit.csv', 'gst_summary.csv']) expect(existsSync(join(out, f))).toBe(true);
      expect(readFileSync(join(out, 'gst_summary.csv'), 'utf8').split('\n')[0]).toMatch(/^month_ist,partial_month,/);
    });
    it('pnpm webhooks (read-only inspection) runs without errors', async () => {
      const { code, out } = await runNode(['scripts/webhooks.ts', '--no-probe'], { ...secrets, DATA_DIR: s.dataDir }, 60_000);
      expect(out).toMatch(/API access OK/);
      expect(code).toBe(0);
    });
  });
});
