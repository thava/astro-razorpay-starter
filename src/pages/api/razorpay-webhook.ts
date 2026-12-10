// POST /api/razorpay-webhook   (Dashboard -> Webhooks -> this URL + secret)
//
//   1. verify X-Razorpay-Signature = HMAC_SHA256(rawBody, RAZORPAY_WEBHOOK_SECRET)
//   2. dedupe by X-Razorpay-Event-Id (Razorpay retries on non-2xx/timeouts)
//   3. subscription.*  -> syncSubscription(id): re-fetch from Razorpay and mirror it
//   4. always answer 2xx quickly once the signature is valid
import type { APIRoute } from 'astro';
import { RAZORPAY_WEBHOOK_SECRET } from 'astro:env/server';
import { getDb, now } from '../../lib/db';
import { syncSubscription } from '../../lib/pass';
import { isValidWebhookSignature, json } from '../../lib/razorpay';

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  if (!RAZORPAY_WEBHOOK_SECRET) return json({ error: 'Webhook secret not configured.' }, 503);

  const raw = await request.text(); // must be the exact bytes Razorpay signed
  const signature = request.headers.get('X-Razorpay-Signature') ?? '';
  if (!isValidWebhookSignature(raw, signature, RAZORPAY_WEBHOOK_SECRET)) {
    return json({ error: 'Invalid signature.' }, 400);
  }

  let payload: { event?: string; payload?: { subscription?: { entity?: { id?: string } } } };
  try {
    payload = JSON.parse(raw);
  } catch {
    return json({ error: 'Invalid JSON.' }, 400);
  }
  const event = payload.event ?? 'unknown';

  // Dedupe: a retried delivery carries the same event id.
  const eventId = request.headers.get('X-Razorpay-Event-Id');
  if (eventId) {
    const inserted = getDb()
      .prepare('INSERT INTO webhook_events (id, event, received_at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .run(eventId, event, now());
    if (inserted.changes === 0) return json({ ok: true, duplicate: true });
  }

  const subscriptionId = payload.payload?.subscription?.entity?.id;
  if (event.startsWith('subscription.') && subscriptionId) {
    try {
      const sub = await syncSubscription(subscriptionId);
      console.info(`[webhook] ${event} ${subscriptionId} -> ${sub?.status ?? 'ignored'}`);
    } catch (err) {
      // Let Razorpay retry later: forget the event id and answer 500.
      if (eventId) getDb().prepare('DELETE FROM webhook_events WHERE id = ?').run(eventId);
      console.error('[webhook]', err);
      return json({ error: 'Sync failed.' }, 500);
    }
  }
  // Other events (payment.captured, order.paid, ...) are acknowledged and ignored here.
  return json({ ok: true });
};
