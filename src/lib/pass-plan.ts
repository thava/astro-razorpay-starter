// Digital Shop Subscription price and billing cycle: plain config, NO Razorpay client and no secrets.
// Prerendered pages (the gallery) import this file, so `astro build` works without API keys.
// Server-side logic (plans, subscriptions) lives in pass.ts, which re-exports PASS.
import { PASS_AMOUNT_PAISE, PASS_INTERVAL, PASS_PERIOD } from 'astro:env/server';

export const PASS = {
  name: 'Digital Shop Subscription',
  description: 'Unlimited downloads of every digital asset',
  amountPaise: PASS_AMOUNT_PAISE, // min 100 (₹1)
  currency: 'INR',
  period: PASS_PERIOD, // daily | weekly | monthly | yearly
  interval: PASS_INTERVAL, // bill every N periods (Razorpay: daily needs N >= 7)
  totalCount: 12, // number of billing cycles; Razorpay requires a finite count
};
