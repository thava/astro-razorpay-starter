// Catalogue of curated wallpapers.
// Prices live ONLY on the server: the browser sends a product id,
// and the server decides the amount. Never trust an amount from the client.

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

export const wallpapers: Wallpaper[] = [
  {
    id: 'monsoon-dusk',
    title: 'Monsoon Dusk',
    description: 'Layered waves in deep teal and violet.',
    pricePaise: 4900,
    colors: ['#0f2027', '#2c5364', '#a18cd1'],
    style: 'waves',
  },
  {
    id: 'saffron-orbs',
    title: 'Saffron Orbs',
    description: 'Soft glowing orbs on a warm saffron gradient.',
    pricePaise: 9900,
    colors: ['#ff9933', '#ff5e62', '#fff1c1'],
    style: 'orbs',
  },
  {
    id: 'himalayan-peaks',
    title: 'Himalayan Peaks',
    description: 'Minimal mountain ridges at first light.',
    pricePaise: 14900,
    colors: ['#1e3c72', '#2a5298', '#f8cdda'],
    style: 'peaks',
  },
  {
    id: 'neon-grid',
    title: 'Neon Grid',
    description: 'Retro synthwave horizon with a glowing grid.',
    pricePaise: 19900,
    colors: ['#12002b', '#ff2fd2', '#00e5ff'],
    style: 'grid',
  },
];

export function findWallpaper(id: unknown): Wallpaper | undefined {
  return typeof id === 'string' ? wallpapers.find((w) => w.id === id) : undefined;
}

export function formatINR(paise: number): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(
    paise / 100,
  );
}
