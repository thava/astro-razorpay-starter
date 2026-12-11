// Signatures, download tokens and Razorpay error mapping (src/lib/razorpay.ts).
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDownloadToken,
  isValidPaymentSignature,
  isValidSubscriptionSignature,
  isValidWebhookSignature,
  razorpayErrorStatus,
  readDownloadToken,
} from '../../src/lib/razorpay';

const hmac = (data: string, key: string) => createHmac('sha256', key).update(data).digest('hex');
const SECRET = 'unit-secret'; // RAZORPAY_KEY_SECRET in vitest.config.ts

describe('checkout signatures', () => {
  it('accepts order_id|payment_id signed with the key secret', () => {
    expect(isValidPaymentSignature('order_1', 'pay_1', hmac('order_1|pay_1', SECRET))).toBe(true);
  });
  it('rejects a wrong secret, swapped ids and garbage', () => {
    expect(isValidPaymentSignature('order_1', 'pay_1', hmac('order_1|pay_1', 'other'))).toBe(false);
    expect(isValidPaymentSignature('order_1', 'pay_1', hmac('pay_1|order_1', SECRET))).toBe(false);
    expect(isValidPaymentSignature('order_1', 'pay_1', 'abc')).toBe(false);
  });
  it('subscriptions sign payment_id|subscription_id (REVERSED order)', () => {
    expect(isValidSubscriptionSignature('pay_1', 'sub_1', hmac('pay_1|sub_1', SECRET))).toBe(true);
    expect(isValidSubscriptionSignature('pay_1', 'sub_1', hmac('sub_1|pay_1', SECRET))).toBe(false);
  });
  it('webhooks sign the raw body with the webhook secret', () => {
    const body = '{"event":"order.paid"}';
    expect(isValidWebhookSignature(body, hmac(body, 'whsec'), 'whsec')).toBe(true);
    expect(isValidWebhookSignature(body + ' ', hmac(body, 'whsec'), 'whsec')).toBe(false);
    expect(isValidWebhookSignature(body, hmac(body, SECRET), 'whsec')).toBe(false);
  });
});

describe('download tokens', () => {
  afterEach(() => vi.useRealTimers());

  it('round-trips product and order', () => {
    expect(readDownloadToken(createDownloadToken('neon-grid', 'order_9'))).toEqual({ productId: 'neon-grid', orderId: 'order_9' });
  });
  it('rejects tampered payloads and signatures', () => {
    const [payload, sig] = createDownloadToken('neon-grid', 'order_9').split('.');
    const forged = Buffer.from(JSON.stringify({ p: 'saffron-orbs', o: 'order_9', exp: Date.now() + 1e9 })).toString('base64url');
    expect(readDownloadToken(`${forged}.${sig}`)).toBeNull();
    expect(readDownloadToken(`${payload}.${sig.slice(0, -2)}aa`)).toBeNull();
    expect(readDownloadToken('')).toBeNull();
    expect(readDownloadToken('not-a-token')).toBeNull();
  });
  it('expires after 24 hours', () => {
    vi.useFakeTimers({ now: new Date('2026-12-01T00:00:00Z') });
    const token = createDownloadToken('neon-grid', 'order_9');
    vi.setSystemTime(new Date('2026-12-01T23:59:00Z'));
    expect(readDownloadToken(token)).not.toBeNull();
    vi.setSystemTime(new Date('2026-12-02T00:00:01Z'));
    expect(readDownloadToken(token)).toBeNull();
  });
});

describe('razorpayErrorStatus', () => {
  it('maps auth failures to 401, other 4xx to 400, the rest to 500', () => {
    expect(razorpayErrorStatus({ statusCode: 401 }).status).toBe(401);
    expect(razorpayErrorStatus({ statusCode: 400, error: { description: 'bad state' } })).toEqual({ status: 400, message: 'bad state' });
    expect(razorpayErrorStatus({ statusCode: 404 }).status).toBe(400);
    expect(razorpayErrorStatus({ statusCode: 502 }).status).toBe(500);
    expect(razorpayErrorStatus(new Error('network')).status).toBe(500);
  });
});
