// POST /api/subscription/cancel   { when?: 'period_end' | 'now' }  ->  { ok, status, mode }
//   period_end (default)  no further charges; access continues until the paid period ends
//   now                   access ends immediately; Razorpay does not refund automatically
import type { APIRoute } from 'astro';
import { cancelSubscription, getLatestSubscription, isEntitled, type CancelMode } from '../../../lib/pass';
import { json, razorpayErrorStatus } from '../../../lib/razorpay';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
  const user = locals.user;
  if (!user) return json({ error: 'Please sign in first.' }, 401);

  const body = await request.json().catch(() => ({}));
  const when: CancelMode = body?.when === 'now' ? 'now' : 'period_end';

  const sub = getLatestSubscription(user.id);
  if (!sub || !isEntitled(sub)) return json({ error: 'No active subscription.' }, 400);
  if (when === 'period_end' && sub.cancel_at_period_end) return json({ ok: true, status: sub.status, mode: when });

  try {
    const { row, mode } = await cancelSubscription(sub, when);
    return json({ ok: true, status: row?.status, mode });
  } catch (err) {
    const { status, message } = razorpayErrorStatus(err);
    console.error('[subscription/cancel]', err);
    return json({ error: message }, status);
  }
};
