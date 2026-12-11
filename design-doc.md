# Digital Shop: design and implementation guide

Digital Shop sells downloadable digital assets and demonstrates two Razorpay integrations in one
Astro app. It starts with background images (the catalogue's `wallpapers` entries); other kinds of
assets, such as desktop mockups, are planned and fit the same purchase and download flows.

- **One-time purchase**: Razorpay Standard Checkout with an **order**. The proof of purchase is a
  signed download token. A purchase history is recorded by verify and by the `order.paid` webhook.
- **Digital Shop Subscription**: Razorpay **Subscriptions**, ₹99/month by default for every asset.
  This needs login, a database, and webhooks.

Naming: the user-facing names are "Digital Shop" and "Digital Shop Subscription". In code and
environment variables the subscription is still called the *pass* (`src/lib/pass.ts`,
`PASS_AMOUNT_PAISE`, …), and `backdrop` (the project's former name) is still recognised on
Razorpay objects and in an existing `backdrop.db`, so earlier data keeps working.

Each section first states the design, then shows the code that implements it, using short
pseudo-code that mirrors the real files. File paths are relative to the repo root.

---

## 1. Stack and runtime layout

```text
Astro 7           pages + API routes (src/pages)
@astrojs/node     standalone Node server for on-demand routes
Tailwind 4        styling (@tailwindcss/vite)
razorpay (SDK)    orders, plans, subscriptions
node:sqlite       built-in SQLite (Node >= 22), no ORM, no extra dependency
```

The build splits into a static part and a server part:

```text
dist/client/   prerendered: index.html, login/index.html, preview/*.svg, _astro/*
               -> any web server or CDN
dist/server/   entry.mjs: /api/*, /purchase, /account (on-demand)
               -> pnpm start  (scripts/start.mjs: key check, then dist/server/entry.mjs)
```

The rule that decides where a route goes:

```ts
// astro.config.mjs
output: 'static'                    // every route is prerendered by default...
export const prerender = false;     // ...unless the file opts out (all of src/pages/api/**,
                                    //    purchase.astro, account.astro)
```

In production, nginx serves files from disk first and passes everything else to Node
(`deploy/nginx.conf`):

```nginx
location /_astro/ { try_files $uri =404; }                    # hashed, immutable
location /api/    { proxy_pass http://digital_shop_node; }         # always Node
location /        { try_files $uri $uri/index.html @node; }    # static first
location @node    { proxy_pass http://digital_shop_node; }         # /account, /purchase, ...
```

---

## 2. Source map

```text
astro.config.mjs                    output split, typed env schema
src/middleware.ts                   session -> locals.user, CORS for /api/*
src/env.d.ts                        App.Locals typing

src/lib/products.ts                 loads + validates the catalogue (server is the source of truth for prices)
src/catalog/*.json                  catalogues: default.json, live-test.json (₹1–₹3); pick with CATALOG
src/lib/wallpaper-svg.ts            generates preview / 4K SVG art
src/lib/razorpay.ts                 SDK client, signature checks, download tokens, error mapping
src/lib/db.ts                       SQLite open + schema
src/lib/auth.ts                     magic-link login, sessions, cookie
src/lib/mailer.ts                   magic-link delivery (console in the starter)
src/lib/pass.ts                     plan, subscription lifecycle, entitlement
src/lib/purchases.ts                one-time purchase history (verify + order.paid)
src/lib/instance.ts                 instance id + ownership of Razorpay objects (notes.app / notes.instance)
src/lib/downloads.ts                download log (purchase token or subscription, charged ₹0)

src/pages/index.astro               gallery + subscription banner (static)
src/pages/login.astro               email form (static)
src/pages/account.astro             subscription status, cancel, downloads (SSR)
src/pages/purchase.astro            one-time purchase receipt (SSR)
src/pages/preview/[id].svg.ts       watermarked previews (prerendered)

src/pages/api/create-order.ts       one-time: create order
src/pages/api/verify-payment.ts     one-time: verify + issue download token
src/pages/api/download/[id].ts      file download (token OR active subscription)
src/pages/api/auth/request-link.ts  login: create + send magic link
src/pages/api/auth/callback.ts      login: consume link, set cookie
src/pages/api/auth/logout.ts        logout
src/pages/api/subscription/create.ts   subscription: create/reuse subscription
src/pages/api/subscription/verify.ts   subscription: verify first payment
src/pages/api/subscription/cancel.ts   subscription: cancel at period end
src/pages/api/razorpay-webhook.ts      webhooks: subscription.* + order.paid

scripts/webhooks.ts                 pnpm webhooks: inspect (read-only) / --register
scripts/settlements.ts              pnpm settlements: reconciliation reports (read-only, json/csv)

src/scripts/checkout.ts             browser: Buy + Subscribe flows
src/scripts/login.ts                browser: login form
src/scripts/account.ts              browser: cancel, sign out
```

---

## 3. Configuration (environment)

All variables are declared in `astro.config.mjs` with `envField`, so they are typed and validated.
Server secrets come from `astro:env/server`; Astro fails the build if client code imports them.

```text
RAZORPAY_KEY_ID          required  server  public key, sent to the browser with each order/subscription
RAZORPAY_KEY_SECRET      required  server  signs/validates checkout signatures, calls the API
RAZORPAY_WEBHOOK_SECRET  optional  server  validates webhooks ('' -> webhook endpoint answers 503)
RAZORPAY_WEBHOOK_URL     optional  script  target for pnpm webhooks (or --url); default SITE_URL
CATALOG                  optional  server  src/catalog/<name>.json (default | live-test)      public: inlined at build
APP_NAME                 optional  server  readable app/website name in notes.app, e.g. shop-web (default digital-shop) (6.11)
APP_INSTANCE_ID          optional  server  tag on Razorpay objects (notes.instance); '' = generated per DB (6.11)
DEV_ALLOWED_HOSTS        optional  config  extra hostnames for pnpm dev (named tunnels), comma-separated
PASS_AMOUNT_PAISE        optional  server  subscription price in paise (default 9900; min 100 = ₹1)   public: inlined at build
PASS_PERIOD              optional  server  daily | weekly | monthly | yearly (default monthly)  public: inlined at build
PASS_INTERVAL            optional  server  bill every N periods (default 1; daily needs >= 7)  public: inlined at build
RAZORPAY_PASS_PLAN_ID    optional  server  pin the subscription plan ('' -> created on first use, stored in DB)
DATA_DIR                 optional  server  SQLite location (default ./data)
SITE_URL                 optional  server  public origin for magic links + Secure cookie decision
ALLOWED_ORIGINS          optional  server  CORS allowlist for /api/* (separate client origin)
PUBLIC_API_BASE_URL      optional  client  inlined at BUILD time; '' = same origin
```

**Razorpay secrets are a runtime concern.** Server secrets are read when the server starts; the build
output never contains them, so a build made without keys is identical to one made with keys (one
artifact can be deployed with test or live `.env`). A server *running* without them is useless,
so that is the only hard stop: a build only warns, and a deployment fails at `pnpm start`:

```text
                           RAZORPAY_KEY_ID / _SECRET          RAZORPAY_WEBHOOK_SECRET
pnpm build / pnpm dev      ⚠ warning box                      ⚠ warning box (what stops working)
                           (+ "::warning" annotation when GITHUB_ACTIONS is set)
pnpm start                 ✖ refuses to start, exit 1         ✖ refuses to start, exit 1
override for pnpm start    ALLOW_NO_RAZORPAY_KEYS=1: one flag for any missing secret (testing only)
                           without API keys payment routes answer 500; without the webhook
                           secret /api/razorpay-webhook answers 503
src/lib/razorpay.ts        last line of defence when entry.mjs is started directly:
                           "RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set" on the first payment call
```

Why the webhook secret is required for `pnpm start` too: one-time purchases work without it (the
browser's verify call unlocks the download), but subscription renewals, failures and cancellations, and
purchases whose buyer closed the tab, arrive only by webhook. A production server without it
silently loses those events.

```ts
// scripts/keys-check.mjs (shared by astro.config.mjs and scripts/start.mjs)
checkSecrets(env) = { apiKeys: missing of [RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET],
                      webhookSecret: !env.RAZORPAY_WEBHOOK_SECRET }
consequences(missing)   // the "what stops working" lines shown in every box
// astro.config.mjs: integration hooks astro:build:done, astro:server:start (warn only; a build never fails)
```

**Preflight: `pnpm check:env`** (`scripts/check-env.mjs`, read-only). `pnpm check` stays
environment-free (it runs in CI without secrets); the environment belongs to one concrete
deployment, so it gets its own command, run by the deploy step before starting:

```sh
pnpm build && pnpm check:env --online && pnpm start
```

```text
secrets    the 3 Razorpay secrets present (same rule as pnpm start)          error
mode       rzp_test_ / rzp_live_ prefix → TEST or LIVE shown prominently      error if neither
live       LIVE keys + ₹ < 10 catalogue prices or a ₹ < 10 subscription               warning ("real money at test prices")
           LIVE without APP_INSTANCE_ID / SITE_URL; SITE_URL not https       warning / error
values     CATALOG file exists and parses (prices ≥ ₹1), PASS_* ranges,       error
           daily plans need PASS_INTERVAL ≥ 7 (warning), APP_NAME format,
           RAZORPAY_PASS_PLAN_ID looks like plan_…, URLs parse
storage    DATA_DIR writable (or its parent, if it will be created)           error
build      dist/server/entry.mjs exists; reminder that CATALOG/PASS_* are     warning / info
           inlined at build time
--online   one read-only Razorpay call proves the key pair (401 → error);
           fetches RAZORPAY_PASS_PLAN_ID and compares it with PASS_*
--json     { ok, mode, errors, warnings, results[] } for deploy tooling
exit code  1 if any error, else 0 (warnings don't fail)
```

Webhook registration is checked by `pnpm webhooks` (section 6.9).

The keys are `optional` in the env schema only because Astro validates every required variable
as soon as any prerendered page reads any variable; prerendered pages import only key-free modules
(`products.ts`, `pass-plan.ts`). Always start production with `pnpm start` (or
`node scripts/start.mjs`), not `node dist/server/entry.mjs`, so the start check runs.

CI (`.github/workflows/ci.yml`): on push to main and on pull requests, `pnpm install --frozen-lockfile`,
`pnpm check`, `pnpm build` for both catalogues (default, live-test), with no secrets.

Loading:

```sh
pnpm dev     # astro dev reads .env
pnpm start   # node --env-file-if-exists=.env scripts/start.mjs → dist/server/entry.mjs
```

---

## 4. One-time purchase (Standard Checkout with orders)

### 4.1 Flow

```text
browser                          server                                   Razorpay
click Buy ── {productId} ─────▶ POST /api/create-order
                                   price = catalogue[productId]  ──────▶ POST /v1/orders
         ◀── {order_id, amount, key_id} ──
Razorpay({ key, order_id }).open() ──────────────────────────────────▶ payment modal
handler(resp) ── {order_id, payment_id, signature} ─▶ POST /api/verify-payment
                                   check HMAC(order_id|payment_id)
                                   productId = orders.fetch(order_id).notes.productId
         ◀── {downloadUrl, purchaseUrl} ──
GET /purchase?token=…  (SSR receipt)  →  GET /api/download/:id?token=…  (4K SVG)
```

### 4.2 Catalogue: `src/catalog/*.json` → `src/lib/products.ts`

Prices and products come from a JSON file, so changing them needs no code change:

```jsonc
// src/catalog/live-test.json
{
  "currency": "INR",
  "wallpapers": [
    { "id": "monsoon-dusk", "title": "Monsoon Dusk", "description": "…",
      "price": 1,                  // INR, min 1, up to 2 decimals (1.5 → 150 paise)
      "style": "waves",            // waves | orbs | peaks | grid
      "colors": ["#0f2027", "#2c5364", "#a18cd1"] }
  ]
}
```

```ts
files = import.meta.glob('../catalog/*.json', { eager: true })   // all bundled at build time
wallpapers = validate(files[`../catalog/${CATALOG}.json`])      // CATALOG env, default "default"
//   unknown CATALOG → error listing available names
//   id: lowercase/digits/'-', unique · price ≥ 1 INR, ≤ 2 decimals → pricePaise
//   style in the list · 3 hex colours · title + description required
```

`CATALOG` is a **public** server variable, inlined at build time like `PASS_*`. The prerendered
gallery and the order endpoint therefore always use the same prices. Switch catalogues by
rebuilding (`CATALOG=live-test pnpm build`) or restarting `pnpm dev`.

JSON instead of YAML: no parser dependency, and editors validate it. Keep product ids stable
across catalogues: purchases, download tokens and settlement reports refer to them.

### 4.3 Create order: `src/pages/api/create-order.ts`

```ts
product = findWallpaper(body.productId)            // 400 if unknown
amount  = product.pricePaise                       // NEVER from the client
if (amount < 100) return 400                       // Razorpay minimum: ₹1
order = razorpay.orders.create({
  amount, currency: 'INR',
  receipt: `wp_${id}_${Date.now()}`.slice(0, 40),  // max 40 chars
  notes: { productId },                            // read back in verify
})
return { order_id, amount, currency, key_id }
// SDK error: 401 -> 401 (bad keys), other 4xx -> 400, otherwise 500
```

### 4.4 Verify: `src/pages/api/verify-payment.ts`

```ts
require razorpay_order_id, razorpay_payment_id, razorpay_signature   // else 400
expected = HMAC_SHA256(order_id + "|" + payment_id, KEY_SECRET)
if (!timingSafeEqual(expected, signature)) return 400                 // unlock nothing
product = findWallpaper(razorpay.orders.fetch(order_id).notes.productId)
token   = createDownloadToken(product.id, order_id)                   // 24h
return { success, downloadUrl: `/api/download/${id}?token=…`, purchaseUrl: `/purchase?token=…` }
```

### 4.5 Stateless download token: `src/lib/razorpay.ts`

```ts
payload = base64url({ p: productId, o: orderId, exp: now + 24h })
token   = payload + "." + HMAC_SHA256(payload, HMAC("download-token-v1", KEY_SECRET))
// read: recompute HMAC, timingSafeEqual, check exp. No DB row needed.
```

### 4.6 Purchase history

`verify-payment` records the purchase, and the `order.paid` webhook records it again (or for the
first time, if the tab was closed). Both upsert the same row. See 6.6. Each download made with
the purchase token is also logged in `downloads` (`via = 'purchase'`, see 5.13).

---

## 5. Digital Shop Subscription (Razorpay Subscriptions)

### 5.1 What changes compared to one-time

```ts
// One-time                                   // Subscription
POST /v1/orders                               POST /v1/plans          (once)
                                              POST /v1/subscriptions  (per customer)
Razorpay({ order_id })                        Razorpay({ subscription_id })     // no amount: the plan sets it
HMAC(order_id + "|" + payment_id)             HMAC(payment_id + "|" + subscription_id)   // REVERSED order
done after verify                             webhooks for every later charge, failure, cancel
stateless token                               DB: users, sessions, subscriptions
anonymous                                     login (the pass belongs to a person)
```

A subscription keeps going after checkout. Razorpay charges the customer every month without them
visiting the site, so the server must **listen** (webhooks) and **remember** (database) who is
paid up.

### 5.2 Flow

```text
browser                          server                                     Razorpay
Subscribe ─────────────────────▶ POST /api/subscription/create
                                   no session? ── 401 ──▶ /login?next=…
                                   plan_id = getPassPlanId()  ─────────────▶ POST /v1/plans (first time only)
                                   reuse 'created' sub, or create ─────────▶ POST /v1/subscriptions
         ◀── {subscription_id, key_id, email} ──
Razorpay({ key, subscription_id }).open() ──────────────────────────────────▶ mandate + first charge
handler(resp) ── {payment_id, subscription_id, signature} ─▶ POST /api/subscription/verify
                                   check HMAC(payment_id|subscription_id)
                                   sub belongs to this user?
                                   syncSubscription(id) ───────────────────▶ GET /v1/subscriptions/:id
         ◀── {status, entitled} ──  →  /account

... every month ...                                                          charge
                                 POST /api/razorpay-webhook ◀──────────── subscription.charged
                                   check X-Razorpay-Signature
                                   dedupe X-Razorpay-Event-Id
                                   syncSubscription(id) ───────────────────▶ GET /v1/subscriptions/:id
```

### 5.3 Plan: `getPassPlanId()` in `src/lib/pass.ts`

```ts
PASS = { name: 'Digital Shop Subscription', currency: 'INR', totalCount: 12,
         amountPaise: PASS_AMOUNT_PAISE,           // env, default 9900; 100 = ₹1 for cheap testing
         period: PASS_PERIOD, interval: PASS_INTERVAL }   // env, default monthly / 1

getPassPlanId():                                 // memoised promise, shared by concurrent calls
  if (env.RAZORPAY_PASS_PLAN_ID)                 // production: pin it
    plan = plans.fetch(id); warn if plan amount/period/interval != PASS_*   // site shows PASS_*,
    return id                                                               // Razorpay charges the plan
  key = `pass_plan_id:${amount}:${interval}:${period}`   // one plan per price + cycle
  if (meta[key]) return it                       // created earlier by this app
  plan = razorpay.plans.create({ period, interval, item: { name, amount, currency } })
  meta[key] = plan.id                            // logged: "Set RAZORPAY_PASS_PLAN_ID=plan_…"
```

`PASS_*` are **public** server variables. They're inlined at build time, so the prerendered
gallery shows the same price the server uses. Change them, then rebuild (or restart `pnpm dev`).

A plan's price can't be edited. To change the price, create a new plan and point new
subscriptions at it. Changing `PASS_*` does that automatically. Existing subscribers keep the old plan unless you change them with the
update API (see 5.10).

### 5.4 Create subscription: `src/pages/api/subscription/create.ts`

```ts
if (!locals.user) return 401 { login: true }      // client redirects to /login?next=<page>
latest = getLatestSubscription(user.id)
if (isEntitled(latest))        return 409 "already subscribed"
if (latest.status == 'created' && latest.plan_id == planId)
  return { subscription_id: latest.id }           // reuse the unpaid checkout, only for the CURRENT plan
sub = razorpay.subscriptions.create({
  plan_id, total_count: 12,                       // finite number of cycles is required
  customer_notify: 1,                             // Razorpay sends charge notifications
  notes: { userId, email },                       // lets webhooks map sub -> user
})
upsert subscriptions row (status 'created')
return { subscription_id, key_id, email, plan }
```

### 5.5 Browser checkout: `subscribe()` in `src/scripts/checkout.ts`

```ts
sub = POST /api/subscription/create              // 401 -> location = /login?next=…
new Razorpay({
  key: sub.key_id,
  subscription_id: sub.subscription_id,           // instead of order_id
  prefill: { email: sub.email },
  handler: resp => POST /api/subscription/verify(resp) then location = '/account',
  modal: { ondismiss: () => show "Subscription not started" },
}).on('payment.failed', e => show e.error.description)
  .open()
```

### 5.6 Verify first payment: `src/pages/api/subscription/verify.ts`

```ts
require login                                                   // 401
require razorpay_payment_id, razorpay_subscription_id, razorpay_signature   // 400
expected = HMAC_SHA256(payment_id + "|" + subscription_id, KEY_SECRET)
if (mismatch) return 400
if (db.subscriptions[subscription_id].user_id != user.id) return 400   // not yours
sub = syncSubscription(subscription_id)          // trust Razorpay's status, not the signature alone
return { success, status: sub.status, entitled: isEntitled(sub) }
```

`verify` is the **fast path**: it updates the page right away. Webhooks are the **reliable
path**: they also cover renewals and users who close the tab before `verify` runs.

### 5.7 Webhooks: renewals and lifecycle

Every `subscription.*` webhook calls `syncSubscription(id)`. Section 6 covers the full design:
payloads, supported events, the renewal double-event caveat, registration and the
`pnpm webhooks` inspector.

### 5.8 Mirror state: `syncSubscription()` in `src/lib/pass.ts`

```ts
sub    = razorpay.subscriptions.fetch(id)
userId = db.subscriptions[id]?.user_id ?? Number(sub.notes.userId)   // created by us, or from notes
upsert subscriptions { id, user_id, plan_id, status: sub.status,
                       current_end: sub.current_end, updated_at: now }
```

### 5.9 Who has access: `isEntitled()` in `src/lib/pass.ts`

```ts
// Razorpay status        meaning                                   access
// created                checkout not finished                     no
// authenticated          mandate set up, first charge scheduled    yes
// active                 current period paid                       yes
// pending                renewal failed, Razorpay retrying         yes (grace)
// halted                 retries exhausted                         no
// cancelled/completed/expired/paused                               no
isEntitled(sub) =
     ['authenticated', 'active', 'pending'].includes(sub.status)
  || (sub.status == 'cancelled' && sub.cancel_at_period_end && sub.current_end > now)
```

It is used in three places:

```ts
GET /api/download/:id      allowed = validPurchaseToken(id) || isEntitled(userSub)
/account                   shows "Your downloads" and the cancel button when entitled
POST /api/subscription/create   409 when already entitled
```

### 5.10 Cancel and other management: `src/pages/api/subscription/cancel.ts`

`/account` shows two buttons. Each needs a second click within 5 s to confirm
(`data-confirm`), with no `window.confirm()` dialog:

```text
Cancel at period end   stop renewals, keep access until current_end      (hidden when already scheduled
                                                                           or still 'authenticated')
Cancel now             access ends immediately, no automatic refund
```

```ts
POST /api/subscription/cancel { when: 'period_end' | 'now' }       // default period_end
require login, entitled subscription
mode = sub.status == 'authenticated' ? 'now' : when      // no cycle running yet: Razorpay only allows 'now'
razorpay.subscriptions.cancel(id, mode == 'period_end')  // true = cancel_at_cycle_end
if (mode == 'period_end') db: cancel_at_period_end = 1   // isEntitled keeps access until current_end
syncSubscription(id)                                     // 'now' → status cancelled → no access
return { ok, status, mode }
// the subscription.cancelled webhook syncs again later (harmless, idempotent)
```

Razorpay answers 400 "Subscription cannot be cancelled since no billing cycle is going on" for a
period-end cancel when no cycle has been paid. The endpoint passes that message on as 400.

After any cancel, Subscribe creates a fresh subscription (cancelled is neither entitled nor reusable).

These are not built into the starter yet; the same pattern applies:

```ts
razorpay.subscriptions.update(id, { plan_id, schedule_change_at: 'cycle_end' })   // upgrade/downgrade
razorpay.subscriptions.pause(id, { pause_at: 'now' }) / resume(id, { resume_at: 'now' })
razorpay.subscriptions.cancel(id, false)                                          // cancel immediately
```

### 5.11 India recurring-payment rules (handled by Razorpay, visible to the customer)

```text
first payment     sets up the mandate (card / UPI AutoPay / netbanking e-mandate);
                  cards may see a small authorization charge
pre-debit notice  customer is told before each renewal (customer_notify: 1)
high-value limit  above a per-charge limit (₹15,000 at the time of writing) the customer
                  must approve each charge again
coverage          not every card or bank supports recurring payments
live mode         Subscriptions may need to be enabled on the Razorpay account
```

These figures change. Check Razorpay's Subscriptions docs before relying on them.

### 5.12 Billing history: `subscription_charges` (`src/lib/pass.ts`)

`subscriptions` holds only the **current** state: every `subscription.*` event overwrites it. A
history of what each subscriber paid needs one row per payment:

```text
subscriptions          1 row per subscription, overwritten        "is this user paid up right now?"
subscription_charges   1 row per successful payment       "what did this user pay, and when?"
webhook_events         raw deliveries                      audit trail, not a query surface
```

Two writers, the same pattern as purchases (6.6), upsert by `payment_id`:

```ts
// fast path: first charge, user still on the page (best effort)
/api/subscription/verify → recordFirstCharge(payment_id, sub)
  p = razorpay.payments.fetch(payment_id)
  if (p.status != 'captured') return            // a card mandate may start with an authorization only
  recordCharge({ ..., periodStart: sub.current_start, periodEnd: sub.current_end, source: 'verify' })

// reliable path: every charge incl. renewals
subscription.charged webhook → syncSubscription(id)                    // state
                             → recordCharge({                          // history
                                 paymentId:   payload.payment.entity.id,
                                 invoiceId:   payload.payment.entity.invoice_id,
                                 amount:      payload.payment.entity.amount,
                                 periodStart: payload.subscription.entity.current_start,   // the period THIS
                                 periodEnd:   payload.subscription.entity.current_end,     // payment paid for
                                 source: 'webhook' })

recordCharge = INSERT … ON CONFLICT(payment_id) DO UPDATE SET
  user_id = COALESCE(old, new), invoice_id/period_* = COALESCE(new, old),
  seen_verify = MAX(old, new), seen_webhook = MAX(old, new)
```

Why period dates come from the event payload and not from the re-fetched subscription: by the time
a late or retried `subscription.charged` arrives, the subscription may already be in a later
period. The payload describes the subscription as it was for that charge.

`/account` shows it as "Billing history": amount, date, `pay_…` and the period covered.

### 5.13 Download tracking: `downloads` (`src/lib/downloads.ts`)

A subscriber downloads without any Razorpay call. Access is a local check (`isEntitled`). The
download is still worth recording, at a cost of zero:

```ts
// GET /api/download/:id, after the access decision
viaPurchase = readDownloadToken(token)?.productId == id
viaPass     = isEntitled(getLatestSubscription(user.id))
if (!viaPurchase && !viaPass) return 403
recordDownload({
  productId, userId: user?.id ?? null,
  via:  viaPurchase ? 'purchase' : 'pass',   // a valid purchase token wins over the subscription
  ref:  viaPurchase ? order_id : sub_id,     // what granted access
  listPrice: product.pricePaise,             // what it would have cost, at download time
})                                           // charged = 0, always
```

```text
row per download (not per product)   counts repeat downloads; the account page groups by product
charged = 0                          a download never moves money; money lives in purchases /
                                     subscription_charges, so revenue is never counted twice
list_price                           "value delivered by the subscription", popular wallpapers, and a basis
                                     for revenue sharing with artists (e.g. split each month's
                                     charges by list_price of downloads in that period)
```

`/account` shows "Downloaded with your subscription": each wallpaper with count, last date, its single
price struck through and ₹0, plus the total at single prices.

---

## 6. Webhooks (both flows)

A webhook is an HTTPS `POST` that Razorpay sends to **your** server when something happens on
your account. The browser callbacks (`handler`, `payment.failed`) only work while the buyer is on
the page. Webhooks report events even when nobody is there: renewals, late captures, refunds, a
closed tab.

```text
subscriptions   webhooks are REQUIRED: renewals, failures and cancellations happen with no browser
one-time        webhooks are a SAFETY NET: they record purchases whose verify call never ran
```

### 6.1 Delivery: headers and envelope

```text
POST https://<site>/api/razorpay-webhook
Content-Type:          application/json
X-Razorpay-Signature:  hex HMAC_SHA256(rawBody, WEBHOOK_SECRET)   // per webhook, set at registration
X-Razorpay-Event-Id:   evt_...                                    // identical on every retry of this event
```

Every event uses the same envelope. Only `event` and the objects inside `payload` change:

```jsonc
{
  "entity": "event",
  "account_id": "acc_XXXX",
  "event": "<name>",                     // what happened
  "contains": ["payment", "order"],      // which objects are inside payload
  "payload": {
    "<object>": { "entity": { ... } }    // the full object, same shape as the REST API returns
  },
  "created_at": 1765400000               // unix seconds
}
```

Read `contains` rather than assuming which objects are present. Some events carry one object,
others two.

### 6.2 One-time order event: `order.paid`

It carries the payment and the order, and it fires once the order is fully paid. It is the best
single event for fulfilling or recording a one-time purchase.

```jsonc
{
  "event": "order.paid",
  "contains": ["payment", "order"],
  "payload": {
    "payment": { "entity": { "id": "pay_...", "order_id": "order_...", "amount": 4900,
                             "status": "captured", "method": "card", "email": "...",
                             "invoice_id": null, "notes": {...} } },
    "order":   { "entity": { "id": "order_...", "amount": 4900, "amount_paid": 4900,
                             "status": "paid", "receipt": "wp_monsoon-dusk_...",
                             "notes": { "productId": "monsoon-dusk", "userId": "1" } } }
  }
}
```

### 6.3 Subscription event: `subscription.charged`

It carries the subscription plus the payment for that billing cycle:

```jsonc
{
  "event": "subscription.charged",
  "contains": ["subscription", "payment"],
  "payload": {
    "subscription": { "entity": { "id": "sub_...", "plan_id": "plan_...", "status": "active",
                                  "current_start": 1765400000, "current_end": 1768078400,
                                  "paid_count": 2, "remaining_count": 10,
                                  "notes": { "userId": "1", "email": "..." } } },
    "payment":      { "entity": { "id": "pay_...", "amount": 9900, "status": "captured",
                                  "invoice_id": "inv_...", "order_id": "order_..." } }
  }
}
```

Lifecycle events such as `subscription.cancelled` or `subscription.halted` may carry only the
`subscription` object.

### 6.4 Supported events and what the app does

```text
one-time
  payment.authorized        money reserved (only matters with manual capture)     stored only
  payment.captured          money taken                                           stored only (see 6.5)
  payment.failed            attempt failed; buyer may retry in the same modal     stored only
  order.paid                order fully paid                                      → purchases (6.6)
  refund.created            refund requested                                      stored only
  refund.processed          refund completed                                      stored only
  refund.failed             refund failed                                         stored only
  payment.dispute.*         chargebacks                                           stored only

subscription                                                                     all → syncSubscription()
  subscription.authenticated   mandate set up, first charge may come later
  subscription.activated       first charge done, access starts
  subscription.charged         each successful charge (with that payment)  + recordCharge() (5.12)
  subscription.pending         renewal failed, Razorpay retries
  subscription.halted          retries exhausted
  subscription.cancelled       cancelled (now, or at the end of the cycle)
  subscription.completed       all total_count cycles billed
  subscription.paused / resumed / updated
```

`pnpm webhooks --register` enables `order.paid` plus every `subscription.*` event above. That's
the set the handler acts on (`REQUIRED_EVENTS` in `scripts/webhooks.ts`). Anything else you
enable is stored in `webhook_events` and acknowledged.

### 6.5 Caveat: one renewal, several events

A subscription renewal is billed through an **invoice**, and Razorpay creates an order for that
invoice. Depending on which events are enabled, one ₹99 charge can arrive as:

```text
subscription.charged     subscription + payment (payment.invoice_id = inv_…)
payment.captured         the same payment, again
order.paid               the invoice's order (payment.invoice_id set, order.notes WITHOUT productId)
```

The handler copes with this:

```ts
if (event startsWith 'subscription.')  syncSubscription(...)        // the only subscription source of truth
if (event == 'subscription.charged')   recordCharge(payment)         // billing history; payment_id PK dedupes
if (event == 'order.paid') {
  if (payment.invoice_id)               return                       // a renewal, not a one-time purchase
  if (!findWallpaper(order.notes.productId)) return                  // an order this app did not create
  if (ownershipOf(order.notes) != 'ours') return                       // another instance's order (6.11)
  recordPurchase(...)
}
// payment.captured is never acted on, so the duplicate is harmless
```

Rules that follow from it:

```text
- never count revenue from both subscription.charged and payment.captured
  (Subscription revenue = subscription_charges; one-time revenue = purchases)
- recognise your own orders by the notes you set (productId), not by "it is an order"
- keep payment.captured disabled unless you need it; the inspector reports it when enabled
```

### 6.6 Purchase history: `src/lib/purchases.ts`

Two writers fill one row per order, whichever arrives first:

```ts
// fast path, buyer still on the page
/api/verify-payment → recordPurchase({ orderId, paymentId, productId, userId, email: null, source: 'verify' })

// reliable path, even if the tab was closed
order.paid webhook  → recordPurchase({ orderId, paymentId, productId, userId, email: payment.email, source: 'webhook' })

recordPurchase = INSERT … ON CONFLICT(order_id) DO UPDATE SET
  payment_id   = COALESCE(new, old),
  user_id      = COALESCE(old, new),         // keep the first known owner
  email        = COALESCE(new, old),         // only the webhook knows the checkout email
  seen_verify  = MAX(old, new),
  seen_webhook = MAX(old, new)
```

```text
seen_verify=1, seen_webhook=0   webhook not (yet) received: check registration with pnpm webhooks
seen_verify=0, seen_webhook=1   buyer closed the tab before verify; still recorded
```

`/api/create-order` adds `notes.userId` when the buyer is logged in, so `/account` can list
"Your purchases" with fresh download links. Anonymous purchases keep `user_id = NULL`. Access
control is unchanged: downloads still need a signed token or an active subscription. The table is a
record, not a gate.

### 6.7 Handler: `src/pages/api/razorpay-webhook.ts`

```ts
if (!WEBHOOK_SECRET) return 503
raw = await request.text()                                    // exact signed bytes; parse AFTER checking
if (!timingSafeEqual(HMAC_SHA256(raw, WEBHOOK_SECRET), header['X-Razorpay-Signature'])) return 400
evt = JSON.parse(raw)                                         // 400 if not JSON
if (eventId = header['X-Razorpay-Event-Id'])
  if (!insert webhook_events(id, event, received_at, body: raw)) return 200 { duplicate }
try
  subscription.*  → syncSubscription(evt.payload.subscription.entity.id)
                    + subscription.charged → recordCharge(...)  // 5.12
  order.paid      → handleOrderPaid(evt)                     // 6.5 + 6.6
catch err
  if (err.statusCode is 4xx) return 200 { ignored }           // permanent (e.g. unknown sub): retrying can't help
  delete webhook_events(id); return 500                       // temporary: Razorpay retries, the retry is processed
return 200
```

Design choices:

```text
re-fetch, don't apply payload   Razorpay may deliver events late, twice, or out of order.
                                Fetching the current subscription makes every delivery
                                idempotent: the DB always ends at Razorpay's latest state.
dedupe by event id              retries carry the same id, so the work is done once
store the raw body              audit trail, and lets `pnpm webhooks` check real payload shapes
4xx → 200, other errors → 500   only retry what can succeed later
answer fast                     Razorpay times out slow endpoints and treats them as failures
```

Delivery behaviour to expect from Razorpay:

```text
- any non-2xx or a timeout counts as a failure and is retried with backoff for a while
- a webhook that keeps failing can be deactivated; the alert email is notified
- test mode and live mode have separate webhooks, secrets and event ids
- the stored secret is never returned by the API or the Dashboard: if you lose it, set a new one
```

### 6.8 Registering webhooks

Razorpay does not discover your endpoint. You register a URL, a secret and the events to send.
Each of test mode and live mode needs its own registration.

**Dashboard (the usual way):** Account & Settings → Webhooks → Add New Webhook.

```text
Webhook URL      https://shop.example.com/api/razorpay-webhook
Secret           any strong random string → the same value in RAZORPAY_WEBHOOK_SECRET on the server
Alert email      notified when deliveries keep failing
Active events    order.paid + subscription.* (6.4)
```

**API:** the SDK (`razorpay` 2.9.8) has `razorpay.webhooks.*` with two variants:

```ts
// your own account → /v1/webhooks   (what pnpm webhooks uses)
razorpay.webhooks.all()                                    // list (verified to work with merchant test keys)
razorpay.webhooks.create({ url, secret, alert_email, events: [...] })
razorpay.webhooks.edit({ url, events, alert_email }, webhookId)
razorpay.webhooks.delete(webhookId)

// Partner accounts managing sub-merchants → /v2/accounts/:accountId/webhooks
razorpay.webhooks.create(params, accountId)
```

Razorpay's public docs describe the webhook API mainly for Partner accounts. Listing works with
ordinary merchant keys, but creating or editing may be refused for some accounts. The script then
prints the exact values to enter in the Dashboard.

### 6.9 Inspector script: `pnpm webhooks` (`scripts/webhooks.ts`)

It is read-only by default and changes nothing unless `--register` is given. It runs on Node's
built-in TypeScript support, with no build step.

```sh
pnpm webhooks                                              # inspect with RAZORPAY_WEBHOOK_URL / SITE_URL
pnpm webhooks --url https://abc.trycloudflare.com          # inspect for this URL (path appended)
pnpm webhooks --url https://abc.trycloudflare.com --register   # create, or add missing events
pnpm webhooks --url https://shop.example.com --register --yes-live --alert-email ops@example.com
pnpm webhooks --help
```

The URL is reconfigurable on purpose: every `cloudflared` quick tunnel gets a new hostname.

```text
precedence   --url  >  RAZORPAY_WEBHOOK_URL  >  SITE_URL       (a bare origin gets /api/razorpay-webhook)
```

What it checks, in order:

```text
1. configuration   keys present, test/live mode from the key prefix, RAZORPAY_WEBHOOK_SECRET set,
                   target URL valid, https, publicly reachable host, path = /api/razorpay-webhook
2. registered      lists every webhook: url, active, secret set, number of events; then warns on
                     - no webhook for the target URL
                     - missing events from REQUIRED_EVENTS
                     - inactive webhook (Razorpay may disable after repeated failures)
                     - webhook without a secret
                     - other Digital Shop URLs (old tunnels) that should be removed
                     - payment.captured enabled (renewals arrive twice, 6.5)
3. probe           unsigned POST → expect 400 (endpoint live) or 503 (server has no secret)
                   signed POST of a harmless 'digital-shop.probe' event, without an event id
                   (nothing stored) → 200 means the server's secret equals this .env
4. stored events   reads webhook_events from the local DB (read-only) and checks each body:
                     entity == "event", created_at, contains[] ↔ payload.<k>.entity,
                     expected objects per event (order.paid → order+payment, …),
                     order ids order_…, subscription ids sub_…, notes.productId on order.paid
                   plus counts: purchases and subscription charges (via webhook / via verify),
                   downloads (via pass / via purchase token)
5. register        only with --register: create (secret = RAZORPAY_WEBHOOK_SECRET, events =
                   REQUIRED_EVENTS) or edit the existing one to add missing events.
                   Refuses for non-public/non-https URLs, without a webhook secret, and for
                   live keys unless --yes-live is given.
```

It ends with a summary and the exact command to run next, for example:

```text
Summary: 0 error(s), 1 warning(s) · read-only run, nothing changed
Suggested next step:
  pnpm webhooks --url https://abc.trycloudflare.com/api/razorpay-webhook --register
```

It exits with 1 when any check fails, so it can run in CI or a deploy script.

### 6.10 Local testing with a tunnel

```sh
pnpm dev                                                   # http://localhost:4321
cloudflared tunnel --url http://localhost:4321             # prints https://<random>.trycloudflare.com
pnpm webhooks --url https://<random>.trycloudflare.com     # inspect: probe should pass
pnpm webhooks --url https://<random>.trycloudflare.com --register
# pay in test mode → watch "[webhook] …" lines in the dev server log
pnpm webhooks --url https://<random>.trycloudflare.com     # stored events now get shape-checked
```

Each new tunnel gets a new hostname. Re-run with the new `--url --register`, then delete the old
tunnel webhook in the Dashboard. The inspector flags it as "points at a Digital Shop endpoint other
than the target". The dev server only answers known hostnames (`server.allowedHosts`). Requests through any other
host get **403 Blocked request**:

```ts
// astro.config.mjs
allowedHosts: ['.trycloudflare.com', ...DEV_ALLOWED_HOSTS.split(',')]
// DEV_ALLOWED_HOSTS comes from the shell, else from .env (parsed with node:util parseEnv,
// because Astro hasn't loaded .env yet when it reads the config). URLs/ports are reduced to the host.
```

Always allowed without listing: `localhost`, `*.localhost`, any IP address (e.g. a phone on
your LAN via `192.168.x.x`) and `*.trycloudflare.com`. `DEV_ALLOWED_HOSTS` is only for real
hostnames such as a named tunnel or `mybox.local`. A built server (`pnpm start`) has no host check.

**Named tunnel** (a fixed hostname on your own domain, e.g. `rp-test.example.com` → `localhost:4123`):

```sh
# .env
SITE_URL=https://rp-test.example.com          # magic links + Secure cookie
RAZORPAY_WEBHOOK_URL=https://rp-test.example.com
RAZORPAY_WEBHOOK_SECRET=<long random string>
DEV_ALLOWED_HOSTS=rp-test.example.com
ALLOWED_ORIGINS=                              # empty: page and API share the tunnel origin, no CORS
PUBLIC_API_BASE_URL=                          # empty

pnpm astro dev stop && pnpm dev --port 4123   # restart: .env is read at startup; port = tunnel target
pnpm webhooks                                 # read-only check of the tunnel URL
pnpm webhooks --register                      # create the test-mode webhook
```

```text
cookies   host-only for the tunnel host, HttpOnly, SameSite=Lax, Secure (browser ↔ Cloudflare is https,
          even though cloudflared ↔ localhost is http). Do the whole session on the tunnel host:
          a login there is not a login on localhost.
CORS      none needed: everything is same-origin through the tunnel.
```

The payload examples and event names in this section come from Razorpay's documentation and SDK
types. Once a webhook is registered, run `pnpm webhooks` after a few real deliveries. The
stored-event shape check confirms them against what Razorpay actually sent.

### 6.11 Which Razorpay objects are ours: app name and instance tags

A Razorpay account sends **every** webhook to **every** registered endpoint for its events. When
one account is shared, each server receives events for objects it never created:

```text
other apps         another product of yours using the same Razorpay account
other instances    copies of THIS app: production, staging, a dev laptop, a teammate's checkout,
                   throwaway test databases
```

Each server has to decide "is this mine?" before acting. There are two levels.

**Level 1, app: is it a Digital Shop object at all?**

```text
order.paid      order.notes.productId must be one of our wallpapers   → other apps' orders ignored
                payment.invoice_id set → a subscription renewal         → never a purchase
subscription.*  (before instance tags) a local row, or notes.userId     ← not enough: see below
```

This is enough for other apps whose notes look different. It isn't enough between instances of
the **same** app: every instance writes `productId` and `userId` notes. User ids are local
auto-increment numbers, so "user 1" exists in every database. A subscription created on a dev
laptop would get attached to production's user 1. That actually happened during testing: a
subscription created in a throwaway test DB was delivered to the dev server and attached to its
user 1.

**Level 2, instance: did THIS deployment create it?**

Every object this app creates is tagged in its Razorpay `notes`:

```ts
// src/lib/instance.ts
instanceNotes() = { app: APP_NAME, instance: getInstanceId() }
// APP_NAME: readable app/website name (default "digital-shop"), e.g. shop-web, blog-web.
// Letters, digits, . _ - (max 40). Visible in Razorpay Dashboard notes, logs and reports.

orders.create({ …, notes: { ...instanceNotes(), productId, userId } })              // create-order
subscriptions.create({ …, notes: { ...instanceNotes(), userId, email } })           // pass.ts
plans.create({ …, notes: instanceNotes() })                                         // pass.ts
```

```ts
getInstanceId():
  APP_INSTANCE_ID (env)            if set: e.g. "prod", "staging", "dev-laptop"
  else meta['instance_id']         generated once per database: "bd_" + 12 hex chars
// so every database is automatically its own instance, with no configuration;
// several servers sharing one database share the id
```

Every place that acts on a Razorpay object classifies it first:

```ts
ownershipOf(notes):
  notes.app == APP_NAME and notes.instance == ours   → 'ours'
  notes.app == APP_NAME, different instance          → 'other_instance'   (another copy of this app)
  notes.app is a different name                      → 'other_app'        (another app/website)
  untagged, but productId/userId (or app 'backdrop', the former name,
    without instance)                                → 'legacy'           (created before tags existed)
  nothing recognisable                               → 'other_app'
// BOTH must match for 'ours': two apps that both set APP_INSTANCE_ID=prod stay apart
```

```ts
// where it is enforced
syncSubscription(id)     known local row → ours (always)
  (every subscription.*) else require ownership == 'ours'; notes.userId alone is never trusted
order.paid webhook       ownership == 'ours', or 'legacy' AND verify already recorded it here
verify-payment           reject 'other_instance' / 'other_app' orders (400); 'legacy' accepted
subscription/verify      the subscription row must belong to the logged-in user (unchanged)
```

Ignored events are still stored in `webhook_events` and answered with 200, so Razorpay doesn't
retry them. The logs say why:

```text
[webhook] order.paid order_…: other_instance, ignored
[pass] sub_…: other_instance subscription, ignored
[pass] sub_…: legacy subscription, ignored
```

The scripts know about it too:

```text
pnpm webhooks       prints this app name + instance id; counts stored events per foreign app/instance
pnpm settlements    owner column (ours | other_instance | other_app | legacy) and app column
                    (notes.app) on every item; summary.json net_by_app splits each deposit per app.
                    A bank deposit contains ALL payments of the account, so the ERP still gets
                    every row; "not recorded locally" warnings only fire for ours/legacy rows
```

Tested on one Razorpay account with:

```text
shop-web / prod      created the order + subscription        → recorded purchase and charge
blog-web / prod      same instance id, other app name        → ignored as other_app
shop-web / staging   same app name, other instance           → ignored as other_instance
two DBs with "user 1" each, untagged legacy subscription      → ignored where no local row exists
```

Recommendations:

```text
every app      set APP_NAME per website (shop-web, blog-web, …) when apps share a Razorpay account
production     set APP_INSTANCE_ID=prod (readable in the Dashboard notes, stable if the DB is restored)
renaming       changing APP_NAME later makes objects tagged with the old name 'other_app'. Existing
               subscriptions keep working (a local row always wins), but late order.paid events for
               old orders are ignored. Pick the name before going live
invalid name   APP_NAME is validated when server code first loads: the first request fails with
               a clear error in the log
everything     prefer separate Razorpay accounts or at least test vs live keys for prod vs dev;
               the tag is the safety net when sharing is unavoidable (test mode usually is shared)
webhooks       each instance registers its own URL; Razorpay fans every event out to all of them
```

---

## 7. Accounts and sessions

### 7.1 Magic-link login: `src/lib/auth.ts` and `src/pages/api/auth/*`

```text
/login (static form) ── {email, next} ──▶ POST /api/auth/request-link
                                            token = random 32 bytes (base64url)
                                            store sha256(token), email, next, expires = now + 15 min
                                            sendMagicLink(email, `${SITE_URL}/api/auth/callback?token=…`)
                                            dev only: return { devLink }
inbox link ─────────────────────────────▶ GET /api/auth/callback?token=…
                                            row = unused, unexpired login_tokens[sha256(token)]
                                            mark used; upsert user by email
                                            session = random id, expires = now + 30 days
                                            Set-Cookie bd_session (HttpOnly, SameSite=Lax, Secure on https)
                                            303 → next  (only "/path", never "//host" or "https://…")
```

The middleware loads the user on every on-demand request:

```ts
// src/middleware.ts
if (context.isPrerendered) return next()               // build time: no cookies
locals.user = getSessionUser(cookies.get('bd_session'))  // JOIN sessions/users WHERE not expired
```

Static pages can't know who is logged in. The header's "Account" link always goes to `/account`
(SSR), which redirects to `/login?next=/account` when there is no session.

### 7.2 Email delivery: `src/lib/mailer.ts`

```ts
sendMagicLink(to, url)   // starter: console.info(url)
// production: call your provider (Resend, SES, Postmark, SMTP) here
```

### 7.3 CSRF and cookie choices

```text
session cookie   HttpOnly (JS can't read it), SameSite=Lax (not sent on cross-site POST)
state changes    JSON POSTs (cancel, logout, subscribe). A cross-site form can't send
                 application/json, and a cross-site fetch would need CORS + the cookie.
Secure flag      set when SITE_URL (or the request) is https. Behind a TLS-terminating
                 proxy, set SITE_URL=https://… so the cookie is marked Secure.
cross-origin     the subscription needs the site and the API on the same site (cookies).
                 PUBLIC_API_BASE_URL/ALLOWED_ORIGINS only suit the one-time purchase flow.
```

---

## 8. Data model: `src/lib/db.ts`

```sql
users          (id PK, email UNIQUE, created_at)
sessions       (id PK, user_id → users, expires_at)
login_tokens   (token_hash PK, email, next, expires_at, used_at)
subscriptions  (id PK = sub_xxx, user_id → users, plan_id, status, current_start, current_end,
                cancel_at_period_end, updated_at)                -- current state only
webhook_events (id PK = event id, event, received_at, body)   -- raw JSON as delivered
purchases      (order_id PK, payment_id, product_id, user_id → users NULL, email,
                amount, currency, paid_at, seen_verify, seen_webhook)       -- one-time money
subscription_charges (payment_id PK, subscription_id, user_id, invoice_id, amount, currency,
                period_start, period_end, charged_at, seen_verify, seen_webhook) -- subscription money
downloads      (id PK, product_id, user_id NULL, via 'purchase'|'pass', ref order_/sub_,
                list_price, charged = 0, downloaded_at)                     -- usage, no money
meta           (key PK, value)                 -- e.g. pass_plan_id
```

```ts
getDb()   // lazily opens $DATA_DIR/digital-shop.db (or a pre-rename backdrop.db), WAL mode, CREATE TABLE IF NOT EXISTS
migrate() // forward-only: ALTER TABLE … ADD COLUMN for DBs made by older versions
          //   webhook_events.body, subscriptions.current_start
```

All times are unix **seconds**, the same unit Razorpay uses.

Scaling note: SQLite works with one Node process. For several processes or hosts, move these
tables to Postgres. Only `db.ts`, `auth.ts`, `pass.ts`, `purchases.ts`, `downloads.ts` and the webhook route touch SQL.

---

## 9. Error handling

```text
create-order            unknown product / amount < 100 paise      400
subscription/create     not logged in                             401 { login: true }
                        already entitled                          409
any Razorpay call       bad API keys                              401
                        request rejected by Razorpay (4xx)        400 with Razorpay's description
                        anything else                             500
verify-payment          missing fields / signature mismatch       400 (nothing unlocked)
subscription/verify     same, plus subscription not yours         400
razorpay-webhook        no secret configured                      503
                        bad signature / bad JSON                  400
                        Razorpay 4xx while processing             200 { ignored } (permanent, no retry)
                        other processing failure                  500 (Razorpay retries)
                        duplicate event id                        200 { duplicate }
download                bad token and no subscription                     403
auth/callback           used or expired link                      303 → /login?error=expired

browser                 modal dismissed                           "not charged" banner
                        payment.failed                            Razorpay's error description
                        401 on subscribe                          redirect to /login?next=…
```

---

## 10. Security checklist

```text
[x] KEY_SECRET / WEBHOOK_SECRET only via astro:env/server (build fails if imported client-side)
[x] amounts decided by the server (catalogue / plan), never by the client
[x] all HMAC comparisons use timingSafeEqual
[x] subscription access from Razorpay's fetched status, not from the checkout signature alone
[x] subscription/verify checks the subscription belongs to the logged-in user
[x] magic-link tokens: hashed at rest, single use, 15 min; redirect target must be a local path
[x] session cookie HttpOnly + SameSite=Lax (+ Secure on https)
[x] .env and data/ are git-ignored
[ ] rate-limit /api/auth/request-link and /api/create-order (add at nginx or in middleware)
[ ] real mailer in lib/mailer.ts
[x] webhook raw bodies stored for audit (contain buyer email/contact: treat data/ as personal data)
[ ] periodic cleanup of expired sessions / login_tokens / old webhook_events
```

---

## 11. Testing

### 11.0 Automated tests (`pnpm test`, `pnpm test:integration`)

Vitest, configured through Astro's `getViteConfig` so modules that import `astro:env` work
(`vitest.config.ts`). Tests **never read the project `.env`** (Astro's env dir points at the empty
`tests/env/`): unit tests use fixed fake values, and server tests start the built server as a
child process with an explicit environment.

```text
pnpm test               unit + api, offline, no secrets (api needs `pnpm build` first)
pnpm test:unit          unit only
pnpm test:integration   Razorpay TEST mode; keys from RAZORPAY_TEST_KEY_ID/_SECRET, else the .env
                        keys if they are rzp_test_ keys; skipped without keys, refuses live keys
```

```text
tests/unit/            pure logic, no I/O
  razorpay.test.ts       checkout/subscription/webhook signatures (incl. reversed order), download
                         tokens (tamper, 24 h expiry), Razorpay error → HTTP status mapping
  instance.test.ts       ownershipOf: ours / other_instance / other_app / legacy
  pass.test.ts           isEntitled for every subscription status, cancel-at-period-end grace
  products.test.ts       shipped catalogues valid with identical ids; validation errors; ₹ formatting
  auth.test.ts           email normalisation, open-redirect guard (safeNext)
  report-math.test.ts    IST days, item net, GST by capture month, partial months, CSV escaping
  keys-check.test.ts     the shared secrets check and banner
tests/api/             the BUILT server with fake keys, offline
  server.test.ts         pages, access control, checkout validation, magic-link login (single use,
                         cookie flags, no devLink in prod), webhooks (signature, raw body, dedupe,
                         order.paid ours vs other app/instance/untagged/invoice), purchase → account
                         → download logged as via=purchase at ₹0, cancel/logout
  cli.test.ts            pnpm start refuses on any missing secret; pnpm check:env exit codes and
                         LIVE-mode warnings
tests/integration/     real Razorpay TEST mode
  razorpay.test.ts       check:env --online; create-order (tagged notes, catalogue price) → verify
                         → download → order.paid merge; Subscription create/reuse on a pinned CI plan →
                         subscription/verify → subscription.charged sync + charge; foreign app's
                         subscription ignored; settlements --simulate files; webhooks inspector
```

Integration hygiene: everything is tagged `notes.app = digital-shop-ci` with a per-run instance, so
other servers on the same test account ignore it; one plan (`notes.purpose = integration-tests`)
is reused across runs; created subscriptions are cancelled afterwards.

CI (`.github/workflows/ci.yml`):

```text
check-and-build  every push / PR, matrix CATALOG=default|live-test:
                 install → pnpm check → pnpm build → output check → pnpm test
integration      push to main / manual: needs repository secrets RAZORPAY_TEST_KEY_ID and
                 RAZORPAY_TEST_KEY_SECRET (TEST keys only); skipped with a notice otherwise
```

### 11.1 Local, without the Razorpay UI (curl)

```sh
pnpm build
DATA_DIR=/tmp/bd RAZORPAY_WEBHOOK_SECRET=whsec_test PORT=4331 pnpm start

# login: the link is printed in the server log ([mailer] magic link for …)
curl -X POST localhost:4331/api/auth/request-link -H 'content-type: application/json' -d '{"email":"me@example.com"}'
curl -c jar "<link from log>"                                      # sets bd_session

curl -b jar -X POST localhost:4331/api/subscription/create         # real test-mode sub_xxx

# webhook: sign the exact body with the webhook secret
BODY='{"event":"subscription.charged","payload":{"subscription":{"entity":{"id":"sub_xxx"}}}}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac whsec_test -hex | awk '{print $NF}')
curl -X POST localhost:4331/api/razorpay-webhook -H "X-Razorpay-Signature: $SIG" \
     -H 'X-Razorpay-Event-Id: evt_1' -d "$BODY"                    # 200; again -> duplicate
```

### 11.2 Real test-mode payments

Test mode only works with test cards; real cards are rejected with test keys (and test cards
are rejected with live keys). No real SMS OTP is sent: Razorpay shows a mock bank page.

```text
one-time        Visa 4100 2800 0000 1007 (domestic debit)
subscriptions   Visa 4718 6091 0820 4366 (domestic credit, recurring-enabled)
                Mastercard 5104 0155 5555 5558 (international credit)
                Mastercard 5104 0600 0000 0008 (international debit)
any card        random CVV, any future expiry; mock bank page → Success / Failure
OTP (if asked)  4–10 digits → success, fewer than 4 → failure
```

The one-time cards don't support recurring payments. With `4100 2800 0000 1007`, the subscription
payment window refuses the card.

Subscriptions in test mode:

```text
cheap testing         PASS_AMOUNT_PAISE=100 → ₹1 plan (restart pnpm dev)
first payment         plan amount when the subscription starts now; a future start_at instead
                      charges a ₹5 token amount that is refunded immediately
renewals              not automatic in test mode: Dashboard → Subscriptions → the subscription →
                      "Charge this now" (choose success or failure) → subscription.charged webhook
failed charge         active → pending (next attempt moves by 1 day); 4 failures in a row → halted
token window          a test card token lasts 3 days: simulate renewals within 3 days of subscribing
update testing        only possible before any charge beyond the authentication payment
```

Sources: Razorpay docs, [test card details](https://razorpay.com/docs/payments/payments/test-card-details/)
and [test subscriptions](https://razorpay.com/docs/payments/subscriptions/test/).

**Live-mode website approval.** Razorpay checks the website registered on the account in live mode;
test mode doesn't enforce it. Whether subdomains of an approved domain are covered isn't stated in
the docs above, so confirm with Razorpay before going live on a new subdomain.

To receive real webhooks on your laptop, follow 6.10: start a tunnel, then run
`pnpm webhooks --url <tunnel> --register`.

---

## 12. Extending

```text
more products            add to src/catalog/<name>.json (prices stay server-side)
yearly pass              second PASS config + plan; pick the plan in subscription/create
upgrade/downgrade        subscriptions.update(id, { plan_id, schedule_change_at: 'cycle_end' })
refund history           handle refund.processed → purchases.refunded_at
reconcile                nightly: rows with seen_verify=1 but seen_webhook=0 → razorpay.orders.fetch;
                         subscription: razorpay.invoices.all({ subscription_id }) vs subscription_charges
artist revenue share     split subscription_charges per period by downloads.list_price
refunds                  razorpay.payments.refund(payment_id, { amount })
Postgres                 swap db.ts; keep the same function signatures in auth.ts / pass.ts
```

---

## 13. Settlements and reconciliation reports (`pnpm settlements`)

Razorpay doesn't pay each customer payment into your bank separately. Every few days (T+2 or so)
it sends one lump **settlement**: the sum of the captured payments, minus refunds, minus Razorpay's
fee (with GST). To reconcile, each bank credit must be traced back to the payments and invoices it
covers.

Reconciliation itself belongs to the admin or ERP. This app only produces **read-only, structured
reports** that an ERP can import.

### 13.1 Payment lifecycle

```text
stage      meaning                                        source of truth           who marks it
captured   payment confirmed                              verify + webhooks         this app (purchases, subscription_charges)
settled    included in a settlement, bank UTR known       Razorpay settlements API  pnpm settlements (this report)
received   UTR seen on the bank statement                 bank statement            admin / ERP (out of scope)
```

The UTR (bank reference) is the join key between a Razorpay settlement and a bank statement line.
The settlement's line items are the join between that bank line and individual payments,
orders and invoices.

### 13.2 Razorpay APIs used

```ts
razorpay.payments.all({ from, to, count, skip })        // captured payments in the range (fee, tax, order_id, invoice_id)
razorpay.settlements.reports({ year, month, count, skip })  // GET /v1/settlements/recon/combined: one row per
                                                        // settled entity (payment / refund / adjustment)
                                                        // with settlement_id + settlement_utr
razorpay.settlements.all({ from, to })                  // settlement totals: amount, fees, tax, utr, status
razorpay.orders.fetch / invoices.fetch                  // only to classify payments missing locally (--no-enrich skips)
```

The recon API is queried per settlement **month**, from the first month of the range up to today.
A payment captured near the end of the range settles a few days later.

Amounts are integers in paise. Razorpay's `fee` is the total fee **including** GST, and `tax` is
the GST part of it. So for each line item:

```ts
net = credit - debit - fee          // what this item adds to (or removes from) the bank deposit
settlement.amount == Σ net(items)   // checked per settlement → balanced: true/false
```

### 13.3 Usage

```sh
pnpm settlements                                   # last 7 days (IST) → reports/<from>_<to>/
pnpm settlements --from 2026-12-01 --to 2026-12-10
pnpm settlements --format csv --out /srv/erp-inbox/razorpay/2026-12-10
pnpm settlements --simulate                        # test mode: synthetic settlement setl_SIM… / UTR SIMULATED
pnpm settlements --help
```

```text
read-only        never writes to Razorpay or the app DB (opens SQLite read-only)
dates            IST calendar days, because bank statements are in IST
--simulate       test keys only. Razorpay never settles test payments, so this turns the captured
                 payments in the range into one synthetic settlement (using their real test fee/tax),
                 marked simulated=true everywhere, to build and test the ERP import before going live
reports/         git-ignored: the files contain customer emails
exit code        0 (warnings are listed in summary.json, not fatal)
```

### 13.4 Output files

All files share a schema id (`digital-shop.settlement-report/v1`) and use **fixed column orders**, so
ERP import mappings don't break, even for empty reports. Money appears twice: `*_paise` (integer,
exact) and `*_inr` (decimal string, e.g. `292.03`). Timestamps are ISO-8601 UTC, plus a
`*_date_ist` day for matching bank statements.

```text
summary.json           totals + per-settlement {settlement_id, utr, amount_inr, balanced} + warnings
settlements.csv/json   ONE ROW PER BANK CREDIT
settlement_items.csv   ONE ROW PER SETTLED ENTITY (payment / refund / adjustment)
in_transit.csv         captured payments not settled yet (expected in a later deposit)
gst_summary.csv        Razorpay fee and GST per month (13.8)
report.json            all of the above nested: settlements[].items[] + in_transit[] + gst_summary[]
```

`settlements.csv` columns:

```text
settlement_id, utr, status, created_at, settled_date_ist, item_count, payments_count, refunds_count,
gross_credit_paise, debit_paise, fee_paise, tax_paise, base_fee_paise, amount_paise, amount_inr,
items_net_paise, balanced, simulated
```

`settlement_items.csv` columns (Razorpay recon fields + links to this app):

```text
settlement_id, settlement_utr, settled_at, settled_date_ist,
type, entity_id, payment_id, order_id, order_receipt, method, captured_at, currency,
credit_paise, debit_paise, fee_paise, tax_paise, base_fee_paise, net_paise, net_inr, stage,
kind (one_time | subscription | unknown), owner (ours | other_instance | other_app | legacy), app, product_id, subscription_id, invoice_id, user_id, email,
recorded_locally, simulated
```

`in_transit.csv` columns:

```text
payment_id, order_id, captured_at, captured_date_ist, method, currency, amount_paise, fee_paise,
tax_paise, base_fee_paise, expected_net_paise, expected_net_inr, stage, kind, owner, app, product_id, subscription_id,
invoice_id, user_id, email, recorded_locally
```

Example, from a simulated test-mode run:

```text
settlements.csv
setl_SIM20261211,SIMULATED,processed,…,4,4,0,29800,0,597,0,29203,292.03,29203,true,true

settlement_items.csv (selected columns)
pay_UAgszXLo0z6dR4  credit 100   fee 3    net 97     subscription  sub_UAgsSw0weVt1Fv
pay_UAgi21rDzn28Af  credit 9900  fee 198  net 9702   one_time      saffron-orbs
pay_UAO9ufMzaxYf4k  credit 4900  fee 98   net 4802   one_time      monsoon-dusk  recorded_locally=false
```

### 13.5 How the links to local records are made

```ts
for each payment_id:
  purchases[payment_id or order_id]          → kind one_time, product_id, user_id, email
  subscription_charges[payment_id]           → kind subscription, subscription_id, invoice_id, user_id
  else (unless --no-enrich):
    payment.invoice_id → invoices.fetch      → kind subscription, subscription_id   ⚠ not recorded locally
    payment.order_id   → orders.fetch.notes  → kind one_time, product_id            ⚠ not recorded locally
```

`recorded_locally = false` on a payment that Razorpay captured means this app missed both the
verify call and the webhook. Such payments are listed in `warnings`. They're the app-side
reconciliation (Razorpay vs. app), separate from the bank-side one (settlement vs. bank).

### 13.6 Suggested ERP workflow

```text
1. daily        pnpm settlements --format csv --out <erp inbox>/<date>
2. per bank credit on the statement:
                find settlements.csv row WHERE utr = statement.reference AND amount_inr = statement.amount
                → mark that settlement "received"
3. per invoice: for every settlement_items.csv row of that settlement_id
                → match by order_id / order_receipt / invoice_id / payment_id
                → mark the customer invoice "received"
                → book the Razorpay fee split in two (13.8):
                    base_fee_paise → expense (payment gateway charges)
                    tax_paise      → GST input credit (asset), if claimable; otherwise expense too
4. aging:       in_transit.csv rows older than the usual settlement delay → follow up with Razorpay
5. exceptions:  balanced=false (adjustments, holds, disputes), recorded_locally=false (app missed an event)
```

Refunds and adjustments appear as items with a `debit` and a negative `net`. They reduce that
day's deposit and must be booked against the original invoice (`payment_id` on the refund row).

### 13.7 Caveats

```text
- the field meanings above (fee incl. GST, recon columns) come from Razorpay's docs and SDK types;
  test mode has no settlements, so the first live run is the real check: every settlement should
  come out balanced=true
- payments on hold, disputes and instant (on-demand) settlements have their own entries and fields;
  they show up as extra item types and may make a settlement unbalanced within a date range
- settlements.all is filtered by settlement creation time; a range that cuts through a settlement
  can show partial items (balanced=false). Use whole days around the deposit dates
- the report is a snapshot: re-running later fills in settlements for payments that were in transit
- optional automation: Razorpay sends a settlement.processed webhook. The app stores it (if enabled)
  in webhook_events; an ERP job could react to it by running pnpm settlements for that day
```

### 13.8 GST on Razorpay fees (input tax credit)

Razorpay reports the GST part of its fee separately at every level:

```text
payment            fee (incl. GST), tax (GST part)
settlement item    fee, tax
settlement         fees, tax
```

```ts
fee      = 236          // ₹2.36 deducted by Razorpay
tax      =  36          // ₹0.36 GST (18% of the base fee)
base_fee = fee - tax    // ₹2.00
```

Accounting, when the GST is claimable as input tax credit:

```text
base_fee  → expense (payment gateway charges)
tax       → GST input credit ledger (asset), offset against output GST
            (only if NOT claimable, e.g. no GSTIN on Razorpay's invoice, does it become expense)
```

The credit is claimed against **Razorpay's GST tax invoice**, not against API data:

```text
- add your GSTIN in the Razorpay account settings, or the invoice is issued without it
- Razorpay issues tax invoices for its fees (download from the Dashboard), with the
  CGST+SGST / IGST split that the API's single tax total doesn't show
- the invoice should appear in your GSTR-2A/2B; ITC is claimed from there
```

`gst_summary.csv` exists to cross-check that invoice:

```ts
// grouped by CAPTURE month (IST): Razorpay charges the fee when a payment is captured,
// settled or not. Fees on refunds/adjustments ("other") go by settlement month.
row = { month_ist, partial_month,
        payments, gross_paise, payment_fee_paise, payment_tax_paise,
        other_items, other_fee_paise, other_tax_paise,
        total_fee_paise, total_tax_paise, base_fee_paise, total_tax_inr, base_fee_inr, simulated }
partial_month = --from/--to don't cover the whole month → warning; compare whole months only
```

```sh
pnpm settlements --from 2026-12-01 --to 2026-12-31 --format csv   # then: total_tax_inr ≈ GST on Razorpay's December invoice
```

Test mode reports `tax = 0`. Differences against the invoice usually come from refunds,
adjustments or payments outside the range. Razorpay's invoice timing and the place-of-supply
split are Razorpay's and your accountant's call; this report only adds up what the API returns.

---

## 14. Going live: testing with real money

Use tiny prices and the live keys. Each payment is real (refund it from the Dashboard
afterwards), and Razorpay's fee plus GST is charged even on ₹1.

```sh
# .env (live)
RAZORPAY_KEY_ID=rzp_live_…            RAZORPAY_KEY_SECRET=…
CATALOG=live-test                     # ₹1 / ₹2 / ₹3 / ₹1.50 wallpapers
PASS_AMOUNT_PAISE=100                 # ₹1 subscription
APP_NAME=<your-app>-web               APP_INSTANCE_ID=prod   # or a separate live-test id
SITE_URL=https://<host>               RAZORPAY_WEBHOOK_URL=https://<host>
RAZORPAY_WEBHOOK_SECRET=<new, live-only secret>
DATA_DIR=./data-live                  # keep live records apart from test ones
```

```text
checklist
[ ] live keys generated (Dashboard in Live mode → API keys); test keys stay for dev
[ ] pnpm check:env --online: LIVE mode shown, keys authenticate, "test prices" warnings expected here
[ ] website/domain approved for live payments in Razorpay
[ ] live webhook registered: pnpm webhooks (read-only) → pnpm webhooks --register --yes-live
    (test and live webhooks, secrets and events are separate)
[ ] Subscriptions enabled for the live account if you test the subscription; real cards must support e-mandates
[ ] RAZORPAY_PASS_PLAN_ID: let the app create the live ₹1 plan, then pin it (logged id)
[ ] restart / rebuild after changing CATALOG or PASS_* (inlined at build)
[ ] after testing: refund payments in the Dashboard, cancel the subscription, switch CATALOG back to default
[ ] next day: pnpm settlements --from <day> --to <day> → first real settlement; expect balanced=true
    and real GST in tax_paise (13.7, 13.8)
```

IP whitelisting, if enabled on the account, applies to **outbound** API calls from your server to
Razorpay. The source IP is the server's egress IP (your ISP's IP on a laptop), not the Cloudflare
tunnel. Production should run on a host with a static egress IP. For dev, use test keys, or route
egress through a static-IP VPS (e.g. WireGuard). Inbound webhooks need no whitelisting through a
tunnel: the signature check protects them.
