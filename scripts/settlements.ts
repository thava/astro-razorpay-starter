#!/usr/bin/env node
// Settlement reports for reconciliation (read-only: never changes anything on Razorpay or in the DB).
//
//   pnpm settlements                                  last 7 days → reports/<from>_<to>/ (json + csv)
//   pnpm settlements --from 2026-12-01 --to 2026-12-10
//   pnpm settlements --simulate                       test mode: synthetic settlement from captured payments
//
// Lifecycle of every payment, as reported here:
//   1. captured   payment confirmed (checkout verify / webhook)        ← this app
//   2. settled    included in a Razorpay settlement with a bank UTR     ← this report
//   3. received   the UTR appears on the bank statement                 ← admin / ERP (out of scope)
//
// Run `pnpm settlements --help` for all options. Node >= 22.18 (built-in TypeScript type stripping).

import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import Razorpay from 'razorpay';

const SCHEMA = 'backdrop.settlement-report/v1';
const IST_OFFSET_MS = 5.5 * 3600 * 1000;

const HELP = `Usage: pnpm settlements [options]

Builds reconciliation reports from Razorpay settlements. READ-ONLY.

Options:
  --from <YYYY-MM-DD>   First day (IST) of captured payments / settlements. Default: 7 days ago.
  --to <YYYY-MM-DD>     Last day (IST), inclusive. Default: today.
  --out <dir>           Output directory. Default: reports/<from>_<to>
  --format <f>          json | csv | both (default both)
  --simulate            Test mode only: treat captured payments in the range as one synthetic
                        settlement (ids setl_SIM…, utr SIMULATED) to exercise ERP imports.
  --no-enrich           Don't call Razorpay to classify payments missing from the local DB.
  --db <path>           SQLite file for enrichment. Default: $DATA_DIR/backdrop.db
  -h, --help            Show this help.

Outputs (in --out):
  summary.json             totals, per-settlement checks, warnings
  settlements.csv|json     one row per settlement (what the bank receives, with UTR)
  settlement_items.csv     one row per settled payment/refund/adjustment, linked to local records
  in_transit.csv           captured payments not settled yet (expected in a later deposit)
  gst_summary.csv          Razorpay fee and GST per month (to cross-check Razorpay's GST tax invoice)
  report.json              everything above in one document (schema ${SCHEMA})`;

const { values: opt } = parseArgs({
  options: {
    from: { type: 'string' },
    to: { type: 'string' },
    out: { type: 'string' },
    format: { type: 'string', default: 'both' },
    simulate: { type: 'boolean', default: false },
    'no-enrich': { type: 'boolean', default: false },
    db: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
if (opt.help) {
  console.log(HELP);
  process.exit(0);
}

// ---- Dates (IST days, because bank statements are in IST) --------------------------------

const istDate = (unix: number) => new Date(unix * 1000 + IST_OFFSET_MS).toISOString().slice(0, 10);
const isoUtc = (unix: number | null | undefined) => (unix ? new Date(unix * 1000).toISOString() : '');
const istDayStart = (day: string) => Math.floor((Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS) / 1000);
const todayIst = istDate(Math.floor(Date.now() / 1000));
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

const fromDay = opt.from ?? addDays(todayIst, -7);
const toDay = opt.to ?? todayIst;
for (const [k, v] of [['--from', fromDay], ['--to', toDay]] as const) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) {
    console.error(`${k} must be YYYY-MM-DD, got ${v}`);
    process.exit(2);
  }
}
const fromTs = istDayStart(fromDay);
const toTs = istDayStart(addDays(toDay, 1)) - 1; // inclusive end of day
if (!['json', 'csv', 'both'].includes(opt.format!)) {
  console.error('--format must be json, csv or both');
  process.exit(2);
}

// ---- Razorpay ----------------------------------------------------------------------------

const keyId = process.env.RAZORPAY_KEY_ID ?? '';
const keySecret = process.env.RAZORPAY_KEY_SECRET ?? '';
if (!keyId || !keySecret) {
  console.error('RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET missing (expected in .env)');
  process.exit(1);
}
const mode = keyId.startsWith('rzp_live_') ? 'live' : 'test';
if (opt.simulate && mode === 'live') {
  console.error('--simulate is only allowed with test keys');
  process.exit(2);
}
const rzp = new Razorpay({ key_id: keyId, key_secret: keySecret });

// Fetch every page of a list endpoint.
async function fetchAll<T>(call: (p: { count: number; skip: number }) => Promise<{ items?: T[] }>, pageSize = 100): Promise<T[]> {
  const out: T[] = [];
  for (let skip = 0; ; skip += pageSize) {
    const page = (await call({ count: pageSize, skip })).items ?? [];
    out.push(...page);
    if (page.length < pageSize) return out;
  }
}

interface Payment {
  id: string;
  status: string;
  amount: number;
  currency: string;
  fee: number | null; // total fee INCLUDING tax (paise)
  tax: number | null; // GST part of fee
  order_id: string | null;
  invoice_id: string | null;
  method: string;
  email?: string;
  created_at: number;
}

interface ReconItem {
  entity_id: string; // pay_… / rfnd_… / adj_…
  type: string; // payment | refund | adjustment | transfer | ...
  credit: number;
  debit: number;
  amount: number | string;
  currency: string;
  fee: number;
  tax: number;
  settled_at: number;
  settlement_id: string;
  settlement_utr: string;
  order_id: string | null;
  order_receipt?: string | null;
  payment_id?: string | null; // for refunds
  method?: string;
  created_at: number;
}

interface SettlementMeta {
  id: string;
  status: string;
  amount: number; // net amount sent to the bank
  fees: number | null;
  tax: number | null;
  utr: string | null;
  created_at: number;
}

const warnings: string[] = [];
const warn = (m: string) => (warnings.push(m), console.warn(`⚠ ${m}`));

console.log(`Range ${fromDay} … ${toDay} (IST) · ${mode} mode${opt.simulate ? ' · SIMULATED settlement' : ''}`);

// 1. Captured payments in the range (stage 1)
const payments = (await fetchAll<Payment>((p) => rzp.payments.all({ from: fromTs, to: toTs, ...p }) as never)).filter(
  (p) => p.status === 'captured' || p.status === 'refunded',
);
console.log(`· ${payments.length} captured payment(s) in range`);

// 2. Settlement line items (stage 2). The recon API is queried per settlement MONTH, from the
//    first month of the range up to today, because payments settle a few days after capture.
let items: ReconItem[] = [];
let settlementsMeta: SettlementMeta[] = [];
if (opt.simulate) {
  const simId = `setl_SIM${toDay.replaceAll('-', '')}`;
  const now = Math.floor(Date.now() / 1000);
  items = payments
    .filter((p) => p.status === 'captured')
    .map((p) => ({
      entity_id: p.id, type: 'payment', credit: p.amount, debit: 0, amount: p.amount, currency: p.currency,
      fee: p.fee ?? 0, tax: p.tax ?? 0, settled_at: now, settlement_id: simId, settlement_utr: 'SIMULATED',
      order_id: p.order_id, order_receipt: null, method: p.method, created_at: p.created_at,
    }));
  const net = items.reduce((s, i) => s + i.credit - i.debit - i.fee, 0);
  settlementsMeta = [{ id: simId, status: 'processed', amount: net, fees: items.reduce((s, i) => s + i.fee, 0),
    tax: items.reduce((s, i) => s + i.tax, 0), utr: 'SIMULATED', created_at: now }];
} else {
  for (let m = fromDay.slice(0, 7); m <= todayIst.slice(0, 7); m = addDays(`${m}-28`, 7).slice(0, 7)) {
    const [year, month] = m.split('-').map(Number);
    const monthItems = await fetchAll<ReconItem>((p) => rzp.settlements.reports({ year, month, ...p }) as never, 1000);
    items.push(...monthItems.filter((i) => i.settled_at >= fromTs));
  }
  settlementsMeta = await fetchAll<SettlementMeta>((p) => rzp.settlements.all({ from: fromTs, to: Math.floor(Date.now() / 1000), ...p }) as never);
  if (mode === 'test' && !items.length) {
    console.log('· test mode: Razorpay does not settle test payments. Use --simulate to generate a sample settlement.');
  }
}
console.log(`· ${items.length} settlement line item(s) in ${new Set(items.map((i) => i.settlement_id)).size} settlement(s)`);

// ---- Local enrichment (read-only) -----------------------------------------------------------

interface Local {
  kind: 'one_time' | 'subscription' | 'unknown';
  owner: 'ours' | 'other_instance' | 'other_app' | 'legacy' | ''; // from notes.app + notes.instance (see lib/instance.ts)
  app: string; // notes.app: which app/website the payment belongs to (split deposits per app)
  product_id: string;
  subscription_id: string;
  invoice_id: string;
  user_id: string;
  email: string;
  recorded_locally: boolean;
}

const dbPath = resolve(opt.db ?? join(process.env.DATA_DIR || './data', 'backdrop.db'));
const db = existsSync(dbPath) ? new DatabaseSync(dbPath, { readOnly: true }) : null;
const hasTable = (t: string) => !!db?.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
const qPurchase = hasTable('purchases') ? db!.prepare('SELECT * FROM purchases WHERE payment_id = ? OR order_id = ?') : null;
const instanceId = process.env.APP_INSTANCE_ID ||
  ((hasTable('meta') ? db!.prepare("SELECT value FROM meta WHERE key = 'instance_id'").get() : undefined) as { value: string } | undefined)?.value || '';
const appName = process.env.APP_NAME || 'backdrop';
// Same rules as src/lib/instance.ts ownershipOf()
const ownerOf = (notes: unknown): Local['owner'] => {
  const n = (Array.isArray(notes) ? {} : (notes ?? {})) as Record<string, unknown>;
  if (n.instance || n.app) {
    if (n.app !== appName) return n.instance || n.app !== 'backdrop' ? 'other_app' : 'legacy';
    return n.instance === instanceId ? 'ours' : n.instance ? 'other_instance' : 'legacy';
  }
  return n.productId || n.userId ? 'legacy' : 'other_app';
};
const appOf = (notes: unknown): string =>
  String(((Array.isArray(notes) ? {} : (notes ?? {})) as Record<string, unknown>).app ?? '');
const qCharge = hasTable('subscription_charges') ? db!.prepare('SELECT * FROM subscription_charges WHERE payment_id = ?') : null;
if (!db) warn(`No local database at ${dbPath}: rows are not linked to purchases/charges`);

const paymentById = new Map(payments.map((p) => [p.id, p]));
const enrichCache = new Map<string, Local>();

async function enrich(paymentId: string, orderId: string | null): Promise<Local> {
  const cached = enrichCache.get(paymentId);
  if (cached) return cached;
  const empty: Local = { kind: 'unknown', owner: '', app: '', product_id: '', subscription_id: '', invoice_id: '', user_id: '', email: '', recorded_locally: false };
  let result = empty;

  const pu = qPurchase?.get(paymentId, orderId ?? '') as Record<string, any> | undefined;
  const ch = qCharge?.get(paymentId) as Record<string, any> | undefined;
  if (pu) {
    result = { ...empty, kind: 'one_time', owner: 'ours', app: appName, product_id: pu.product_id, user_id: pu.user_id ?? '', email: pu.email ?? '', recorded_locally: true };
  } else if (ch) {
    result = { ...empty, kind: 'subscription', owner: 'ours', app: appName, subscription_id: ch.subscription_id, invoice_id: ch.invoice_id ?? '', user_id: ch.user_id ?? '', recorded_locally: true };
  } else if (!opt['no-enrich']) {
    // Not in the local DB: ask Razorpay what it was (and flag it: a webhook/verify was missed).
    try {
      const p = paymentById.get(paymentId) ?? ((await rzp.payments.fetch(paymentId)) as unknown as Payment);
      if (p.invoice_id) {
        const inv = (await rzp.invoices.fetch(p.invoice_id)) as unknown as { subscription_id?: string };
        const sub = inv.subscription_id ? ((await rzp.subscriptions.fetch(inv.subscription_id)) as unknown as { notes?: unknown }) : null;
        result = { ...empty, kind: 'subscription', owner: ownerOf(sub?.notes), app: appOf(sub?.notes), invoice_id: p.invoice_id, subscription_id: inv.subscription_id ?? '', email: p.email ?? '' };
      } else if (p.order_id) {
        const o = (await rzp.orders.fetch(p.order_id)) as unknown as { notes?: Record<string, string> };
        const owner = ownerOf(o.notes);
        const app = appOf(o.notes);
        if (o.notes?.productId) result = { ...empty, kind: 'one_time', owner, app, product_id: o.notes.productId, user_id: o.notes.userId ?? '', email: p.email ?? '' };
        else result = { ...empty, owner, app };
      }
    } catch (err) {
      warn(`${paymentId}: could not classify (${(err as { error?: { description?: string } }).error?.description ?? err})`);
    }
  }
  // Only OUR (or legacy) payments missing locally are a problem; other deployments' are expected.
  if (!result.recorded_locally && result.kind !== 'unknown' && (result.owner === 'ours' || result.owner === 'legacy')) {
    warn(`${paymentId}: ${result.kind} payment not recorded locally (missed verify + webhook?)`);
  }
  enrichCache.set(paymentId, result);
  return result;
}

// ---- Build rows ---------------------------------------------------------------------------

const rupees = (paise: number) => (paise / 100).toFixed(2);
const metaById = new Map(settlementsMeta.map((s) => [s.id, s]));
const settledPaymentIds = new Set(items.filter((i) => i.type === 'payment').map((i) => i.entity_id));

const itemRows: Record<string, any>[] = [];
for (const i of items) {
  const paymentId = i.type === 'payment' ? i.entity_id : (i.payment_id ?? '');
  const local = paymentId ? await enrich(paymentId, i.order_id) : await enrich(i.entity_id, null);
  const net = i.credit - i.debit - i.fee; // fee already includes tax
  itemRows.push({
    settlement_id: i.settlement_id,
    settlement_utr: i.settlement_utr,
    settled_at: isoUtc(i.settled_at),
    settled_date_ist: istDate(i.settled_at),
    type: i.type,
    entity_id: i.entity_id,
    payment_id: paymentId,
    order_id: i.order_id ?? '',
    order_receipt: i.order_receipt ?? '',
    method: i.method ?? '',
    captured_at: isoUtc(paymentById.get(paymentId)?.created_at ?? i.created_at),
    currency: i.currency,
    credit_paise: i.credit,
    debit_paise: i.debit,
    fee_paise: i.fee,
    tax_paise: i.tax,
    base_fee_paise: i.fee - i.tax, // expense; tax_paise is GST input credit when claimable
    net_paise: net,
    net_inr: rupees(net),
    stage: 'settled',
    kind: local.kind,
    owner: local.owner,
    app: local.app,
    product_id: local.product_id,
    subscription_id: local.subscription_id,
    invoice_id: local.invoice_id,
    user_id: local.user_id,
    email: local.email,
    recorded_locally: local.recorded_locally,
    simulated: opt.simulate,
  });
}

// One row per settlement, with a self-check: the net of its items must equal what the bank receives.
const settlementRows = [...new Set(items.map((i) => i.settlement_id))].map((id) => {
  const rows = itemRows.filter((r) => r.settlement_id === id);
  const meta = metaById.get(id);
  const itemsNet = rows.reduce((s, r) => s + r.net_paise, 0);
  const amount = meta?.amount ?? itemsNet;
  const balanced = itemsNet === amount;
  if (!balanced) warn(`${id}: items net ${rupees(itemsNet)} ≠ settlement amount ${rupees(amount)} (adjustments outside the range?)`);
  return {
    settlement_id: id,
    utr: meta?.utr ?? rows[0]?.settlement_utr ?? '',
    status: meta?.status ?? '',
    created_at: isoUtc(meta?.created_at ?? null),
    settled_date_ist: rows[0]?.settled_date_ist ?? '',
    item_count: rows.length,
    payments_count: rows.filter((r) => r.type === 'payment').length,
    refunds_count: rows.filter((r) => r.type === 'refund').length,
    gross_credit_paise: rows.reduce((s, r) => s + r.credit_paise, 0),
    debit_paise: rows.reduce((s, r) => s + r.debit_paise, 0),
    fee_paise: rows.reduce((s, r) => s + r.fee_paise, 0),
    tax_paise: rows.reduce((s, r) => s + r.tax_paise, 0),
    base_fee_paise: rows.reduce((s, r) => s + r.base_fee_paise, 0),
    amount_paise: amount, // what lands in the bank account
    amount_inr: rupees(amount),
    items_net_paise: itemsNet,
    balanced,
    simulated: opt.simulate,
  };
});

// Captured but not settled yet: expected in a later deposit.
const inTransitRows: Record<string, any>[] = [];
for (const p of payments.filter((p) => p.status === 'captured' && !settledPaymentIds.has(p.id))) {
  const local = await enrich(p.id, p.order_id);
  const fee = p.fee ?? 0;
  inTransitRows.push({
    payment_id: p.id,
    order_id: p.order_id ?? '',
    captured_at: isoUtc(p.created_at),
    captured_date_ist: istDate(p.created_at),
    method: p.method,
    currency: p.currency,
    amount_paise: p.amount,
    fee_paise: fee,
    tax_paise: p.tax ?? 0,
    base_fee_paise: fee - (p.tax ?? 0),
    expected_net_paise: p.amount - fee,
    expected_net_inr: rupees(p.amount - fee),
    stage: 'captured',
    kind: local.kind,
    owner: local.owner,
    app: local.app,
    product_id: local.product_id,
    subscription_id: local.subscription_id,
    invoice_id: local.invoice_id,
    user_id: local.user_id,
    email: local.email,
    recorded_locally: local.recorded_locally,
  });
}

// GST summary per month. Razorpay charges its fee when a payment is CAPTURED, so payments are
// grouped by capture month (settled or not); this is what its monthly GST tax invoice covers.
// Fees on other settled entities (refunds, adjustments) are grouped by settlement month.
const monthOf = (unix: number) => istDate(unix).slice(0, 7);
const gstMonths = new Map<string, Record<string, number>>();
const gstRow = (m: string) => {
  let r = gstMonths.get(m);
  if (!r) gstMonths.set(m, (r = { payments: 0, gross_paise: 0, fee_paise: 0, tax_paise: 0, other_items: 0, other_fee_paise: 0, other_tax_paise: 0 }));
  return r;
};
for (const p of payments) {
  const r = gstRow(monthOf(p.created_at));
  r.payments++;
  r.gross_paise += p.amount;
  r.fee_paise += p.fee ?? 0;
  r.tax_paise += p.tax ?? 0;
}
for (const i of items.filter((i) => i.type !== 'payment')) {
  const r = gstRow(monthOf(i.settled_at));
  r.other_items++;
  r.other_fee_paise += i.fee;
  r.other_tax_paise += i.tax;
}
const gstRows = [...gstMonths.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, r]) => {
  const monthStart = `${month}-01`;
  const monthEnd = addDays(addDays(monthStart, 32).slice(0, 7) + '-01', -1);
  const fee = r.fee_paise + r.other_fee_paise;
  const tax = r.tax_paise + r.other_tax_paise;
  return {
    month_ist: month,
    partial_month: fromDay > monthStart || toDay < monthEnd, // range doesn't cover the whole month
    payments: r.payments,
    gross_paise: r.gross_paise,
    payment_fee_paise: r.fee_paise,
    payment_tax_paise: r.tax_paise,
    other_items: r.other_items,
    other_fee_paise: r.other_fee_paise,
    other_tax_paise: r.other_tax_paise,
    total_fee_paise: fee, // incl. GST
    total_tax_paise: tax, // GST charged by Razorpay → input credit if claimable
    base_fee_paise: fee - tax, // gateway charges expense
    total_tax_inr: rupees(tax),
    base_fee_inr: rupees(fee - tax),
    simulated: opt.simulate,
  };
});
for (const g of gstRows) if (g.partial_month) warn(`gst_summary ${g.month_ist}: range covers only part of the month; run whole months to compare with Razorpay's tax invoice`);

const sum = (rows: Record<string, any>[], k: string) => rows.reduce((s, r) => s + Number(r[k] ?? 0), 0);
const summary = {
  schema: SCHEMA,
  generated_at: new Date().toISOString(),
  mode,
  simulated: opt.simulate,
  range_ist: { from: fromDay, to: toDay },
  totals: {
    captured_payments: payments.filter((p) => p.status === 'captured').length,
    captured_gross_paise: sum(payments.filter((p) => p.status === 'captured'), 'amount'),
    settlements: settlementRows.length,
    settled_net_paise: sum(settlementRows, 'amount_paise'),
    settled_fee_paise: sum(settlementRows, 'fee_paise'),
    settled_tax_paise: sum(settlementRows, 'tax_paise'),
    settled_base_fee_paise: sum(settlementRows, 'base_fee_paise'),
    gst_by_month: gstRows.map((g) => ({ month_ist: g.month_ist, total_tax_inr: g.total_tax_inr, base_fee_inr: g.base_fee_inr, partial_month: g.partial_month })),
    in_transit_payments: inTransitRows.length,
    in_transit_expected_net_paise: sum(inTransitRows, 'expected_net_paise'),
    not_recorded_locally: [...itemRows, ...inTransitRows].filter((r) => !r.recorded_locally && r.kind !== 'unknown' && ['ours', 'legacy'].includes(r.owner)).length,
    other_instance_or_app: [...itemRows, ...inTransitRows].filter((r) => r.owner === 'other_instance' || r.owner === 'other_app').length,
    app_name: appName,
    instance_id: instanceId,
    net_by_app: Object.fromEntries(
      [...new Set(itemRows.map((r) => r.app || '(unknown)'))].map((a) => [a, rupees(itemRows.filter((r) => (r.app || '(unknown)') === a).reduce((s, r) => s + r.net_paise, 0))]),
    ),
  },
  settlements: settlementRows.map((s) => ({ settlement_id: s.settlement_id, utr: s.utr, amount_inr: s.amount_inr, balanced: s.balanced })),
  warnings,
};

// ---- Write ------------------------------------------------------------------------------------

const outDir = resolve(opt.out ?? join('reports', `${fromDay}_${toDay}${opt.simulate ? '_simulated' : ''}`));
mkdirSync(outDir, { recursive: true });

function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  const cols = columns ?? Object.keys(rows[0] ?? {});
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}

// Fixed column order, so ERP import mappings stay stable even for empty reports.
const COLS = {
  settlements: ['settlement_id', 'utr', 'status', 'created_at', 'settled_date_ist', 'item_count', 'payments_count', 'refunds_count',
    'gross_credit_paise', 'debit_paise', 'fee_paise', 'tax_paise', 'base_fee_paise', 'amount_paise', 'amount_inr', 'items_net_paise', 'balanced', 'simulated'],
  items: ['settlement_id', 'settlement_utr', 'settled_at', 'settled_date_ist', 'type', 'entity_id', 'payment_id', 'order_id', 'order_receipt',
    'method', 'captured_at', 'currency', 'credit_paise', 'debit_paise', 'fee_paise', 'tax_paise', 'base_fee_paise', 'net_paise', 'net_inr', 'stage', 'kind', 'owner', 'app',
    'product_id', 'subscription_id', 'invoice_id', 'user_id', 'email', 'recorded_locally', 'simulated'],
  inTransit: ['payment_id', 'order_id', 'captured_at', 'captured_date_ist', 'method', 'currency', 'amount_paise', 'fee_paise', 'tax_paise', 'base_fee_paise',
    'expected_net_paise', 'expected_net_inr', 'stage', 'kind', 'owner', 'app', 'product_id', 'subscription_id', 'invoice_id', 'user_id', 'email', 'recorded_locally'],
  gst: ['month_ist', 'partial_month', 'payments', 'gross_paise', 'payment_fee_paise', 'payment_tax_paise', 'other_items',
    'other_fee_paise', 'other_tax_paise', 'total_fee_paise', 'total_tax_paise', 'base_fee_paise', 'total_tax_inr', 'base_fee_inr', 'simulated'],
};

const written: string[] = [];
const write = (name: string, content: string) => (writeFileSync(join(outDir, name), content), written.push(name));
write('summary.json', JSON.stringify(summary, null, 2) + '\n');
if (opt.format !== 'csv') {
  write('settlements.json', JSON.stringify(settlementRows, null, 2) + '\n');
  write('report.json', JSON.stringify({ ...summary, settlements: settlementRows.map((s) => ({ ...s, items: itemRows.filter((r) => r.settlement_id === s.settlement_id) })), in_transit: inTransitRows, gst_summary: gstRows }, null, 2) + '\n');
}
if (opt.format !== 'json') {
  write('settlements.csv', toCsv(settlementRows, COLS.settlements));
  write('settlement_items.csv', toCsv(itemRows, COLS.items));
  write('in_transit.csv', toCsv(inTransitRows, COLS.inTransit));
  write('gst_summary.csv', toCsv(gstRows, COLS.gst));
}

console.log(`\nSettled: ${settlementRows.length} settlement(s), net ₹${rupees(summary.totals.settled_net_paise)} ` +
  `(fees ₹${rupees(summary.totals.settled_fee_paise)}, of which GST ₹${rupees(summary.totals.settled_tax_paise)})`);
for (const s of settlementRows) console.log(`  ${s.settlement_id}  UTR ${s.utr || '—'}  ₹${s.amount_inr}  ${s.payments_count} payment(s)${s.balanced ? '' : '  ⚠ unbalanced'}`);
for (const g of gstRows) console.log(`GST ${g.month_ist}${g.partial_month ? ' (partial)' : ''}: Razorpay GST ₹${g.total_tax_inr} on base fee ₹${g.base_fee_inr}`);
console.log(`In transit: ${inTransitRows.length} payment(s), expected net ₹${rupees(summary.totals.in_transit_expected_net_paise)}`);
console.log(`\nWrote ${outDir}/\n  ${written.join('\n  ')}`);
db?.close();
