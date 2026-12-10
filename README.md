# Backdrop: Astro + Razorpay starter

A small shop for curated wallpapers that shows how to wire up **Razorpay Standard Checkout** in
Astro 7, using the Node adapter and Tailwind 4. After a verified payment, a signed link unlocks the full 4K
download. No database is needed.

The build splits cleanly in two, so the page can be hosted by any web server:

```text
dist/client/   static: index.html, preview/*.svg, _astro/* (hashed)   -> nginx / Caddy / CDN
dist/server/   node dist/server/entry.mjs: /api/* + SSR pages (/purchase) -> pnpm start
```

## Quick start

```sh
pnpm install
cp .env.example .env     # put in your Razorpay TEST keys
pnpm dev                 # http://localhost:4321
```

Test payment: card `4100 2800 0000 1007`, CVV `123`, any future expiry. UPI: `test@razorpay`.

## Flow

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
| `src/lib/products.ts` | Catalogue and prices (server is the source of truth) |
| `src/lib/razorpay.ts` | SDK client, signature check, download tokens (server-only) |
| `src/lib/wallpaper-svg.ts` | Generates the preview and 4K SVG art |
| `src/pages/api/create-order.ts` | `POST`: creates the order |
| `src/pages/api/verify-payment.ts` | `POST`: verifies the signature and issues the download URL |
| `src/pages/api/download/[id].ts` | `GET`: token-gated full-resolution file |
| `src/pages/preview/[id].svg.ts` | Prerendered to `dist/client/preview/*.svg` |
| `src/pages/purchase.astro` | SSR receipt page (`prerender = false`) |
| `src/middleware.ts` | CORS for `/api/*` (only when `ALLOWED_ORIGINS` is set) |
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
HOST=127.0.0.1 PORT=4321 pnpm start          # Node: dist/server/entry.mjs
rsync -a dist/client/ /srv/backdrop/dist/client/   # web server root
```

**Same origin (recommended).** The web server serves `dist/client` and proxies the rest to Node.
See [`deploy/nginx.conf`](deploy/nginx.conf):

```nginx
location /_astro/ { try_files $uri =404; }                 # immutable, cached 1y
location /api/    { proxy_pass http://backdrop_node; }      # always Node
location /        { try_files $uri $uri/index.html @node; } # static first
location @node    { proxy_pass http://backdrop_node; }      # SSR pages (/purchase)
```

New SSR pages need no nginx change: any path that is not a file on disk falls through to Node.

**Separate API origin (CDN for the client, API elsewhere).**

```sh
PUBLIC_API_BASE_URL=https://api.example.com pnpm build      # inlined into dist/client at build time
ALLOWED_ORIGINS=https://shop.example.com pnpm start         # on the API host: enables CORS for /api/*
```

The Node server also serves `dist/client` itself, so `pnpm start` alone is a complete site for quick deploys.
