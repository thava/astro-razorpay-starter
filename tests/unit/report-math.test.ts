// Settlement report maths (scripts/lib/report-math.ts).
import { describe, expect, it } from 'vitest';
import { addDays, gstSummary, istDate, istDayStart, itemNet, rupees, toCsv } from '../../scripts/lib/report-math.ts';

describe('IST dates', () => {
  it('a UTC evening is the next IST day', () => {
    expect(istDate(Date.parse('2026-12-10T19:00:00Z') / 1000)).toBe('2026-12-11'); // 00:30 IST
    expect(istDate(Date.parse('2026-12-10T18:00:00Z') / 1000)).toBe('2026-12-10'); // 23:30 IST
  });
  it('istDayStart is midnight IST', () => {
    expect(new Date(istDayStart('2026-12-11') * 1000).toISOString()).toBe('2026-12-10T18:30:00.000Z');
  });
  it('addDays crosses months and years', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});

describe('money', () => {
  it('itemNet = credit − debit − fee (fee includes GST)', () => {
    expect(itemNet({ credit: 9900, debit: 0, fee: 234 })).toBe(9666);
    expect(itemNet({ credit: 0, debit: 4900, fee: 0 })).toBe(-4900); // refund
  });
  it('rupees', () => expect(rupees(29203)).toBe('292.03'));
});

describe('gstSummary', () => {
  const dec = (day: number) => Date.parse(`2026-12-${String(day).padStart(2, '0')}T06:00:00Z`) / 1000;
  const payments = [
    { created_at: dec(2), amount: 9900, fee: 234, tax: 36 },
    { created_at: dec(20), amount: 100, fee: 3, tax: 0 },
    { created_at: Date.parse('2027-01-03T06:00:00Z') / 1000, amount: 4900, fee: 116, tax: 18 },
  ];
  const refunds = [{ settled_at: dec(21), fee: 10, tax: 2 }];

  it('groups payments by capture month and others by settlement month', () => {
    const [d, j] = gstSummary(payments, refunds, '2026-12-01', '2027-01-31');
    expect(d).toMatchObject({ month_ist: '2026-12', payments: 2, gross_paise: 10000, payment_fee_paise: 237, payment_tax_paise: 36, other_items: 1, total_fee_paise: 247, total_tax_paise: 38, base_fee_paise: 209, total_tax_inr: '0.38' });
    expect(j).toMatchObject({ month_ist: '2027-01', payments: 1, total_tax_paise: 18 });
  });
  it('flags months the range covers only partly', () => {
    const rows = gstSummary(payments, refunds, '2026-12-01', '2027-01-15');
    expect(rows.map((r) => r.partial_month)).toEqual([false, true]);
  });
});

describe('toCsv', () => {
  it('keeps the column order and escapes commas, quotes and newlines', () => {
    expect(toCsv([{ b: 'x,y', a: 'say "hi"', c: null }], ['a', 'b', 'c'])).toBe('a,b,c\n"say ""hi""","x,y",\n');
  });
  it('writes the header for empty reports', () => expect(toCsv([], ['a', 'b'])).toBe('a,b\n'));
});
