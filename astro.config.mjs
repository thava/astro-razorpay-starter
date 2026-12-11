// @ts-check
import { defineConfig, envField } from 'astro/config';

import node from '@astrojs/node';
import tailwindcss from '@tailwindcss/vite';

// Build output (stable layout, safe to point deploy scripts at):
//
//   dist/client/   static site: index.html, preview/*.svg, _astro/* (hashed)
//                  -> serve with any web server (nginx, Caddy, S3/CDN, ...)
//   dist/server/   Node app: entry.mjs handles /api/* and on-demand pages
//                  -> `node dist/server/entry.mjs` (pnpm start)
//
// Pages are prerendered by default ('static'). A route opts in to on-demand
// rendering with `export const prerender = false` (every file under /api does).

// https://astro.build/config
export default defineConfig({
  output: 'static',
  outDir: './dist',
  build: {
    client: './client',
    server: './server',
    format: 'directory', // /purchase -> purchase/index.html style URLs
  },
  // Dev server: accept requests through cloudflared quick tunnels (webhook testing).
  server: {
    allowedHosts: ['.trycloudflare.com'],
  },
  adapter: node({
    mode: 'standalone',
  }),

  env: {
    schema: {
      // Server-only secrets. Astro refuses to bundle them into client code.
      RAZORPAY_KEY_ID: envField.string({ context: 'server', access: 'secret' }),
      RAZORPAY_KEY_SECRET: envField.string({ context: 'server', access: 'secret' }),

      // Webhook secret set in Dashboard -> Webhooks. Empty = /api/razorpay-webhook answers 503.
      RAZORPAY_WEBHOOK_SECRET: envField.string({ context: 'server', access: 'secret', optional: true, default: '' }),
      // Backdrop Pass plan (plan_xxx). Empty = created via API on first use and remembered in the DB.
      RAZORPAY_PASS_PLAN_ID: envField.string({ context: 'server', access: 'secret', optional: true, default: '' }),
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
