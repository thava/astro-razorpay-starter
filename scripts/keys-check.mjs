// Shared Razorpay secrets check, used by astro.config.mjs (build + dev) and scripts/start.mjs.
// Plain .mjs so it runs before anything is built.
//
//   API keys        RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET   without them nothing works
//   webhook secret  RAZORPAY_WEBHOOK_SECRET                without it webhooks answer 503: no Pass
//                                                          renewals/cancellations, no order.paid history

export const API_KEYS = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'];
export const WEBHOOK_KEY = 'RAZORPAY_WEBHOOK_SECRET';

const isEmpty = (env, k) => !String(env[k] ?? '').trim();

/** What is missing in `env`: { apiKeys: string[], webhookSecret: boolean } */
export function checkSecrets(env) {
  return { apiKeys: API_KEYS.filter((k) => isEmpty(env, k)), webhookSecret: isEmpty(env, WEBHOOK_KEY) };
}

/** Human-readable consequences, one block per missing thing. */
export function consequences(missing) {
  const lines = [];
  if (missing.apiKeys.length) {
    lines.push(`Missing ${missing.apiKeys.join(', ')}:`, '  no orders, subscriptions or verification: payments cannot work.');
  }
  if (missing.webhookSecret) {
    lines.push(
      `Missing ${WEBHOOK_KEY}:`,
      '  /api/razorpay-webhook answers 503, so Pass renewals, failures and',
      '  cancellations, and purchases whose buyer closed the tab, are never recorded.',
    );
  }
  return lines;
}

/** A loud, boxed multi-line message for the terminal. */
export function banner(title, lines) {
  const body = [title, '', ...lines];
  const width = Math.max(...body.map((l) => l.length)) + 2;
  const bar = '━'.repeat(width);
  const pad = (l) => `┃ ${l.padEnd(width - 2)} ┃`;
  return ['', `┏${bar}┓`, ...body.map(pad), `┗${bar}┛`, ''].join('\n');
}
