// POST /api/subscription/create  ->  { subscription_id, key_id, email, plan }
// Requires login (401 otherwise; the client then redirects to /login).
import type { APIRoute } from 'astro';
import { AlreadySubscribedError, createOrReuseSubscription, PASS } from '../../../lib/pass';
import { json, keyId, razorpayErrorStatus } from '../../../lib/razorpay';

export const prerender = false;

export const POST: APIRoute = async ({ locals }) => {
  const user = locals.user;
  if (!user) return json({ error: 'Please sign in first.', login: true }, 401);

  try {
    const subscriptionId = await createOrReuseSubscription(user);
    return json({
      subscription_id: subscriptionId,
      key_id: keyId,
      email: user.email, // prefill in checkout
      plan: { name: PASS.name, amount: PASS.amountPaise, currency: PASS.currency, period: PASS.period },
    });
  } catch (err) {
    if (err instanceof AlreadySubscribedError) return json({ error: err.message }, 409);
    const { status, message } = razorpayErrorStatus(err);
    console.error('[subscription/create]', err);
    return json({ error: message }, status);
  }
};
