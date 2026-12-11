// POST /api/razorpay-webhook   (register with: pnpm webhooks --url <public origin> --register)
//
//   1. verify X-Razorpay-Signature = HMAC_SHA256(rawBody, RAZORPAY_WEBHOOK_SECRET)
//   2. dedupe by X-Razorpay-Event-Id (Razorpay retries on non-2xx/timeouts) + keep the raw body
//   3. route by event:
//        subscription.*  -> syncSubscription(id): re-fetch from Razorpay and mirror it
//        subscription.charged -> also recordCharge(...) (billing history, one row per payment)
//        order.paid      -> recordPurchase(...) for OUR one-time orders (notes.instance + productId)
//   Objects created by other deployments/apps on the same Razorpay account are ignored (lib/instance.ts).
//        anything else   -> stored in webhook_events, acknowledged
//   4. answer 2xx quickly once the signature is valid
import type { APIRoute } from 'astro';
import { RAZORPAY_WEBHOOK_SECRET } from 'astro:env/server';
import { getDb, now } from '../../lib/db';
import { recordCharge, syncSubscription } from '../../lib/pass';
import { findWallpaper } from '../../lib/products';
import { recordPurchase } from '../../lib/purchases';
import { ownershipOf } from '../../lib/instance';
import { isValidWebhookSignature, json } from '../../lib/razorpay';

export const prerender = false;

// The envelope every Razorpay webhook shares. Only the fields we read are typed.
interface WebhookEvent {
  entity?: 'event';
  event?: string;
  contains?: string[];
  created_at?: number;
  payload?: {
    subscription?: { entity?: { id?: string; current_start?: number | null; current_end?: number | null; notes?: Record<string, string> } };
    order?: { entity?: { id?: string; amount?: number; amount_paid?: number; currency?: string; notes?: Record<string, string> } };
    payment?: { entity?: { id?: string; email?: string; amount?: number; currency?: string; invoice_id?: string | null; created_at?: number } };
  };
}

export const POST: APIRoute = async ({ request }) => {
  if (!RAZORPAY_WEBHOOK_SECRET) return json({ error: 'Webhook secret not configured.' }, 503);

  const raw = await request.text(); // must be the exact bytes Razorpay signed
  const signature = request.headers.get('X-Razorpay-Signature') ?? '';
  if (!isValidWebhookSignature(raw, signature, RAZORPAY_WEBHOOK_SECRET)) {
    return json({ error: 'Invalid signature.' }, 400);
  }

  let evt: WebhookEvent;
  try {
    evt = JSON.parse(raw);
  } catch {
    return json({ error: 'Invalid JSON.' }, 400);
  }
  const event = evt.event ?? 'unknown';

  // Dedupe + history: a retried delivery carries the same event id.
  const eventId = request.headers.get('X-Razorpay-Event-Id');
  if (eventId) {
    const inserted = getDb()
      .prepare('INSERT INTO webhook_events (id, event, received_at, body) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .run(eventId, event, now(), raw);
    if (inserted.changes === 0) return json({ ok: true, duplicate: true });
  }

  try {
    if (event.startsWith('subscription.')) {
      const id = evt.payload?.subscription?.entity?.id;
      if (id) {
        const sub = await syncSubscription(id);
        console.info(`[webhook] ${event} ${id} -> ${sub?.status ?? 'ignored'}`);
        if (event === 'subscription.charged' && sub) handleSubscriptionCharged(evt, sub.user_id);
      }
    } else if (event === 'order.paid') {
      handleOrderPaid(evt);
    }
    // payment.captured, payment.failed, refund.*: stored above, no action here.
  } catch (err) {
    // Permanent: Razorpay answered 4xx (e.g. 404 unknown subscription). A retry would fail
    // the same way, so acknowledge it; the event stays in webhook_events for inspection.
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      console.warn(`[webhook] ${event}: Razorpay answered ${status}; acknowledged without action`);
      return json({ ok: true, ignored: true });
    }
    // Temporary (network, 5xx, DB): forget the event id and answer 500 so Razorpay retries.
    if (eventId) getDb().prepare('DELETE FROM webhook_events WHERE id = ?').run(eventId);
    console.error('[webhook]', err);
    return json({ error: 'Processing failed.' }, 500);
  }
  return json({ ok: true });
};

function handleOrderPaid(evt: WebhookEvent): void {
  const order = evt.payload?.order?.entity;
  const payment = evt.payload?.payment?.entity;
  if (!order?.id) return;

  // Subscription renewals are paid through invoices, which have their own orders:
  // they can raise order.paid too. Those belong to the Pass, not to purchases.
  if (payment?.invoice_id) return;

  // Ours = created by THIS instance (notes.instance), or a legacy untagged order that verify
  // already recorded here. Other apps' and other deployments' orders are ignored.
  const owner = ownershipOf(order.notes);
  const legacyKnown = owner === 'legacy' && !!getDb().prepare('SELECT 1 FROM purchases WHERE order_id = ?').get(order.id);
  const product = findWallpaper(order.notes?.productId);
  if ((owner !== 'ours' && !legacyKnown) || !product) {
    console.info(`[webhook] order.paid ${order.id}: ${product ? owner : 'not a one-time order of this shop'}, ignored`);
    return;
  }

  recordPurchase({
    orderId: order.id,
    paymentId: payment?.id ?? null,
    productId: product.id,
    userId: Number(order.notes?.userId) || null,
    email: payment?.email ?? null,
    amount: Number(order.amount_paid ?? order.amount ?? payment?.amount ?? 0),
    currency: order.currency ?? payment?.currency ?? 'INR',
    paidAt: evt.created_at,
    source: 'webhook',
  });
  console.info(`[webhook] order.paid ${order.id} -> purchase ${product.id}`);
}

// Billing history. Period dates come from the subscription AS SENT WITH THIS EVENT
// (the period this payment paid for), not from the re-fetched current state.
function handleSubscriptionCharged(evt: WebhookEvent, userId: number): void {
  const payment = evt.payload?.payment?.entity;
  const subscription = evt.payload?.subscription?.entity;
  if (!payment?.id || !subscription?.id) return;
  recordCharge({
    paymentId: payment.id,
    subscriptionId: subscription.id,
    userId,
    invoiceId: payment.invoice_id ?? null,
    amount: Number(payment.amount ?? 0),
    currency: payment.currency ?? 'INR',
    periodStart: subscription.current_start ?? null,
    periodEnd: subscription.current_end ?? null,
    chargedAt: payment.created_at ?? evt.created_at ?? Math.floor(Date.now() / 1000),
    source: 'webhook',
  });
  console.info(`[webhook] subscription.charged ${subscription.id} -> charge ${payment.id}`);
}
