// Backdrop Pass: subscription that unlocks every wallpaper (default ₹99/month,
// configurable with PASS_AMOUNT_PAISE / PASS_PERIOD / PASS_INTERVAL).
//
//   plan          one per price+cycle (env RAZORPAY_PASS_PLAN_ID, or via API on first use)
//   subscription  one per user; Razorpay is the source of truth, our DB mirrors it
//   access        isEntitled(sub): status active/authenticated/pending and period not over
import { PASS_AMOUNT_PAISE, PASS_INTERVAL, PASS_PERIOD, RAZORPAY_PASS_PLAN_ID } from 'astro:env/server';
import { getDb, getMeta, now, setMeta } from './db';
import { razorpay } from './razorpay';
import type { User } from './auth';
import { instanceNotes, ownershipOf } from './instance';
import type { Subscriptions } from 'razorpay/dist/types/subscriptions';

export const PASS = {
  name: 'Backdrop Pass',
  description: 'Unlimited 4K wallpaper downloads',
  amountPaise: PASS_AMOUNT_PAISE, // min 100 (₹1)
  currency: 'INR',
  period: PASS_PERIOD, // daily | weekly | monthly | yearly
  interval: PASS_INTERVAL, // bill every N periods (Razorpay: daily needs N >= 7)
  totalCount: 12, // number of billing cycles; Razorpay requires a finite count
};

export interface SubscriptionRow {
  id: string;
  user_id: number;
  plan_id: string;
  status: string;
  current_start: number | null;
  current_end: number | null;
  cancel_at_period_end: number;
  updated_at: number;
}

// Razorpay statuses, simplified:
//   created        -> checkout not completed yet
//   authenticated  -> mandate set up, first charge pending/scheduled
//   active         -> paid for the current period
//   pending        -> a renewal charge failed; Razorpay is retrying (we keep access as grace)
//   halted         -> retries exhausted (no access)
//   cancelled / completed / expired / paused -> no access (except until current_end after a cancel)
const ACCESS_STATES = new Set(['authenticated', 'active', 'pending']);
const REUSABLE_STATES = new Set(['created']); // unpaid checkout we can reopen

export function isEntitled(sub: SubscriptionRow | null | undefined): boolean {
  if (!sub) return false;
  if (ACCESS_STATES.has(sub.status)) return true; // Razorpay moves the status on when a period lapses
  // Safety net: cancelled at period end but the paid period is not over yet
  return sub.status === 'cancelled' && sub.cancel_at_period_end === 1 && (sub.current_end ?? 0) > now();
}

export function getLatestSubscription(userId: number): SubscriptionRow | null {
  return (
    (getDb()
      .prepare('SELECT * FROM subscriptions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(userId) as SubscriptionRow | undefined) ?? null
  );
}

export function getSubscription(id: string): SubscriptionRow | null {
  return (getDb().prepare('SELECT * FROM subscriptions WHERE id = ?').get(id) as SubscriptionRow | undefined) ?? null;
}

// ---- Plan --------------------------------------------------------------------
let planIdPromise: Promise<string> | undefined;

export function getPassPlanId(): Promise<string> {
  planIdPromise ??= (async () => {
    if (RAZORPAY_PASS_PLAN_ID) {
      // Pinned plan: the price shown on the site comes from PASS_*, so check they agree.
      const pinned = await razorpay.plans.fetch(RAZORPAY_PASS_PLAN_ID);
      if (Number(pinned.item.amount) !== PASS.amountPaise || pinned.period !== PASS.period || pinned.interval !== PASS.interval) {
        console.warn(
          `[pass] RAZORPAY_PASS_PLAN_ID ${pinned.id} is ${pinned.item.amount} paise / ${pinned.interval} ${pinned.period}, ` +
            `but PASS_* says ${PASS.amountPaise} / ${PASS.interval} ${PASS.period}. Customers are charged the PLAN's price.`,
        );
      }
      return RAZORPAY_PASS_PLAN_ID;
    }
    // Plans can't be edited, so remember one plan per price + cycle.
    const metaKey = `pass_plan_id:${PASS.amountPaise}:${PASS.interval}:${PASS.period}`;
    const stored = getMeta(metaKey);
    if (stored) return stored;
    const plan = await razorpay.plans.create({
      period: PASS.period,
      interval: PASS.interval,
      item: { name: PASS.name, amount: PASS.amountPaise, currency: PASS.currency, description: PASS.description },
      notes: instanceNotes(),
    });
    setMeta(metaKey, plan.id);
    console.info(`[pass] created plan ${plan.id}. Set RAZORPAY_PASS_PLAN_ID=${plan.id} to pin it.`);
    return plan.id;
  })().catch((err) => {
    planIdPromise = undefined; // allow retry after a failure
    throw err;
  });
  return planIdPromise;
}

// ---- Subscription lifecycle ----------------------------------------------------

export class AlreadySubscribedError extends Error {}

// Returns a subscription id to open checkout with.
export async function createOrReuseSubscription(user: User): Promise<string> {
  const latest = getLatestSubscription(user.id);
  if (isEntitled(latest)) throw new AlreadySubscribedError('You already have an active Backdrop Pass.');
  const planId = await getPassPlanId();
  // Reopen an unpaid checkout only if it is for the CURRENT plan (the price may have changed).
  if (latest && REUSABLE_STATES.has(latest.status) && latest.plan_id === planId) return latest.id;

  const sub = await razorpay.subscriptions.create({
    plan_id: planId,
    total_count: PASS.totalCount,
    customer_notify: 1, // Razorpay emails/SMSes the customer about charges
    // instance tag + userId: webhooks map sub -> user only for subscriptions of THIS instance
    notes: { ...instanceNotes(), userId: String(user.id), email: user.email },
  });
  upsertFromRazorpay(sub, user.id);
  return sub.id;
}

type RazorpaySub = Subscriptions.RazorpaySubscription;

function upsertFromRazorpay(sub: RazorpaySub, userId: number): void {
  getDb()
    .prepare(
      `INSERT INTO subscriptions (id, user_id, plan_id, status, current_start, current_end, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, current_start = excluded.current_start,
                                     current_end = excluded.current_end,
                                     updated_at = excluded.updated_at`,
    )
    .run(sub.id, userId, sub.plan_id, sub.status, sub.current_start ?? null, sub.current_end ?? null, now());
}

// Pull the subscription from Razorpay and mirror it. Called after checkout,
// after cancel, and for every subscription webhook. Re-fetching (instead of
// applying the webhook payload) makes out-of-order/duplicate events harmless.
export async function syncSubscription(subscriptionId: string): Promise<SubscriptionRow | null> {
  const sub = await razorpay.subscriptions.fetch(subscriptionId);
  // Ours if we already have the row (created here), or if it carries OUR instance tag.
  // notes.userId alone is NOT trusted: another deployment's user 1 is not our user 1.
  const known = getSubscription(sub.id);
  const owner = ownershipOf(sub.notes as Record<string, unknown>);
  if (!known && owner !== 'ours') {
    console.info(`[pass] ${sub.id}: ${owner} subscription, ignored`);
    return null;
  }
  const userId = known?.user_id ?? Number(sub.notes?.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    console.warn(`[pass] ${sub.id} has no known user; ignoring`);
    return null;
  }
  upsertFromRazorpay(sub, userId);
  return getSubscription(sub.id);
}

// Cancel a subscription.
//   'period_end'  cancel_at_cycle_end = 1: no more charges, access until current_end
//   'now'         immediate: status -> cancelled, access ends now (no automatic refund)
// 'authenticated' subscriptions have no billing cycle running yet, so Razorpay only
// accepts an immediate cancel for them; that case is switched to 'now' automatically.
export type CancelMode = 'period_end' | 'now';

export async function cancelSubscription(sub: SubscriptionRow, mode: CancelMode): Promise<{ row: SubscriptionRow | null; mode: CancelMode }> {
  const effective: CancelMode = sub.status === 'authenticated' ? 'now' : mode;
  await razorpay.subscriptions.cancel(sub.id, effective === 'period_end');
  if (effective === 'period_end') {
    getDb().prepare('UPDATE subscriptions SET cancel_at_period_end = 1 WHERE id = ?').run(sub.id);
  }
  return { row: await syncSubscription(sub.id), mode: effective };
}

// ---- Billing history (subscription_charges) ----------------------------------------
// One row per successful Pass payment. Two writers, upsert by payment_id:
//   /api/subscription/verify   first charge, while the user is on the page  -> seen_verify = 1
//   subscription.charged       every charge incl. renewals (reliable path)  -> seen_webhook = 1

export interface ChargeInput {
  paymentId: string;
  subscriptionId: string;
  userId: number | null;
  invoiceId: string | null;
  amount: number;
  currency: string;
  periodStart: number | null;
  periodEnd: number | null;
  chargedAt: number;
  source: 'verify' | 'webhook';
}

export interface ChargeRow {
  payment_id: string;
  subscription_id: string;
  user_id: number | null;
  invoice_id: string | null;
  amount: number;
  currency: string;
  period_start: number | null;
  period_end: number | null;
  charged_at: number;
  seen_verify: number;
  seen_webhook: number;
}

export function recordCharge(c: ChargeInput): void {
  getDb()
    .prepare(
      `INSERT INTO subscription_charges (payment_id, subscription_id, user_id, invoice_id, amount, currency,
                                         period_start, period_end, charged_at, seen_verify, seen_webhook)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(payment_id) DO UPDATE SET
         user_id      = COALESCE(subscription_charges.user_id, excluded.user_id),
         invoice_id   = COALESCE(excluded.invoice_id, subscription_charges.invoice_id),
         period_start = COALESCE(excluded.period_start, subscription_charges.period_start),
         period_end   = COALESCE(excluded.period_end, subscription_charges.period_end),
         seen_verify  = MAX(subscription_charges.seen_verify, excluded.seen_verify),
         seen_webhook = MAX(subscription_charges.seen_webhook, excluded.seen_webhook)`,
    )
    .run(
      c.paymentId, c.subscriptionId, c.userId, c.invoiceId, c.amount, c.currency,
      c.periodStart, c.periodEnd, c.chargedAt,
      c.source === 'verify' ? 1 : 0, c.source === 'webhook' ? 1 : 0,
    );
}

export function getUserCharges(userId: number): ChargeRow[] {
  return getDb()
    .prepare('SELECT * FROM subscription_charges WHERE user_id = ? ORDER BY charged_at DESC')
    .all(userId) as unknown as ChargeRow[];
}

// First charge on the fast path. Best effort: the subscription.charged webhook records it anyway.
// Only a CAPTURED payment is a charge (a card mandate may start with an authorization only).
export async function recordFirstCharge(paymentId: string, sub: SubscriptionRow): Promise<void> {
  try {
    const p = await razorpay.payments.fetch(paymentId);
    if (p.status !== 'captured') return;
    recordCharge({
      paymentId: p.id,
      subscriptionId: sub.id,
      userId: sub.user_id,
      invoiceId: (p.invoice_id as string | null) ?? null,
      amount: Number(p.amount),
      currency: p.currency,
      periodStart: sub.current_start,
      periodEnd: sub.current_end,
      chargedAt: p.created_at,
      source: 'verify',
    });
  } catch (err) {
    console.warn(`[pass] could not record first charge ${paymentId}:`, (err as { error?: { description?: string } }).error?.description ?? err);
  }
}
