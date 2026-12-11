#!/usr/bin/env node
// Razorpay webhook inspector (read-only by default).
//
//   pnpm webhooks                                   inspect: config, registered webhooks, endpoint probe, stored events
//   pnpm webhooks --url https://abc.trycloudflare.com
//   pnpm webhooks --url https://abc.trycloudflare.com --register     create / update the webhook for that URL
//
// Run `pnpm webhooks --help` for all options. Runs on Node >= 22.18 (built-in TypeScript type stripping).
// Self-contained on purpose: it does not import src/ (which depends on astro:env).

import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import Razorpay from 'razorpay';

const WEBHOOK_PATH = '/api/razorpay-webhook';

// Events the app's handler acts on (src/pages/api/razorpay-webhook.ts).
const REQUIRED_EVENTS = [
  'order.paid', // one-time purchase history
  'subscription.authenticated',
  'subscription.activated',
  'subscription.charged',
  'subscription.pending',
  'subscription.halted',
  'subscription.cancelled',
  'subscription.completed',
  'subscription.paused',
  'subscription.resumed',
  'subscription.updated',
];

// Useful but not acted on (stored in webhook_events for history only).
const OPTIONAL_EVENTS = ['payment.failed', 'refund.processed', 'refund.failed'];

// Expected payload objects per event family, used by the stored-event shape check.
function expectedObjects(event: string): string[] {
  if (event === 'order.paid') return ['order', 'payment'];
  if (event === 'subscription.charged') return ['subscription', 'payment'];
  if (event.startsWith('subscription.')) return ['subscription'];
  if (event.startsWith('payment.dispute.')) return ['dispute'];
  if (event.startsWith('payment.')) return ['payment'];
  if (event.startsWith('refund.')) return ['refund'];
  return [];
}

// ---- CLI -----------------------------------------------------------------------

const HELP = `Usage: pnpm webhooks [options]

Inspects Razorpay webhook setup. READ-ONLY unless --register is given.

Options:
  --url <url>          Public site origin or full webhook URL. "/api/razorpay-webhook" is appended
                       to a bare origin. Default: $RAZORPAY_WEBHOOK_URL, else $SITE_URL.
  --register           Create the webhook for --url if missing, or add missing events to it.
  --alert-email <addr> Alert email to set when registering.
  --yes-live           Required together with --register when using rzp_live_ keys.
  --no-probe           Skip the HTTP probe of the webhook URL.
  --db <path>          SQLite file for the stored-event shape check. Default: $DATA_DIR/digital-shop.db (or a legacy backdrop.db)
  --limit <n>          How many stored events to check (default 50).
  -h, --help           Show this help.

Env: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET (loaded from .env by the pnpm script).`;

const { values: opt } = parseArgs({
  options: {
    url: { type: 'string' },
    register: { type: 'boolean', default: false },
    'alert-email': { type: 'string' },
    'yes-live': { type: 'boolean', default: false },
    'no-probe': { type: 'boolean', default: false },
    db: { type: 'string' },
    limit: { type: 'string', default: '50' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (opt.help) {
  console.log(HELP);
  process.exit(0);
}

// ---- Report helpers ----------------------------------------------------------------

let failures = 0;
let warnings = 0;
const suggestions: string[] = [];
const ok = (msg: string) => console.log(`  ✔ ${msg}`);
const info = (msg: string) => console.log(`  · ${msg}`);
const warn = (msg: string) => (warnings++, console.log(`  ⚠ ${msg}`));
const fail = (msg: string) => (failures++, console.log(`  ✖ ${msg}`));
const section = (title: string) => console.log(`\n${title}`);
const suggest = (cmd: string) => suggestions.includes(cmd) || suggestions.push(cmd);

// /v1/webhooks returns events as { "order.paid": true, ... }; tolerate an array too.
function enabledEvents(events: unknown): string[] {
  if (Array.isArray(events)) return events.map(String);
  if (events && typeof events === 'object') {
    return Object.entries(events as Record<string, unknown>)
      .filter(([, on]) => on === true || on === 1 || on === '1')
      .map(([name]) => name);
  }
  return [];
}

function normalizeTarget(input: string | undefined): string | null {
  if (!input) return null;
  try {
    const u = new URL(input);
    if (u.pathname === '/' || u.pathname === '') u.pathname = WEBHOOK_PATH;
    u.hash = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

const sameUrl = (a: string, b: string) => a.replace(/\/$/, '').toLowerCase() === b.replace(/\/$/, '').toLowerCase();

// ---- 1. Configuration ------------------------------------------------------------------

section('1. Configuration');

const keyId = process.env.RAZORPAY_KEY_ID ?? '';
const keySecret = process.env.RAZORPAY_KEY_SECRET ?? '';
const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET ?? '';
const mode = keyId.startsWith('rzp_live_') ? 'live' : keyId.startsWith('rzp_test_') ? 'test' : 'unknown';

if (!keyId || !keySecret) {
  fail('RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET missing (expected in .env)');
  process.exit(1);
}
ok(`API key ${keyId.slice(0, 13)}… (${mode} mode). Test and live webhooks are configured separately.`);
if (mode === 'unknown') warn('Key id does not start with rzp_test_ or rzp_live_');

if (webhookSecret) ok('RAZORPAY_WEBHOOK_SECRET is set');
else {
  warn('RAZORPAY_WEBHOOK_SECRET is empty: the server answers 503 to every webhook');
  info('Set it in .env (any strong random string) and restart the server, then register with the same value.');
}

const rawTarget = opt.url ?? process.env.RAZORPAY_WEBHOOK_URL ?? process.env.SITE_URL;
const target = normalizeTarget(rawTarget);
let publicHttps = false; // only such URLs can be registered with Razorpay
const targetSource = opt.url ? '--url' : process.env.RAZORPAY_WEBHOOK_URL ? 'RAZORPAY_WEBHOOK_URL' : 'SITE_URL';

if (!rawTarget) {
  warn('No webhook URL given (--url, RAZORPAY_WEBHOOK_URL or SITE_URL). Only listing existing webhooks.');
  suggest('pnpm webhooks --url https://<your-tunnel-or-domain>');
} else if (!target) {
  fail(`Not a valid URL: ${rawTarget}`);
} else {
  ok(`Target URL (from ${targetSource}): ${target}`);
  const u = new URL(target);
  if (u.protocol !== 'https:') warn('Razorpay delivers webhooks to public https URLs only');
  if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u.hostname) || u.hostname.endsWith('.local')) {
    warn(`${u.hostname} is not reachable from Razorpay. For local testing use a tunnel:`);
    info('cloudflared tunnel --url http://localhost:4321   (then pass the https://….trycloudflare.com URL)');
  }
  publicHttps = u.protocol === 'https:' && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u.hostname) && !u.hostname.endsWith('.local');
  if (!publicHttps) suggest('cloudflared tunnel --url http://localhost:4321   # then: pnpm webhooks --url https://<name>.trycloudflare.com');
  if (u.pathname !== WEBHOOK_PATH) warn(`Path is ${u.pathname}; the app's handler lives at ${WEBHOOK_PATH}`);
}

// ---- 2. Registered webhooks ----------------------------------------------------------------

section(`2. Webhooks registered on this Razorpay account (${mode} mode)`);

const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });

interface Hook {
  id: string;
  url: string;
  active?: boolean;
  events?: unknown;
  secret_exists?: boolean;
  alert_email?: string;
}

let hooks: Hook[] = [];
try {
  const res = (await razorpay.webhooks.all({ count: 100 } as never)) as unknown as { items?: Hook[] };
  hooks = res.items ?? [];
  ok(`API access OK, ${hooks.length} webhook(s) found`);
} catch (err) {
  const e = err as { statusCode?: number; error?: { description?: string } };
  if (e.statusCode === 401) fail('Authentication failed: check RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET');
  else fail(`Could not list webhooks: ${e.error?.description ?? String(err)}`);
  info('You can still manage webhooks in the Dashboard: Account & Settings → Webhooks');
  process.exit(1);
}

let match: Hook | undefined;
for (const h of hooks) {
  const events = enabledEvents(h.events);
  const isTarget = !!target && sameUrl(h.url, target);
  if (isTarget) match = h;
  console.log(`\n  ${h.id}  ${h.url}${isTarget ? '   ← target' : ''}`);
  info(`active: ${h.active !== false ? 'yes' : 'NO'} · secret set: ${h.secret_exists ? 'yes' : 'no/unknown'} · events: ${events.length}`);

  if (h.active === false) warn('Inactive: Razorpay sends nothing (it may have been disabled after repeated failures)');
  if (h.secret_exists === false) warn('No secret on this webhook: deliveries cannot be verified, the app rejects them');
  if (!h.url.startsWith('https://')) warn('Not https');
  if (!new URL(h.url).pathname.endsWith(WEBHOOK_PATH)) info(`Path is not ${WEBHOOK_PATH}: probably another app`);
  else if (!isTarget && target) {
    warn("Points at this app's webhook path on another host (an old tunnel URL?). Remove it in the Dashboard if stale.");
  }

  const missing = REQUIRED_EVENTS.filter((e) => !events.includes(e));
  if (missing.length) warn(`Missing events the app handles: ${missing.join(', ')}`);
  else ok('All handled events enabled');
  if (events.includes('payment.captured')) {
    info('payment.captured is enabled: every subscription renewal arrives twice (subscription.charged + payment.captured). The app ignores payment.captured.');
  }
  const extra = events.filter((e) => !REQUIRED_EVENTS.includes(e) && !OPTIONAL_EVENTS.includes(e) && e !== 'payment.captured');
  if (extra.length) info(`Other events (stored, not acted on): ${extra.join(', ')}`);
}

const registerCmd = `pnpm webhooks --url ${target} --register${mode === 'live' ? ' --yes-live' : ''}`;
if (target && !match) {
  warn(`No webhook registered for ${target}`);
  if (publicHttps) suggest(registerCmd);
} else if (match) {
  const missing = REQUIRED_EVENTS.filter((e) => !enabledEvents(match.events).includes(e));
  if (missing.length && publicHttps) suggest(registerCmd);
}

// ---- 3. Endpoint probe ----------------------------------------------------------------------

section('3. Endpoint probe');

if (!target) info('Skipped (no target URL)');
else if (opt['no-probe']) info('Skipped (--no-probe)');
else {
  // a) unsigned POST: a live endpoint answers 400 (bad signature) or 503 (no secret on the server)
  try {
    const r = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(8000) });
    if (r.status === 400) ok('Endpoint reachable and rejects unsigned requests (400)');
    else if (r.status === 503) warn('Endpoint reachable but the server has no RAZORPAY_WEBHOOK_SECRET (503)');
    else warn(`Unexpected status ${r.status} for an unsigned POST (expected 400). Is ${WEBHOOK_PATH} served by this app?`);
  } catch (err) {
    warn(`Endpoint not reachable: ${(err as Error).message}. Is the server/tunnel running?`);
  }

  // b) signed POST with a harmless event: 200 means the server's secret equals the local one.
  //    No X-Razorpay-Event-Id header, so nothing is stored.
  if (webhookSecret) {
    const body = JSON.stringify({ entity: 'event', event: 'digital-shop.probe', contains: [], payload: {}, created_at: Math.floor(Date.now() / 1000) });
    const sig = createHmac('sha256', webhookSecret).update(body).digest('hex');
    try {
      const r = await fetch(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': sig },
        body,
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) ok('Signed probe accepted: the server uses the same RAZORPAY_WEBHOOK_SECRET as this .env');
      else if (r.status === 400) warn('Signed probe rejected: the server runs with a DIFFERENT webhook secret than this .env');
      else if (r.status !== 503) warn(`Signed probe returned ${r.status}`);
    } catch {
      /* reachability already reported */
    }
    info('Razorpay never returns the stored secret. If real deliveries get 400, the Dashboard secret differs from the server.');
  }
}

// ---- 4. Stored events (shape check) ------------------------------------------------------------

section('4. Events received by this app (local DB, read-only)');

const dataDirPath = process.env.DATA_DIR || './data';
const dbPath = resolve(
  opt.db ?? (existsSync(join(dataDirPath, 'backdrop.db')) && !existsSync(join(dataDirPath, 'digital-shop.db')) ? join(dataDirPath, 'backdrop.db') : join(dataDirPath, 'digital-shop.db')),
);
if (!existsSync(dbPath)) info(`No database at ${dbPath} yet`);
else {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const hasBody = (db.prepare('PRAGMA table_info(webhook_events)').all() as { name: string }[]).some((c) => c.name === 'body');
  const instanceRow = db.prepare("SELECT value FROM meta WHERE key = 'instance_id'").get() as { value: string } | undefined;
  const instanceId = process.env.APP_INSTANCE_ID || instanceRow?.value || '';
  const appName = process.env.APP_NAME || 'digital-shop';
  info(`This app: ${appName} · instance: ${instanceId || '(generated on first order/subscription)'}  (notes.app / notes.instance)`);
  if (!hasBody) info('webhook_events has no body column yet (start the app once to migrate)');
  else {
    const rows = db
      .prepare('SELECT id, event, received_at, body FROM webhook_events ORDER BY received_at DESC LIMIT ?')
      .all(Number(opt.limit) || 50) as { id: string; event: string; received_at: number; body: string | null }[];
    if (!rows.length) info('No webhook events stored yet');
    const counts = new Map<string, number>();
    let shapeIssues = 0;
    const foreign = new Map<string, number>();
    for (const row of rows) {
      try {
        const p = JSON.parse(row.body ?? '{}').payload ?? {};
        const notes = p.order?.entity?.notes ?? p.subscription?.entity?.notes;
        const n = notes && !Array.isArray(notes) ? notes : {};
        if (n.app || n.instance) {
          const key = `${n.app ?? '?'}/${n.instance ?? '?'}`;
          if (key !== `${appName}/${instanceId}`) foreign.set(key, (foreign.get(key) ?? 0) + 1);
        }
      } catch { /* shape check reports bad JSON */ }
      counts.set(row.event, (counts.get(row.event) ?? 0) + 1);
      const issues = checkShape(row.event, row.body);
      if (issues.length) {
        shapeIssues++;
        warn(`${row.id} ${row.event}: ${issues.join('; ')}`);
      }
    }
    for (const [key, n] of foreign) info(`${n} event(s) for objects of ${key} (app/instance): delivered because the Razorpay account is shared; ignored by this app`);
    if (rows.length) {
      info(`Last ${rows.length}: ${[...counts].map(([e, n]) => `${e}×${n}`).join(', ')}`);
      if (!shapeIssues) ok('All stored events have the expected shape');
    }
    const purchases = db.prepare('SELECT COUNT(*) n, SUM(seen_webhook) w, SUM(seen_verify) v FROM purchases').get() as
      | { n: number; w: number | null; v: number | null }
      | undefined;
    if (purchases?.n) {
      info(`Purchases: ${purchases.n} (via webhook: ${purchases.w ?? 0}, via verify: ${purchases.v ?? 0})`);
      if ((purchases.w ?? 0) < purchases.n) info('Purchases without seen_webhook: order.paid not received (yet) for those orders');
    }
    const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (hasTable('subscription_charges')) {
      const ch = db.prepare('SELECT COUNT(*) n, SUM(seen_webhook) w, SUM(seen_verify) v FROM subscription_charges').get() as
        { n: number; w: number | null; v: number | null };
      if (ch.n) {
        info(`Subscription charges: ${ch.n} (via webhook: ${ch.w ?? 0}, via verify: ${ch.v ?? 0})`);
        if ((ch.w ?? 0) < ch.n) info('Charges without seen_webhook: subscription.charged not received (yet) for those payments');
      }
    }
    if (hasTable('downloads')) {
      const dl = db.prepare("SELECT COUNT(*) n, SUM(via = 'pass') p FROM downloads").get() as { n: number; p: number | null };
      if (dl.n) info(`Downloads logged: ${dl.n} (via pass: ${dl.p ?? 0}, via purchase token: ${dl.n - (dl.p ?? 0)})`);
    }
  }
  db.close();
}

function checkShape(event: string, body: string | null): string[] {
  if (!body) return ['no body stored (received before the body column existed)'];
  let e: Record<string, any>;
  try {
    e = JSON.parse(body);
  } catch {
    return ['body is not JSON'];
  }
  const issues: string[] = [];
  if (e.entity !== 'event') issues.push(`entity is ${JSON.stringify(e.entity)}, expected "event"`);
  if (e.event !== event) issues.push('event name differs from stored name');
  if (typeof e.created_at !== 'number') issues.push('created_at missing');
  if (!Array.isArray(e.contains)) issues.push('contains[] missing');
  const payload = e.payload ?? {};
  for (const k of e.contains ?? []) if (!payload[k]?.entity) issues.push(`contains "${k}" but payload.${k}.entity is missing`);
  for (const k of expectedObjects(event)) if (!payload[k]?.entity) issues.push(`expected payload.${k}.entity`);
  if (event === 'order.paid') {
    const o = payload.order?.entity;
    if (o && !String(o.id).startsWith('order_')) issues.push('order id not order_…');
    if (o && !o.notes?.productId && !payload.payment?.entity?.invoice_id) issues.push('order without notes.productId (not created by this app)');
  }
  if (event.startsWith('subscription.')) {
    const s = payload.subscription?.entity;
    if (s && !String(s.id).startsWith('sub_')) issues.push('subscription id not sub_…');
    if (s && typeof s.status !== 'string') issues.push('subscription.status missing');
  }
  return issues;
}

// ---- 5. Register (only with --register) ---------------------------------------------------------

if (opt.register) {
  section('5. Register');
  if (!target) fail('--register needs a target URL (--url)');
  else if (mode === 'live' && !opt['yes-live']) fail('Live keys: add --yes-live to confirm registering on the live account');
  else if (!webhookSecret) fail('Set RAZORPAY_WEBHOOK_SECRET first: the same secret must be on the webhook and on the server');
  else if (!publicHttps) fail('Razorpay needs a public https URL (use a tunnel for local testing)');
  else {
    try {
      if (!match) {
        const created = (await razorpay.webhooks.create({
          url: target,
          secret: webhookSecret,
          events: REQUIRED_EVENTS,
          ...(opt['alert-email'] ? { alert_email: opt['alert-email'] } : {}),
        } as never)) as unknown as Hook;
        ok(`Created ${created.id} → ${created.url} with ${REQUIRED_EVENTS.length} events`);
      } else {
        const events = [...new Set([...enabledEvents(match.events), ...REQUIRED_EVENTS])];
        const updated = (await razorpay.webhooks.edit(
          { url: target, events, ...(opt['alert-email'] ? { alert_email: opt['alert-email'] } : {}) } as never,
          match.id,
        )) as unknown as Hook;
        ok(`Updated ${updated.id}: now ${enabledEvents(updated.events).length} events`);
        info('The secret of an existing webhook is not changed. Rotate it in the Dashboard if needed.');
      }
      suggestions.length = 0;
      suggest('pnpm webhooks --url ' + target + '   (re-run to verify)');
    } catch (err) {
      const e = err as { statusCode?: number; error?: { description?: string; field?: string } };
      fail(`Razorpay rejected the request (${e.statusCode ?? '?'}): ${e.error?.description ?? String(err)}`);
      info('If this API is not enabled for your account, add the webhook in the Dashboard: Account & Settings → Webhooks');
      info(`URL ${target} · secret = RAZORPAY_WEBHOOK_SECRET · events: ${REQUIRED_EVENTS.join(', ')}`);
    }
  }
}

// ---- Summary ----------------------------------------------------------------------------------

section(`Summary: ${failures} error(s), ${warnings} warning(s)${opt.register ? '' : ' · read-only run, nothing changed'}`);
if (suggestions.length) {
  console.log('\nSuggested next step:');
  for (const s of suggestions) console.log(`  ${s}`);
}
process.exit(failures ? 1 : 0);
