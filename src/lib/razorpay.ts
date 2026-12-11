// Server-only helpers. This module reads KEY_SECRET, so it must never be
// imported from a client <script>. (astro:env/server enforces that.)
import Razorpay from 'razorpay';
import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } from 'astro:env/server';

// Required at runtime (optional in the env schema only so builds need no keys).
if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
  throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set (see .env.example)');
}

export const keyId = RAZORPAY_KEY_ID;

export const razorpay = new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });

function hmacHex(data: string, key: string): string {
  return createHmac('sha256', key).update(data).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// Razorpay checkout signature:
//   expected = HMAC_SHA256(order_id + "|" + payment_id, KEY_SECRET)
export function isValidPaymentSignature(orderId: string, paymentId: string, signature: string): boolean {
  const expected = hmacHex(`${orderId}|${paymentId}`, RAZORPAY_KEY_SECRET);
  return safeEqual(expected, signature);
}

// Subscription checkout signature (NOTE the reversed order vs. orders):
//   expected = HMAC_SHA256(payment_id + "|" + subscription_id, KEY_SECRET)
export function isValidSubscriptionSignature(paymentId: string, subscriptionId: string, signature: string): boolean {
  const expected = hmacHex(`${paymentId}|${subscriptionId}`, RAZORPAY_KEY_SECRET);
  return safeEqual(expected, signature);
}

// Webhook signature: HMAC over the RAW request body with the WEBHOOK secret
// (configured in the Dashboard; not the API key secret).
export function isValidWebhookSignature(rawBody: string, signature: string, webhookSecret: string): boolean {
  return safeEqual(hmacHex(rawBody, webhookSecret), signature);
}

// ---- Download tokens ---------------------------------------------------
// A stateless, signed token handed out after a verified payment:
//   base64url({ p: productId, o: orderId, exp }) + "." + HMAC(payload)
// No database is needed. The token expires after TOKEN_TTL_MS.

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const tokenKey = () => hmacHex('download-token-v1', RAZORPAY_KEY_SECRET); // key derived from the secret

export function createDownloadToken(productId: string, orderId: string): string {
  const payload = Buffer.from(JSON.stringify({ p: productId, o: orderId, exp: Date.now() + TOKEN_TTL_MS })).toString(
    'base64url',
  );
  return `${payload}.${hmacHex(payload, tokenKey())}`;
}

export function readDownloadToken(token: string): { productId: string; orderId: string } | null {
  const [payload, sig] = token.split('.');
  if (!payload || !sig || !safeEqual(hmacHex(payload, tokenKey()), sig)) return null;
  try {
    const { p, o, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (typeof exp !== 'number' || Date.now() > exp) return null;
    return { productId: p, orderId: o };
  } catch {
    return null;
  }
}

// ---- Error mapping -------------------------------------------------------
// Errors from the Razorpay SDK look like { statusCode, error: { code, description } }.
export function razorpayErrorStatus(err: unknown): { status: number; message: string } {
  const e = err as { statusCode?: number; error?: { description?: string } };
  if (e?.statusCode === 401) {
    return { status: 401, message: 'Razorpay authentication failed. Check RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET.' };
  }
  // 4xx from Razorpay = the request was rejected (bad state/params): pass it on as 400.
  if (e?.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
    return { status: 400, message: e.error?.description ?? 'Request rejected by the payment provider.' };
  }
  return { status: 500, message: e?.error?.description ?? 'Payment provider error. Please try again.' };
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
