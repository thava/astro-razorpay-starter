# Digital Shop: Astro + Razorpay starter

[![CI](https://github.com/thava/astro-razorpay-starter/actions/workflows/ci.yml/badge.svg)](https://github.com/thava/astro-razorpay-starter/actions/workflows/ci.yml)

**Digital Shop** sells downloadable digital assets and shows how to take payments with **Razorpay**
in Astro 7 (Node adapter, Tailwind 4). It starts with background images; more kinds of assets, such as
desktop mockups, can be added through the catalogue (`src/catalog/*.json`).

Customers can pay in two ways:

- **Buy one item** (Razorpay Standard Checkout with an order). After payment, a signed link unlocks
  the full-resolution download.
- **Digital Shop Subscription** (Razorpay Subscriptions, ₹99/month by default). Subscribers download
  everything. This adds email sign-in, a small SQLite database (built into Node) and webhooks.

**Read [`design-doc.md`](design-doc.md)** for the full design and implementation guide.

The build splits cleanly in two, so the page can be hosted by any web server:

```text
dist/client/   static: index.html, preview/*.svg, _astro/* (hashed)   -> nginx / Caddy / CDN
dist/server/   Node app: /api/* + SSR pages (/account, /purchase)                 -> pnpm start
```

## Quick start

```sh
pnpm install
cp .env.example .env     # put in your Razorpay TEST keys
pnpm dev                 # http://localhost:4321
pnpm test                # unit + API tests (offline; run pnpm build first)
pnpm check:env           # preflight: secrets, test/live mode, config values (--online verifies the keys)
```

### Try a purchase (test mode)

1. Click **Buy** on any item.
2. Pay with the test card `4100 2800 0000 1007`, any CVV and any future expiry.
3. On Razorpay's mock bank page, choose **Success**. The download link appears on the page.

### Try the subscription (test mode)

1. Click **Subscribe**.
2. Sign in with any email address. In `pnpm dev` there is no real email: the sign-in link is shown
   on the page and printed in the terminal. Open it.
3. Click **Subscribe** again and pay with the subscription test card `4718 6091 0820 4366`. The
   one-time card above doesn't support recurring payments.
4. Choose **Success** on the mock bank page. Your account page now shows the subscription and every
   item to download.

For this to work, your Razorpay test account needs **Subscriptions** enabled and at least one
recurring payment method (cards, UPI AutoPay or e-mandate).

The first payment is confirmed on the page. Everything after it (monthly renewals, failed charges,
cancellations) only reaches the app through **webhooks**, which need a public URL. For local testing,
expose your dev server with a tunnel and register it; see design-doc.md §6.10 and `pnpm webhooks`.

### Cheap prices for testing

```sh
PASS_AMOUNT_PAISE=100    # ₹1 subscription
CATALOG=live-test        # items at ₹1–₹3 (design-doc.md §14 before using live keys)
```

## Webhooks

```sh
pnpm webhooks                                   # read-only: config, registered webhooks, probe, stored events
pnpm webhooks --url https://<tunnel-or-domain>  # check a specific URL (changes with every cloudflared tunnel)
pnpm webhooks --url https://<tunnel-or-domain> --register   # create / add missing events
```

## Settlement reports (for reconciliation in an ERP)

```sh
pnpm settlements --from 2026-12-01 --to 2026-12-10   # read-only → reports/<from>_<to>/*.csv|json
pnpm settlements --simulate                          # test mode: synthetic settlement to try the import
pnpm settlements --from 2026-12-01 --to 2026-12-31   # gst_summary.csv: Razorpay fee GST per month (ITC cross-check)
```

See design-doc.md §13 for the lifecycle (captured → settled → received), columns and ERP workflow.

## Flow (one-time purchase; see design-doc.md for the subscription flow)

```text
browser                         server (Astro /api)                    Razorpay
-------                         -------------------                    --------
click Buy ── {productId} ──▶ POST /api/create-order
                               price = catalogue[productId]   ──▶ POST /v1/orders (notes.productId)
          ◀── {order_id, amount, key_id} ──
new Razorpay({key, order_id}).open()  ─────────────────────────────▶ payment modal
handler(resp) ── {order_id, payment_id, signature} ──▶ POST /api/verify-payment
                               HMAC_SHA256(order_id|payment_id, KEY_SECRET) == signature ?
                               productId = orders.fetch(order_id).notes.productId
          ◀── {success, downloadUrl (signed token, 24h)} ──
GET /purchase?token=…  (SSR)  ──▶ receipt page with download button
GET /api/download/:id?token=… ──▶ 4K SVG (403 if the token is bad, expired, or for another product)
```

## Files

| Path | Role |
|---|---|
| `astro.config.mjs` | `output: 'static'`, client/server out dirs, typed env vars |
| `src/catalog/*.json` | Catalogues (`default`, `live-test` ₹1–₹3); pick with `CATALOG` |
| `src/lib/products.ts` | Loads and validates the catalogue (server is the source of truth) |
| `src/lib/razorpay.ts` | SDK client, signature check, download tokens (server-only) |
| `src/lib/wallpaper-svg.ts` | Generates the preview and 4K SVG art |
| `src/pages/api/create-order.ts` | `POST`: creates the order |
| `src/pages/api/verify-payment.ts` | `POST`: verifies the signature and issues the download URL |
| `src/pages/api/download/[id].ts` | `GET`: token-gated full-resolution file |
| `src/pages/preview/[id].svg.ts` | Prerendered to `dist/client/preview/*.svg` |
| `src/pages/purchase.astro` | SSR receipt page (`prerender = false`) |
| `src/middleware.ts` | Session -> `locals.user`; CORS for `/api/*` |
| `src/lib/db.ts`, `auth.ts`, `pass.ts` | SQLite, magic-link sessions, subscription logic |
| `src/pages/api/subscription/*` | Subscription: create, verify, cancel |
| `src/pages/api/razorpay-webhook.ts` | Webhooks: `subscription.*` + `order.paid` purchase history |
| `src/lib/purchases.ts` | One-time purchase history (verify + webhook) |
| `scripts/settlements.ts` | `pnpm settlements`: settlement / reconciliation reports for ERPs (json + csv) |
| `scripts/webhooks.ts` | `pnpm webhooks`: inspect webhook setup (read-only), `--register` to create |
| `src/pages/login.astro`, `account.astro` | Login (static), account + downloads (SSR) |
| `deploy/nginx.conf` | Production nginx: static first, Node fallback |
| `src/pages/index.astro` | Gallery page |
| `src/scripts/checkout.ts` | Browser flow (no secrets) |

## Error handling

```text
create-order    unknown product / amount < 100 paise → 400
                Razorpay auth failure                → 401
                other Razorpay error                 → 500
verify-payment  missing fields / signature mismatch  → 400 (nothing unlocked)
browser         modal dismissed  → "Payment cancelled"
                payment.failed   → shows Razorpay's error description
```

## Security notes

- `RAZORPAY_KEY_SECRET` comes only from `astro:env/server`, and Astro refuses to bundle it into client code.
  The public `key_id` reaches the browser through the create-order response.
- The client never sends an amount. The price comes from the server catalogue, and the product comes from the order's notes.
- In production, also enable Razorpay **webhooks** (`payment.captured`). Without them, a payment completes
  but nothing records it if the user closes the tab before `/api/verify-payment` runs.

## Rendering rule

```ts
// Every page is prerendered to dist/client by default (output: 'static').
// A route opts in to the Node server with:
export const prerender = false;   // src/pages/api/**, src/pages/purchase.astro
```

## Production

```sh
pnpm build
HOST=127.0.0.1 PORT=4321 pnpm start          # scripts/start.mjs: refuses to start without Razorpay keys + webhook secret
rsync -a dist/client/ /srv/digital-shop/dist/client/   # web server root
```

**Same origin (recommended).** The web server serves `dist/client` and proxies the rest to Node.
See [`deploy/nginx.conf`](deploy/nginx.conf):

```nginx
location /_astro/ { try_files $uri =404; }                 # immutable, cached 1y
location /api/    { proxy_pass http://digital_shop_node; }      # always Node
location /        { try_files $uri $uri/index.html @node; } # static first
location @node    { proxy_pass http://digital_shop_node; }      # SSR pages (/purchase)
```

New SSR pages need no nginx change: any path that is not a file on disk falls through to Node.

The subscription relies on a session cookie, so production should use the same-origin setup.

**Separate API origin (one-time purchases only) (CDN for the client, API elsewhere).**

```sh
PUBLIC_API_BASE_URL=https://api.example.com pnpm build      # inlined into dist/client at build time
ALLOWED_ORIGINS=https://shop.example.com pnpm start         # on the API host: enables CORS for /api/*
```

The Node server also serves `dist/client` itself, so `pnpm start` alone is a complete site for quick deploys.

## License

MIT, see [LICENSE](LICENSE).
