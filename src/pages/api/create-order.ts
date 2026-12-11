// POST /api/create-order
// Body:    { productId }
// Returns: { order_id, amount, currency, key_id, product }
import type { APIRoute } from 'astro';

export const prerender = false; // runs on the Node server
import { findWallpaper } from '../../lib/products';
import { json, keyId, razorpay, razorpayErrorStatus } from '../../lib/razorpay';
import { instanceNotes } from '../../lib/instance';

const MIN_AMOUNT_PAISE = 100; // Razorpay minimum is ₹1

export const POST: APIRoute = async ({ request, locals }) => {
  const body = await request.json().catch(() => null);
  const product = findWallpaper(body?.productId);
  if (!product) return json({ error: 'Unknown product.' }, 400);

  const amount = product.pricePaise; // the server's catalogue sets the price, not the client
  if (!Number.isInteger(amount) || amount < MIN_AMOUNT_PAISE) {
    return json({ error: `Amount must be at least ${MIN_AMOUNT_PAISE} paise.` }, 400);
  }

  try {
    const order = await razorpay.orders.create({
      amount,
      currency: 'INR',
      receipt: `wp_${product.id}_${Date.now()}`.slice(0, 40), // Razorpay limit: 40 chars
      // Read back in verify-payment and in the order.paid webhook.
      // userId (when logged in) links the purchase to the account page.
      // instanceNotes(): app + instance tag, so other deployments ignore this order (lib/instance.ts).
      notes: { ...instanceNotes(), productId: product.id, ...(locals.user ? { userId: String(locals.user.id) } : {}) },
    });
    return json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: keyId, // public key; the browser needs it to open checkout
      product: { id: product.id, title: product.title },
    });
  } catch (err) {
    const { status, message } = razorpayErrorStatus(err);
    console.error('[create-order]', err);
    return json({ error: message }, status);
  }
};
