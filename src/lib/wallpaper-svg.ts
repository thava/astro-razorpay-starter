import type { Wallpaper } from './products';

// Renders a wallpaper as an SVG string.
//   preview: small, watermarked; shown in the gallery to everyone
//   full:    3840x2160, no watermark; served only with a valid download token

export function renderWallpaperSvg(w: Wallpaper, opts: { preview: boolean }): string {
  const [W, H] = opts.preview ? [640, 360] : [3840, 2160];
  const [c1, c2, c3] = w.colors;
  const s = W / 640; // scale factor so shapes look the same at any size

  const bg = `
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/>
      </linearGradient>
      <radialGradient id="glow"><stop offset="0" stop-color="${c3}" stop-opacity=".9"/><stop offset="1" stop-color="${c3}" stop-opacity="0"/></radialGradient>
    </defs>
    <rect width="${W}" height="${H}" fill="url(#bg)"/>`;

  let art = '';
  switch (w.style) {
    case 'waves':
      for (let i = 0; i < 5; i++) {
        const y = (160 + i * 45) * s;
        art += `<path d="M0 ${y} C ${160 * s} ${y - 60 * s}, ${320 * s} ${y + 60 * s}, ${W} ${y - 20 * s} V ${H} H 0 Z"
          fill="${c3}" fill-opacity="${0.12 + i * 0.08}"/>`;
      }
      break;
    case 'orbs':
      [[120, 90, 110], [470, 120, 80], [330, 270, 140], [560, 300, 60]].forEach(([x, y, r]) => {
        art += `<circle cx="${x * s}" cy="${y * s}" r="${r * s}" fill="url(#glow)"/>`;
      });
      break;
    case 'peaks':
      art += `<circle cx="${470 * s}" cy="${110 * s}" r="${46 * s}" fill="${c3}" fill-opacity=".85"/>`;
      [[0.35, 150], [0.55, 210], [0.8, 260]].forEach(([op, base]) => {
        const b = base * s;
        art += `<path d="M0 ${H} L0 ${b + 40 * s} L${140 * s} ${b - 60 * s} L${260 * s} ${b + 20 * s} L${400 * s} ${b - 90 * s} L${540 * s} ${b + 10 * s} L${W} ${b - 30 * s} L${W} ${H} Z"
          fill="#0b1026" fill-opacity="${op}"/>`;
      });
      break;
    case 'grid': {
      const hy = 210 * s;
      art += `<circle cx="${W / 2}" cy="${hy}" r="${110 * s}" fill="${c2}" fill-opacity=".85"/>`;
      art += `<rect y="${hy}" width="${W}" height="${H - hy}" fill="${c1}"/>`;
      for (let i = 0; i <= 16; i++) {
        const x = (i / 16) * W;
        art += `<line x1="${W / 2 + (x - W / 2) * 0.15}" y1="${hy}" x2="${(x - W / 2) * 3 + W / 2}" y2="${H}" stroke="${c3}" stroke-opacity=".6" stroke-width="${1.2 * s}"/>`;
      }
      for (let i = 1; i <= 8; i++) {
        const y = hy + (H - hy) * (i / 8) ** 2;
        art += `<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="${c3}" stroke-opacity=".6" stroke-width="${1.2 * s}"/>`;
      }
      break;
    }
  }

  const watermark = opts.preview
    ? `<text x="50%" y="52%" text-anchor="middle" font-family="sans-serif" font-size="44" font-weight="700"
         fill="#fff" fill-opacity=".28" transform="rotate(-12 ${W / 2} ${H / 2})">PREVIEW</text>`
    : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${bg}${art}${watermark}</svg>`;
}
