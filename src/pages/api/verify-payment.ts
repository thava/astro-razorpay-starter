// POST /api/verify-payment
// Body:    { razorpay_order_id, razorpay_payment_id, razorpay_signature }
// Returns: { success: true, downloadUrl } only when the signature matches
import type { APIRoute } from 'astro';

export const prerender = false; // runs on the Node server
import { findWallpaper } from '../../lib/products';
import { recordPurchase } from '../../lib/purchases';
import { ownershipOf } from '../../lib/instance';
import {
  createDownloadToken,
  isValidPaymentSignature,
  json,
  razorpay,
  razorpayErrorStatus,
} from '../../lib/razorpay';

export const POST: APIRoute = async ({ request }) => {
  const body = await request.json().catch(() => null);
  const orderId = body?.razorpay_order_id;
  const paymentId = body?.razorpay_payment_id;
  const signature = body?.razorpay_signature;

  if (![orderId, paymentId, signature].every((v) => typeof v === 'string' && v.length > 0)) {
    return json({ success: false, error: 'Missing payment fields.' }, 400);
  }

  if (!isValidPaymentSignature(orderId, paymentId, signature)) {
    // Do NOT unlock anything: the payment could not be proven genuine.
    return json({ success: false, error: 'Payment signature mismatch.' }, 400);
  }

  // The signature is valid. Find out which product this order was for.
  // The order's notes (set by create-order) are the source of truth, not the client.
  try {
    const order = await razorpay.orders.fetch(orderId);
    // An order created by another deployment is not ours to unlock (legacy untagged orders are accepted).
    const owner = ownershipOf(order.notes);
    if (owner === 'other_instance' || owner === 'other_app') {
      return json({ success: false, error: 'Order was not created by this shop.' }, 400);
    }
    const product = findWallpaper(order.notes?.productId);
    if (!product) return json({ success: false, error: 'Order has no known product.' }, 400);

    // History (fast path). The order.paid webhook upserts the same row later.
    recordPurchase({
      orderId,
      paymentId,
      productId: product.id,
      userId: Number(order.notes?.userId) || null,
      email: null, // not on the order; the webhook fills it from the payment
      amount: Number(order.amount),
      currency: order.currency,
      source: 'verify',
    });

    const token = encodeURIComponent(createDownloadToken(product.id, orderId));
    return json({
      success: true,
      payment_id: paymentId,
      product: { id: product.id, title: product.title },
      downloadUrl: `/api/download/${product.id}?token=${token}`, // file only
      purchaseUrl: `/purchase?token=${token}`, // SSR receipt page
    });
  } catch (err) {
    const { status, message } = razorpayErrorStatus(err);
    console.error('[verify-payment]', err);
    return json({ success: false, error: message }, status);
  }
};
