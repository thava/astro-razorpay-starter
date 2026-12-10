// GET /api/download/:id?token=...
// Serves the full-resolution wallpaper. Requires a valid download token
// for this product (from /api/verify-payment).
import type { APIRoute } from 'astro';

export const prerender = false; // runs on the Node server
import { findWallpaper } from '../../../lib/products';
import { readDownloadToken } from '../../../lib/razorpay';
import { renderWallpaperSvg } from '../../../lib/wallpaper-svg';

export const GET: APIRoute = ({ params, url }) => {
  const product = findWallpaper(params.id);
  const grant = readDownloadToken(url.searchParams.get('token') ?? '');

  if (!product) return new Response('Not found', { status: 404 });
  if (!grant || grant.productId !== product.id) {
    return new Response('Invalid or expired download link.', { status: 403 });
  }

  return new Response(renderWallpaperSvg(product, { preview: false }), {
    headers: {
      'Content-Type': 'image/svg+xml',
      'Content-Disposition': `attachment; filename="${product.id}-3840x2160.svg"`,
      'Cache-Control': 'private, no-store',
    },
  });
};
