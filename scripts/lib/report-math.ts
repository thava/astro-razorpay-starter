// Pure helpers for the settlement report (scripts/settlements.ts), kept separate so they can be
// unit-tested (tests/unit/report-math.test.ts). No I/O, no Razorpay calls.

export const IST_OFFSET_MS = 5.5 * 3600 * 1000;

/** Unix seconds → IST calendar day (YYYY-MM-DD). Bank statements are in IST. */
export const istDate = (unix: number) => new Date(unix * 1000 + IST_OFFSET_MS).toISOString().slice(0, 10);
/** Unix seconds → ISO-8601 UTC, '' for null. */
export const isoUtc = (unix: number | null | undefined) => (unix ? new Date(unix * 1000).toISOString() : '');
/** IST day → unix seconds at 00:00 IST. */
export const istDayStart = (day: string) => Math.floor((Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS) / 1000);
/** Calendar arithmetic on YYYY-MM-DD. */
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** Paise → "123.45". */
export const rupees = (paise: number) => (paise / 100).toFixed(2);

/** What one settlement line adds to the bank deposit. Razorpay's fee already includes GST (tax). */
export const itemNet = (i: { credit: number; debit: number; fee: number }) => i.credit - i.debit - i.fee;

export interface GstPayment {
  created_at: number;
  amount: number;
  fee: number | null;
  tax: number | null;
}
export interface GstOtherItem {
  settled_at: number;
  fee: number;
  tax: number;
}

/**
 * Razorpay fee + GST per IST month.
 * Payments are grouped by CAPTURE month (Razorpay charges the fee at capture, settled or not);
 * other settled entities (refunds, adjustments) by settlement month.
 * partial_month: the [fromDay, toDay] range doesn't cover the whole month.
 */
export function gstSummary(payments: GstPayment[], otherItems: GstOtherItem[], fromDay: string, toDay: string, simulated = false) {
  const monthOf = (unix: number) => istDate(unix).slice(0, 7);
  const months = new Map<string, { payments: number; gross: number; fee: number; tax: number; others: number; otherFee: number; otherTax: number }>();
  const row = (m: string) => {
    let r = months.get(m);
    if (!r) months.set(m, (r = { payments: 0, gross: 0, fee: 0, tax: 0, others: 0, otherFee: 0, otherTax: 0 }));
    return r;
  };
  for (const p of payments) {
    const r = row(monthOf(p.created_at));
    r.payments++;
    r.gross += p.amount;
    r.fee += p.fee ?? 0;
    r.tax += p.tax ?? 0;
  }
  for (const i of otherItems) {
    const r = row(monthOf(i.settled_at));
    r.others++;
    r.otherFee += i.fee;
    r.otherTax += i.tax;
  }
  return [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, r]) => {
      const monthStart = `${month}-01`;
      const monthEnd = addDays(addDays(monthStart, 32).slice(0, 7) + '-01', -1);
      const fee = r.fee + r.otherFee;
      const tax = r.tax + r.otherTax;
      return {
        month_ist: month,
        partial_month: fromDay > monthStart || toDay < monthEnd,
        payments: r.payments,
        gross_paise: r.gross,
        payment_fee_paise: r.fee,
        payment_tax_paise: r.tax,
        other_items: r.others,
        other_fee_paise: r.otherFee,
        other_tax_paise: r.otherTax,
        total_fee_paise: fee, // incl. GST
        total_tax_paise: tax, // GST charged by Razorpay → input credit if claimable
        base_fee_paise: fee - tax, // gateway charges expense
        total_tax_inr: rupees(tax),
        base_fee_inr: rupees(fee - tax),
        simulated,
      };
    });
}

/** RFC 4180-style CSV with a fixed column order. */
export function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  const cols = columns ?? Object.keys(rows[0] ?? {});
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}
