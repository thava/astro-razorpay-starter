// Catalogue validation and price formatting (src/lib/products.ts, src/catalog/*.json).
import { describe, expect, it } from 'vitest';
import { formatINR, validateCatalog, type CatalogFile } from '../../src/lib/products';
import defaultCatalog from '../../src/catalog/default.json';
import liveTestCatalog from '../../src/catalog/live-test.json';

const one = (over: Record<string, unknown> = {}): CatalogFile =>
  ({ wallpapers: [{ id: 'a-1', title: 'A', description: 'd', price: 1, style: 'waves', colors: ['#000000', '#111111', '#222222'], ...over }] }) as CatalogFile;

describe('shipped catalogues', () => {
  it.each([
    ['default', defaultCatalog],
    ['live-test', liveTestCatalog],
  ])('%s is valid', (name, file) => {
    expect(validateCatalog(name, file as unknown as CatalogFile).length).toBeGreaterThan(0);
  });
  it('use the same product ids (purchases and tokens refer to them)', () => {
    const ids = (f: unknown) => (f as CatalogFile).wallpapers.map((w) => w.id).sort();
    expect(ids(liveTestCatalog)).toEqual(ids(defaultCatalog));
  });
});

describe('validateCatalog', () => {
  it('converts rupees to paise', () => {
    expect(validateCatalog('t', one({ price: 1.5 }))[0].pricePaise).toBe(150);
    expect(validateCatalog('t', one({ price: 199 }))[0].pricePaise).toBe(19900);
  });
  it.each([
    [{ price: 0.5 }, /at least 1/],
    [{ price: 1.234 }, /more than 2 decimals/],
    [{ id: 'Bad Id' }, /id must be/],
    [{ style: 'stripes' }, /style must be/],
    [{ colors: ['#000'] }, /3 hex colours/],
    [{ title: '' }, /title and description/],
  ])('rejects %j', (over, msg) => {
    expect(() => validateCatalog('t', one(over))).toThrow(msg);
  });
  it('rejects duplicate ids and non-INR catalogues', () => {
    const dup = { wallpapers: [...one().wallpapers, ...one().wallpapers] } as CatalogFile;
    expect(() => validateCatalog('t', dup)).toThrow(/duplicate id/);
    expect(() => validateCatalog('t', { ...one(), currency: 'USD' })).toThrow(/only INR/);
  });
});

describe('formatINR', () => {
  it('shows decimals only when needed', () => {
    expect(formatINR(4900)).toBe('₹49');
    expect(formatINR(150)).toBe('₹1.50');
  });
});
