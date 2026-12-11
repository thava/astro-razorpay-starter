// One-time purchase HISTORY. Two writers, one row per order (upsert):
//
//   /api/verify-payment   fast path, while the buyer is on the page   -> seen_verify = 1
//   order.paid webhook    reliable path, even if the tab was closed   -> seen_webhook = 1, email
//
// Access to files still uses signed download tokens; this table is for records,
// the account page ("Your purchases") and reconciliation.
import { getDb, now } from './db';

export interface PurchaseInput {
  orderId: string;
  paymentId: string | null;
  productId: string;
  userId: number | null;
  email: string | null;
  amount: number;
  currency: string;
  paidAt?: number;
  source: 'verify' | 'webhook';
}

export interface PurchaseRow {
  order_id: string;
  payment_id: string | null;
  product_id: string;
  user_id: number | null;
  email: string | null;
  amount: number;
  currency: string;
  paid_at: number;
  seen_verify: number;
  seen_webhook: number;
}

export function recordPurchase(p: PurchaseInput): void {
  const verify = p.source === 'verify' ? 1 : 0;
  const webhook = p.source === 'webhook' ? 1 : 0;
  getDb()
    .prepare(
      `INSERT INTO purchases (order_id, payment_id, product_id, user_id, email, amount, currency, paid_at, seen_verify, seen_webhook)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(order_id) DO UPDATE SET
         payment_id   = COALESCE(excluded.payment_id, purchases.payment_id),
         user_id      = COALESCE(purchases.user_id, excluded.user_id),
         email        = COALESCE(excluded.email, purchases.email),
         seen_verify  = MAX(purchases.seen_verify, excluded.seen_verify),
         seen_webhook = MAX(purchases.seen_webhook, excluded.seen_webhook)`,
    )
    .run(p.orderId, p.paymentId, p.productId, p.userId, p.email, p.amount, p.currency, p.paidAt ?? now(), verify, webhook);
}

export function getUserPurchases(userId: number): PurchaseRow[] {
  return getDb()
    .prepare('SELECT * FROM purchases WHERE user_id = ? ORDER BY paid_at DESC')
    .all(userId) as unknown as PurchaseRow[];
}
