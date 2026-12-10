// POST /api/subscription/cancel  ->  { ok, status }
// Cancels at the end of the current billing period (access continues until then).
import type { APIRoute } from 'astro';
import { cancelAtPeriodEnd, getLatestSubscription, isEntitled } from '../../../lib/pass';
import { json, razorpayErrorStatus } from '../../../lib/razorpay';

export const prerender = false;

export const POST: APIRoute = async ({ locals }) => {
  const user = locals.user;
  if (!user) return json({ error: 'Please sign in first.' }, 401);

  const sub = getLatestSubscription(user.id);
  if (!sub || !isEntitled(sub)) return json({ error: 'No active subscription.' }, 400);
  if (sub.cancel_at_period_end) return json({ ok: true, status: sub.status });

  try {
    const updated = await cancelAtPeriodEnd(sub);
    return json({ ok: true, status: updated?.status });
  } catch (err) {
    const { status, message } = razorpayErrorStatus(err);
    console.error('[subscription/cancel]', err);
    return json({ error: message }, status);
  }
};
