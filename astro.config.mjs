// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { defineConfig, envField } from 'astro/config';

import node from '@astrojs/node';
import tailwindcss from '@tailwindcss/vite';
import { banner, checkSecrets, consequences } from './scripts/keys-check.mjs';

// Build output (stable layout, safe to point deploy scripts at):
//
//   dist/client/   static site: index.html, preview/*.svg, _astro/* (hashed)
//                  -> serve with any web server (nginx, Caddy, S3/CDN, ...)
//   dist/server/   Node app: entry.mjs handles /api/* and on-demand pages
//                  -> `pnpm start` (scripts/start.mjs checks the keys, then loads entry.mjs)
//
// Pages are prerendered by default ('static'). A route opts in to on-demand
// rendering with `export const prerender = false` (every file under /api does).

// Astro does not load .env before reading this file, so parse it here (the shell wins).
const fileEnv = existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')) : {};
const configEnv = { ...fileEnv, ...process.env };

// Extra hostnames the DEV server answers to (named tunnels, LAN names):
// DEV_ALLOWED_HOSTS=rp-test.example.com,.example.org  (".x" = x and its subdomains).
const devAllowedHosts = (configEnv.DEV_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((h) => h.trim().replace(/^https?:\/\//, '').replace(/[/:].*$/, '')) // accept URLs, keep the host
  .filter(Boolean);

// Razorpay secrets are read by the SERVER at runtime; the build output never contains them,
// so a build without them is identical to one with them. Missing secrets are still made loud:
//   pnpm build / pnpm dev   warning box (and a GitHub Actions annotation in CI); never fails
//   pnpm start              refuses to start (scripts/start.mjs) unless ALLOW_NO_RAZORPAY_KEYS=1
/** @returns {import('astro').AstroIntegration} */
function razorpaySecretsCheck() {
  const missing = checkSecrets(configEnv);
  const anyMissing = missing.apiKeys.length > 0 || missing.webhookSecret;
  const names = [...missing.apiKeys, ...(missing.webhookSecret ? ['RAZORPAY_WEBHOOK_SECRET'] : [])].join(', ');
  /** @param {string} when @param {import("astro").AstroIntegrationLogger} logger */
  const warn = (when, logger) => {
    if (!anyMissing) return;
    logger.warn(
      banner(`⚠  RAZORPAY SECRETS MISSING (${when})`, [
        ...consequences(missing),
        '',
        'The build itself is fine (secrets are never baked in), but the server',
        'needs them: `pnpm start` refuses to start without them.',
        'Set them in .env or the server environment (see .env.example).',
      ]),
    );
    if (process.env.GITHUB_ACTIONS) {
      console.log(`::warning title=Razorpay secrets missing::${when}: ${names} not set. Fine for CI; the deployed server must have them.`);
    }
  };
  return {
    name: 'razorpay-secrets-check',
    hooks: {
      'astro:build:done': ({ logger }) => warn('build', logger),
      'astro:server:start': ({ logger }) => warn('dev server', logger),
    },
  };
}

// https://astro.build/config
export default defineConfig({
  output: 'static',
  outDir: './dist',
  build: {
    client: './client',
    server: './server',
    format: 'directory', // /purchase -> purchase/index.html style URLs
  },
  // Dev server only (pnpm dev): hostnames it accepts besides localhost.
  // Always allowed: localhost, *.localhost, IP addresses, plus *.trycloudflare.com below.
  // Named hosts (named tunnels, LAN names) via DEV_ALLOWED_HOSTS.
  // A built server (pnpm start) has no host check.
  server: {
    allowedHosts: ['.trycloudflare.com', ...devAllowedHosts],
  },
  integrations: [razorpaySecretsCheck()],
  adapter: node({
    mode: 'standalone',
  }),

  env: {
    schema: {
      // Server-only secrets. Astro refuses to bundle them into client code.
      // Optional HERE so `astro build` (prerendering) works without keys, e.g. in CI;
      // src/lib/razorpay.ts requires them when the server actually talks to Razorpay.
      RAZORPAY_KEY_ID: envField.string({ context: 'server', access: 'secret', optional: true, default: '' }),
      RAZORPAY_KEY_SECRET: envField.string({ context: 'server', access: 'secret', optional: true, default: '' }),

      // Webhook secret set in Dashboard -> Webhooks. Empty = /api/razorpay-webhook answers 503.
      RAZORPAY_WEBHOOK_SECRET: envField.string({ context: 'server', access: 'secret', optional: true, default: '' }),
      // Subscription plan (plan_xxx). Empty = created via API on first use and remembered in the DB.
      RAZORPAY_PASS_PLAN_ID: envField.string({ context: 'server', access: 'secret', optional: true, default: '' }),
      // Wallpaper catalogue file: src/catalog/<CATALOG>.json (default | live-test | your own).
      // PUBLIC server var: inlined at build time, like the Pass price below.
      CATALOG: envField.string({ context: 'server', access: 'public', optional: true, default: 'default' }),
      // Subscription price and billing cycle. PUBLIC server vars: inlined at build time, so the
      // prerendered pages show the same price. Each combination gets its own Razorpay plan.
      // Test cheaply with PASS_AMOUNT_PAISE=100 (₹1, Razorpay's minimum).
      PASS_AMOUNT_PAISE: envField.number({ context: 'server', access: 'public', optional: true, default: 9900, int: true, gt: 99 }),
      PASS_PERIOD: envField.enum({ context: 'server', access: 'public', optional: true, default: 'monthly', values: ['daily', 'weekly', 'monthly', 'yearly'] }),
      PASS_INTERVAL: envField.number({ context: 'server', access: 'public', optional: true, default: 1, int: true, gt: 0 }),
      // Readable app/website name, stored as notes.app on every Razorpay object this app creates
      // (e.g. shop-web, blog-web), so apps sharing one Razorpay account stay apart in webhooks
      // and settlement reports. Letters, digits, . _ - (max 40).
      APP_NAME: envField.string({ context: 'server', access: 'secret', optional: true, default: 'digital-shop', max: 40 }),
      // Tags every Razorpay object this deployment creates (notes.instance) so webhooks from other
      // copies of the app on the same Razorpay account are ignored. Empty = generated once per DB.
      APP_INSTANCE_ID: envField.string({ context: 'server', access: 'secret', optional: true, default: '' }),
      // SQLite file location (users, sessions, subscriptions).
      DATA_DIR: envField.string({ context: 'server', access: 'secret', optional: true, default: './data' }),
      // Public origin used in magic-link emails, e.g. https://shop.example.com. Empty = request origin.
      SITE_URL: envField.string({ context: 'server', access: 'secret', optional: true, default: '' }),

      // Comma-separated origins allowed to call /api cross-origin (CORS).
      // Leave empty when the web server proxies /api on the same origin (recommended).
      ALLOWED_ORIGINS: envField.string({ context: 'server', access: 'secret', optional: true, default: '' }),

      // Where the browser sends API calls. Inlined into the static client at BUILD time.
      // ''                         -> same origin (/api/... proxied by the web server)
      // 'https://api.example.com'  -> separate API origin (also set ALLOWED_ORIGINS there)
      PUBLIC_API_BASE_URL: envField.string({ context: 'client', access: 'public', optional: true, default: '' }),
    },
  },

  vite: {
    plugins: [tailwindcss()],
  },
});
