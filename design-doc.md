# Backdrop: design and implementation guide

Backdrop is a small wallpaper shop that demonstrates two Razorpay integrations in one Astro app:

- **One-time purchase**: Razorpay Standard Checkout with an **order**. No database: the proof of
  purchase is a signed download token.
- **Backdrop Pass**: Razorpay **Subscriptions**, ₹99/month for every wallpaper. This needs login,
  a database, and webhooks.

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
               -> node dist/server/entry.mjs  (pnpm start)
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
location /api/    { proxy_pass http://backdrop_node; }         # always Node
location /        { try_files $uri $uri/index.html @node; }    # static first
location @node    { proxy_pass http://backdrop_node; }         # /account, /purchase, ...
```

---

## 2. Source map

```text
astro.config.mjs                    output split, typed env schema
src/middleware.ts                   session -> locals.user, CORS for /api/*
src/env.d.ts                        App.Locals typing

src/lib/products.ts                 wallpaper catalogue + prices (server is the source of truth)
src/lib/wallpaper-svg.ts            generates preview / 4K SVG art
src/lib/razorpay.ts                 SDK client, signature checks, download tokens, error mapping
src/lib/db.ts                       SQLite open + schema
src/lib/auth.ts                     magic-link login, sessions, cookie
src/lib/mailer.ts                   magic-link delivery (console in the starter)
src/lib/pass.ts                     plan, subscription lifecycle, entitlement

src/pages/index.astro               gallery + Pass banner (static)
src/pages/login.astro               email form (static)
src/pages/account.astro             Pass status, cancel, downloads (SSR)
src/pages/purchase.astro            one-time purchase receipt (SSR)
src/pages/preview/[id].svg.ts       watermarked previews (prerendered)

src/pages/api/create-order.ts       one-time: create order
src/pages/api/verify-payment.ts     one-time: verify + issue download token
src/pages/api/download/[id].ts      file download (token OR active Pass)
src/pages/api/auth/request-link.ts  login: create + send magic link
src/pages/api/auth/callback.ts      login: consume link, set cookie
src/pages/api/auth/logout.ts        logout
src/pages/api/subscription/create.ts   Pass: create/reuse subscription
src/pages/api/subscription/verify.ts   Pass: verify first payment
src/pages/api/subscription/cancel.ts   Pass: cancel at period end
src/pages/api/razorpay-webhook.ts      Pass: renewals, failures, cancellations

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
RAZORPAY_PASS_PLAN_ID    optional  server  pin the Pass plan ('' -> created on first use, stored in DB)
DATA_DIR                 optional  server  SQLite location (default ./data)
SITE_URL                 optional  server  public origin for magic links + Secure cookie decision
ALLOWED_ORIGINS          optional  server  CORS allowlist for /api/* (separate client origin)
PUBLIC_API_BASE_URL      optional  client  inlined at BUILD time; '' = same origin
```

Loading:

```sh
pnpm dev     # astro dev reads .env
pnpm start   # node --env-file-if-exists=.env dist/server/entry.mjs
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

### 4.2 Create order: `src/pages/api/create-order.ts`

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

### 4.3 Verify: `src/pages/api/verify-payment.ts`

```ts
require razorpay_order_id, razorpay_payment_id, razorpay_signature   // else 400
expected = HMAC_SHA256(order_id + "|" + payment_id, KEY_SECRET)
if (!timingSafeEqual(expected, signature)) return 400                 // unlock nothing
product = findWallpaper(razorpay.orders.fetch(order_id).notes.productId)
token   = createDownloadToken(product.id, order_id)                   // 24h
return { success, downloadUrl: `/api/download/${id}?token=…`, purchaseUrl: `/purchase?token=…` }
```

### 4.4 Stateless download token: `src/lib/razorpay.ts`

```ts
payload = base64url({ p: productId, o: orderId, exp: now + 24h })
token   = payload + "." + HMAC_SHA256(payload, HMAC("download-token-v1", KEY_SECRET))
// read: recompute HMAC, timingSafeEqual, check exp. No DB row needed.
```

---

## 5. Backdrop Pass (Subscriptions)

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
PASS = { name: 'Backdrop Pass', amountPaise: 9900, currency: 'INR',
         period: 'monthly', interval: 1, totalCount: 12 }

getPassPlanId():                                 // memoised promise, shared by concurrent calls
  if (env.RAZORPAY_PASS_PLAN_ID) return it       // production: pin it
  if (meta['pass_plan_id'])      return it       // created earlier by this app
  plan = razorpay.plans.create({ period, interval, item: { name, amount, currency } })
  meta['pass_plan_id'] = plan.id                 // logged: "Set RAZORPAY_PASS_PLAN_ID=plan_…"
```

A plan's price can't be edited. To change the price, create a new plan and point new
subscriptions at it. Existing subscribers keep the old plan unless you change them with the
update API (see 5.10).

### 5.4 Create subscription: `src/pages/api/subscription/create.ts`

```ts
if (!locals.user) return 401 { login: true }      // client redirects to /login?next=<page>
latest = getLatestSubscription(user.id)
if (isEntitled(latest))        return 409 "already subscribed"
if (latest.status == 'created') return { subscription_id: latest.id }   // reuse the unpaid checkout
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

### 5.7 Webhooks: `src/pages/api/razorpay-webhook.ts`

Dashboard setup: Settings → Webhooks → URL `https://<site>/api/razorpay-webhook`, a secret
(goes in `RAZORPAY_WEBHOOK_SECRET`), and these events: `subscription.*` (activated, charged,
pending, halted, cancelled, completed, paused, resumed, authenticated).

```ts
if (!WEBHOOK_SECRET) return 503
raw = await request.text()                                     // exact signed bytes; parse AFTER checking
if (HMAC_SHA256(raw, WEBHOOK_SECRET) != header['X-Razorpay-Signature']) return 400
event = JSON.parse(raw)
if (header['X-Razorpay-Event-Id'] already in webhook_events) return 200 { duplicate }
insert webhook_events(id)
if (event.event startsWith 'subscription.')
  try   syncSubscription(event.payload.subscription.entity.id)
  catch delete webhook_events(id); return 500                  // Razorpay retries later
return 200                                                     // acknowledge fast
```

Design choices:

```text
re-fetch, don't apply payload   Razorpay may deliver events late, twice, or out of order.
                                Fetching the current subscription makes every delivery
                                idempotent: the DB always ends at Razorpay's latest state.
dedupe by event id              cheap guard against retries doing work twice.
500 on sync failure             makes Razorpay retry; the event id is released so the retry is processed.
```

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

```ts
require login, entitled subscription
razorpay.subscriptions.cancel(id, true)        // cancel_at_cycle_end = 1: no refund, access until current_end
db: cancel_at_period_end = 1
syncSubscription(id)
```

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

---

## 6. Accounts and sessions

### 6.1 Magic-link login: `src/lib/auth.ts` and `src/pages/api/auth/*`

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

### 6.2 Email delivery: `src/lib/mailer.ts`

```ts
sendMagicLink(to, url)   // starter: console.info(url)
// production: call your provider (Resend, SES, Postmark, SMTP) here
```

### 6.3 CSRF and cookie choices

```text
session cookie   HttpOnly (JS can't read it), SameSite=Lax (not sent on cross-site POST)
state changes    JSON POSTs (cancel, logout, subscribe). A cross-site form can't send
                 application/json, and a cross-site fetch would need CORS + the cookie.
Secure flag      set when SITE_URL (or the request) is https. Behind a TLS-terminating
                 proxy, set SITE_URL=https://… so the cookie is marked Secure.
cross-origin     the Pass needs the site and the API on the same site (cookies).
                 PUBLIC_API_BASE_URL/ALLOWED_ORIGINS only suit the one-time purchase flow.
```

---

## 7. Data model: `src/lib/db.ts`

```sql
users          (id PK, email UNIQUE, created_at)
sessions       (id PK, user_id → users, expires_at)
login_tokens   (token_hash PK, email, next, expires_at, used_at)
subscriptions  (id PK = sub_xxx, user_id → users, plan_id, status, current_end,
                cancel_at_period_end, updated_at)
webhook_events (id PK = event id, event, received_at)
meta           (key PK, value)                 -- e.g. pass_plan_id
```

```ts
getDb()   // lazily opens $DATA_DIR/backdrop.db, WAL mode, CREATE TABLE IF NOT EXISTS
```

All times are unix **seconds**, the same unit Razorpay uses. One-time purchases write nothing.

Scaling note: SQLite works with one Node process. For several processes or hosts, move these
tables to Postgres. Only `db.ts`, `auth.ts` and `pass.ts` touch SQL.

---

## 8. Error handling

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
                        sync failed                               500 (Razorpay retries)
download                bad token and no Pass                     403
auth/callback           used or expired link                      303 → /login?error=expired

browser                 modal dismissed                           "not charged" banner
                        payment.failed                            Razorpay's error description
                        401 on subscribe                          redirect to /login?next=…
```

---

## 9. Security checklist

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
[ ] periodic cleanup of expired sessions / login_tokens / old webhook_events
```

---

## 10. Testing

### 10.1 Local, without the Razorpay UI (curl)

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

### 10.2 Real test-mode payments

```text
card   4100 2800 0000 1007 · CVV 123 · any future expiry
UPI    test@razorpay
```

To receive real webhooks on your laptop, expose the dev server and register the tunnel URL in
the Dashboard:

```sh
cloudflared tunnel --url http://localhost:4321     # or: ngrok http 4321
```

---

## 11. Extending

```text
more products            add to wallpapers[] in lib/products.ts (prices stay server-side)
yearly pass              second PASS config + plan; pick the plan in subscription/create
upgrade/downgrade        subscriptions.update(id, { plan_id, schedule_change_at: 'cycle_end' })
record one-time buys     webhook on order.paid / payment.captured -> purchases table
refunds                  razorpay.payments.refund(payment_id, { amount })
Postgres                 swap db.ts; keep the same function signatures in auth.ts / pass.ts
```
