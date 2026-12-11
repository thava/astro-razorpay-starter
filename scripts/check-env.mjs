#!/usr/bin/env node
// Preflight check of the deployment environment (read-only).
//
//   pnpm check:env              offline: secrets, key mode, value formats, live-mode sanity, storage
//   pnpm check:env --online     also proves the keys authenticate with Razorpay (one read-only call)
//   pnpm check:env --json       machine-readable result for deploy tooling
//
// Exit code 1 when any check fails, 0 otherwise (warnings don't fail).
// Typical deploy step:  pnpm build && pnpm check:env --online && pnpm start
//
// `pnpm check` stays environment-free on purpose (it runs in CI without secrets);
// this command is about ONE concrete environment.

import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkSecrets, consequences } from './keys-check.mjs';

const { values: opt } = parseArgs({
  options: {
    online: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
if (opt.help) {
  console.log(`Usage: pnpm check:env [--online] [--json]

Checks the environment (.env + shell) this server would start with. Read-only.
  --online   also call Razorpay once (GET /v1/payments?count=1) to verify the keys,
             and fetch RAZORPAY_PASS_PLAN_ID if set
  --json     print results as JSON
Exit code: 1 if any check fails, else 0.`);
  process.exit(0);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
/** @type {{level: 'ok'|'info'|'warn'|'error', area: string, message: string}[]} */
const results = [];
const add = (level, area, message) => results.push({ level, area, message });

// ---- Secrets (same rule as pnpm start) --------------------------------------------
const missing = checkSecrets(env);
if (missing.apiKeys.length || missing.webhookSecret) {
  for (const line of consequences(missing).filter((l) => l.startsWith('Missing'))) add('error', 'secrets', line.replace(/:$/, ''));
  add('info', 'secrets', '`pnpm start` refuses to start until they are set (ALLOW_NO_RAZORPAY_KEYS=1 overrides, testing only)');
} else {
  add('ok', 'secrets', 'RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET are set');
}
if (env.ALLOW_NO_RAZORPAY_KEYS === '1') add('warn', 'secrets', 'ALLOW_NO_RAZORPAY_KEYS=1 is set: never use it in production');

// ---- Key mode -----------------------------------------------------------------------
const keyId = env.RAZORPAY_KEY_ID ?? '';
const mode = keyId.startsWith('rzp_live_') ? 'LIVE' : keyId.startsWith('rzp_test_') ? 'TEST' : keyId ? 'UNKNOWN' : 'NONE';
if (mode === 'UNKNOWN') add('error', 'mode', `RAZORPAY_KEY_ID "${keyId.slice(0, 12)}…" does not start with rzp_test_ or rzp_live_`);
else if (mode !== 'NONE') add(mode === 'LIVE' ? 'warn' : 'ok', 'mode', mode === 'LIVE' ? 'LIVE keys: payments move real money' : 'TEST keys: no real money');
const live = mode === 'LIVE';

// ---- Catalogue and Pass price (inlined at build time) ----------------------------------
const catalog = env.CATALOG || 'default';
const catalogFile = join(root, 'src', 'catalog', `${catalog}.json`);
if (!existsSync(catalogFile)) {
  add('error', 'catalog', `CATALOG="${catalog}": src/catalog/${catalog}.json not found`);
} else {
  try {
    const c = JSON.parse(readFileSync(catalogFile, 'utf8'));
    const prices = (c.wallpapers ?? []).map((w) => Number(w.price));
    if (!prices.length) add('error', 'catalog', `${catalog}.json has no wallpapers`);
    else if (prices.some((p) => !(p >= 1))) add('error', 'catalog', `${catalog}.json has a price below ₹1`);
    else add('ok', 'catalog', `CATALOG=${catalog}: ${prices.length} wallpapers, ₹${Math.min(...prices)}–₹${Math.max(...prices)}`);
    if (live && Math.min(...prices) < 10) add('warn', 'catalog', `LIVE keys with ₹${Math.min(...prices)} prices: real money at test prices (switch CATALOG back after testing)`);
  } catch (err) {
    add('error', 'catalog', `${catalog}.json is not valid JSON: ${err.message}`);
  }
}

const passAmount = env.PASS_AMOUNT_PAISE ? Number(env.PASS_AMOUNT_PAISE) : 9900;
const passPeriod = env.PASS_PERIOD || 'monthly';
const passInterval = env.PASS_INTERVAL ? Number(env.PASS_INTERVAL) : 1;
if (!Number.isInteger(passAmount) || passAmount < 100) add('error', 'pass', `PASS_AMOUNT_PAISE=${env.PASS_AMOUNT_PAISE} must be an integer ≥ 100 (₹1)`);
else if (!['daily', 'weekly', 'monthly', 'yearly'].includes(passPeriod)) add('error', 'pass', `PASS_PERIOD=${passPeriod} must be daily | weekly | monthly | yearly`);
else if (!Number.isInteger(passInterval) || passInterval < 1) add('error', 'pass', `PASS_INTERVAL=${env.PASS_INTERVAL} must be an integer ≥ 1`);
else {
  add('ok', 'pass', `Pass ₹${passAmount / 100} every ${passInterval} ${passPeriod}`);
  if (passPeriod === 'daily' && passInterval < 7) add('warn', 'pass', 'Razorpay requires PASS_INTERVAL ≥ 7 for daily plans');
  if (live && passAmount < 1000) add('warn', 'pass', `LIVE keys with a ₹${passAmount / 100} Pass: real money at test price`);
}
if (env.RAZORPAY_PASS_PLAN_ID && !env.RAZORPAY_PASS_PLAN_ID.startsWith('plan_')) add('error', 'pass', 'RAZORPAY_PASS_PLAN_ID must look like plan_…');
if (live && !env.RAZORPAY_PASS_PLAN_ID) add('info', 'pass', 'RAZORPAY_PASS_PLAN_ID not pinned: a plan is created on first subscribe (then pin the logged id)');
add('info', 'build', 'CATALOG and PASS_* are inlined at build time: rebuild after changing them');
if (!existsSync(join(root, 'dist', 'server', 'entry.mjs'))) add('warn', 'build', 'dist/server/entry.mjs not found: run pnpm build before pnpm start');

// ---- Identity ------------------------------------------------------------------------
const appName = env.APP_NAME || 'digital-shop';
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(appName)) add('error', 'identity', `APP_NAME "${appName}" invalid: letters, digits, . _ - (max 40)`);
else add('ok', 'identity', `APP_NAME=${appName}${env.APP_INSTANCE_ID ? `, APP_INSTANCE_ID=${env.APP_INSTANCE_ID}` : ' (instance id generated per DB)'}`);
if (live && !env.APP_INSTANCE_ID) add('warn', 'identity', 'LIVE keys without APP_INSTANCE_ID: set e.g. APP_INSTANCE_ID=prod (stable across DB restores)');

// ---- URLs ----------------------------------------------------------------------------------
const checkUrl = (name, required) => {
  const v = env[name];
  if (!v) {
    if (required) add('warn', 'urls', `${name} not set: magic links use the request origin and the session cookie may miss Secure behind a proxy`);
    return;
  }
  try {
    const u = new URL(v);
    if (live && u.protocol !== 'https:') add('error', 'urls', `${name}=${v}: LIVE mode needs https`);
    else add('ok', 'urls', `${name}=${u.origin}`);
  } catch {
    add('error', 'urls', `${name}="${v}" is not a valid URL`);
  }
};
checkUrl('SITE_URL', live);
checkUrl('RAZORPAY_WEBHOOK_URL', false);
if (env.PUBLIC_API_BASE_URL) add('info', 'urls', 'PUBLIC_API_BASE_URL is set: the Pass (cookie login) needs page and API on the same site');

// ---- Storage ---------------------------------------------------------------------------------
const dataDir = resolve(root, env.DATA_DIR || './data');
try {
  // The app creates DATA_DIR recursively, so check the nearest directory that exists.
  let target = dataDir;
  while (!existsSync(target) && dirname(target) !== target) target = dirname(target);
  if (existsSync(dataDir) && !statSync(dataDir).isDirectory()) throw new Error('not a directory');
  accessSync(target, constants.W_OK);
  add('ok', 'storage', `DATA_DIR ${dataDir} ${existsSync(dataDir) ? 'is writable' : '(will be created)'}`);
} catch (err) {
  add('error', 'storage', `DATA_DIR ${dataDir} is not writable (${err.message})`);
}

// ---- Online (optional) ------------------------------------------------------------------------
if (opt.online) {
  if (missing.apiKeys.length) {
    add('error', 'online', 'skipped: API keys missing');
  } else {
    const { default: Razorpay } = await import('razorpay');
    const rzp = new Razorpay({ key_id: env.RAZORPAY_KEY_ID, key_secret: env.RAZORPAY_KEY_SECRET });
    try {
      await rzp.payments.all({ count: 1 });
      add('ok', 'online', `keys authenticate with Razorpay (${mode} mode)`);
    } catch (err) {
      add('error', 'online', err?.statusCode === 401 ? 'Razorpay rejected the keys (401): wrong id/secret pair or wrong mode' : `Razorpay call failed: ${err?.error?.description ?? err?.message ?? err}`);
    }
    if (env.RAZORPAY_PASS_PLAN_ID) {
      try {
        const plan = await rzp.plans.fetch(env.RAZORPAY_PASS_PLAN_ID);
        const same = Number(plan.item.amount) === passAmount && plan.period === passPeriod && plan.interval === passInterval;
        add(same ? 'ok' : 'warn', 'online', `RAZORPAY_PASS_PLAN_ID ${plan.id}: ₹${plan.item.amount / 100} every ${plan.interval} ${plan.period}${same ? '' : ' ≠ PASS_* (customers pay the PLAN price)'}`);
      } catch (err) {
        add('error', 'online', `RAZORPAY_PASS_PLAN_ID not found in this ${mode} account (${err?.error?.description ?? err?.statusCode})`);
      }
    }
    add('info', 'online', 'webhook registration: run pnpm webhooks');
  }
}

// ---- Report -----------------------------------------------------------------------------------
const errors = results.filter((r) => r.level === 'error').length;
const warnings = results.filter((r) => r.level === 'warn').length;
if (opt.json) {
  console.log(JSON.stringify({ ok: errors === 0, mode, errors, warnings, results }, null, 2));
} else {
  const icon = { ok: '✔', info: '·', warn: '⚠', error: '✖' };
  console.log(`\nEnvironment check · ${mode} mode${opt.online ? ' · online' : ''}\n`);
  let area = '';
  for (const r of results) {
    if (r.area !== area) console.log(`${(area = r.area)}`);
    console.log(`  ${icon[r.level]} ${r.message}`);
  }
  console.log(`\n${errors ? '✖' : '✔'} ${errors} error(s), ${warnings} warning(s)${errors ? ' · pnpm start would fail or misbehave' : ''}`);
}
process.exit(errors ? 1 : 0);
