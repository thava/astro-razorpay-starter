// POST /api/subscription/verify
// Body:    { razorpay_payment_id, razorpay_subscription_id, razorpay_signature }
// Returns: { success, status, entitled } after re-reading the subscription from Razorpay.
//
// This is the FAST path (user is still on the page). Webhooks are the RELIABLE
// path: they also cover renewals and users who close the tab early.
import type { APIRoute } from 'astro';
import { getSubscription, isEntitled, recordFirstCharge, syncSubscription } from '../../../lib/pass';
import { isValidSubscriptionSignature, json, razorpayErrorStatus } from '../../../lib/razorpay';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
  const user = locals.user;
  if (!user) return json({ success: false, error: 'Please sign in first.' }, 401);

  const body = await request.json().catch(() => null);
  const paymentId = body?.razorpay_payment_id;
  const subscriptionId = body?.razorpay_subscription_id;
  const signature = body?.razorpay_signature;
  if (![paymentId, subscriptionId, signature].every((v) => typeof v === 'string' && v.length > 0)) {
    return json({ success: false, error: 'Missing payment fields.' }, 400);
  }

  if (!isValidSubscriptionSignature(paymentId, subscriptionId, signature)) {
    return json({ success: false, error: 'Payment signature mismatch.' }, 400);
  }

  // The subscription must belong to the logged-in user.
  if (getSubscription(subscriptionId)?.user_id !== user.id) {
    return json({ success: false, error: 'Unknown subscription.' }, 400);
  }

  try {
    const sub = await syncSubscription(subscriptionId);
    if (sub) await recordFirstCharge(paymentId, sub); // billing history, fast path (best effort)
    return json({ success: true, status: sub?.status, entitled: isEntitled(sub) });
  } catch (err) {
    const { status, message } = razorpayErrorStatus(err);
    console.error('[subscription/verify]', err);
    return json({ success: false, error: message }, status);
  }
};
