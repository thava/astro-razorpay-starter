// Production entry: `pnpm start` → node --env-file-if-exists=.env scripts/start.mjs
// Refuses to start when any Razorpay secret is missing (API key id, key secret, webhook secret),
// instead of failing later on the first order or silently missing webhooks.
//   ALLOW_NO_RAZORPAY_KEYS=1   start anyway, whatever is missing (testing only)
import { banner, checkSecrets, consequences } from './keys-check.mjs';

const missing = checkSecrets(process.env);
if (missing.apiKeys.length || missing.webhookSecret) {
  const allow = process.env.ALLOW_NO_RAZORPAY_KEYS === '1';
  console.error(
    banner(allow ? '⚠  STARTING WITH MISSING RAZORPAY SECRETS (ALLOW_NO_RAZORPAY_KEYS=1)' : '✖  RAZORPAY SECRETS MISSING: server not started', [
      ...consequences(missing),
      '',
      'Set them in .env or the environment (see .env.example).',
      ...(allow ? [] : ['To start anyway (testing only): ALLOW_NO_RAZORPAY_KEYS=1 pnpm start']),
    ]),
  );
  if (!allow) process.exit(1);
}

await import('../dist/server/entry.mjs');
