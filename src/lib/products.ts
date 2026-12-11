// Catalogue of curated wallpapers, loaded from src/catalog/<CATALOG>.json.
//
//   src/catalog/default.json     normal prices
//   src/catalog/live-test.json   ₹1–₹3, for testing live payments
//   CATALOG=live-test            selects a file (public env: inlined at BUILD time, so the
//                                prerendered gallery and the server always agree)
//
// Prices live ONLY on the server side: the browser sends a product id and the
// server decides the amount. Never trust an amount from the client.
import { CATALOG } from 'astro:env/server';

export interface Wallpaper {
  id: string;
  title: string;
  description: string;
  pricePaise: number; // Razorpay amounts are in the smallest unit (paise)
  // Art is generated as SVG from these parameters (see wallpaper-svg.ts),
  // so the repo ships no binary images.
  colors: [string, string, string];
  style: 'waves' | 'orbs' | 'peaks' | 'grid';
}

// JSON shape: price in rupees for readability ("price": 1.5 → 150 paise).
export interface CatalogFile {
  currency?: string;
  wallpapers: (Omit<Wallpaper, 'pricePaise'> & { price: number })[];
}

// Every catalogue file is bundled at build time; CATALOG picks one.
const files = import.meta.glob<CatalogFile>('../catalog/*.json', { eager: true, import: 'default' });

const STYLES = ['waves', 'orbs', 'peaks', 'grid'];

function loadCatalog(name: string): Wallpaper[] {
  const file = files[`../catalog/${name}.json`];
  if (!file) {
    const available = Object.keys(files).map((k) => k.replace(/^.*\/(.*)\.json$/, '$1'));
    throw new Error(`CATALOG "${name}" not found. Available: ${available.join(', ')}`);
  }
  return validateCatalog(name, file);
}

/** Validates a catalogue file and converts rupee prices to paise. Throws with a precise message. */
export function validateCatalog(name: string, file: CatalogFile): Wallpaper[] {
  if (file.currency && file.currency !== 'INR') throw new Error(`catalog ${name}: only INR is supported`);
  const seen = new Set<string>();
  return file.wallpapers.map((w, i) => {
    const where = `catalog ${name} wallpapers[${i}] (${w.id ?? '?'})`;
    if (!/^[a-z0-9-]{1,40}$/.test(w.id ?? '')) throw new Error(`${where}: id must be lowercase letters, digits, '-'`);
    if (seen.has(w.id)) throw new Error(`${where}: duplicate id`);
    seen.add(w.id);
    const pricePaise = Math.round(Number(w.price) * 100);
    if (!Number.isFinite(pricePaise) || pricePaise < 100) throw new Error(`${where}: price must be at least 1 (INR); Razorpay's minimum`);
    if (Math.abs(pricePaise - Number(w.price) * 100) > 1e-6) throw new Error(`${where}: price has more than 2 decimals`);
    if (!STYLES.includes(w.style)) throw new Error(`${where}: style must be one of ${STYLES.join(', ')}`);
    if (!Array.isArray(w.colors) || w.colors.length !== 3 || !w.colors.every((c) => /^#[0-9a-f]{6}$/i.test(c))) {
      throw new Error(`${where}: colors must be 3 hex colours like #12abef`);
    }
    if (!w.title || !w.description) throw new Error(`${where}: title and description are required`);
    return { id: w.id, title: w.title, description: w.description, pricePaise, colors: w.colors, style: w.style };
  });
}

export const catalogName = CATALOG;
export const wallpapers: Wallpaper[] = loadCatalog(CATALOG);

export function findWallpaper(id: unknown): Wallpaper | undefined {
  return typeof id === 'string' ? wallpapers.find((w) => w.id === id) : undefined;
}

// ₹49 for whole rupees, ₹1.50 otherwise.
export function formatINR(paise: number): string {
  const whole = paise % 100 === 0;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(paise / 100);
}
