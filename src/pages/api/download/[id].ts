import type { APIRoute } from 'astro';

export const prerender = false; // runs on the Node server

// GET /api/download/:id[?token=...]
// Serves the full-resolution wallpaper when EITHER
//   - token is a valid one-time-purchase token for this product, OR
//   - the logged-in user has an active Backdrop Pass.
import { findWallpaper } from '../../../lib/products';
import { readDownloadToken } from '../../../lib/razorpay';
import { getLatestSubscription, isEntitled } from '../../../lib/pass';
import { recordDownload } from '../../../lib/downloads';
import { renderWallpaperSvg } from '../../../lib/wallpaper-svg';

export const GET: APIRoute = ({ params, url, locals }) => {
  const product = findWallpaper(params.id);
  if (!product) return new Response('Not found', { status: 404 });

  const grant = readDownloadToken(url.searchParams.get('token') ?? '');
  const viaPurchase = grant?.productId === product.id;
  const sub = locals.user ? getLatestSubscription(locals.user.id) : null;
  const viaPass = !!sub && isEntitled(sub);

  if (!viaPurchase && !viaPass) {
    return new Response('Invalid or expired download link.', { status: 403 });
  }

  // Log it (no Razorpay call, no charge). A valid purchase token wins over the Pass,
  // so a buyer who later subscribes still shows the download as 'purchase'.
  recordDownload({
    productId: product.id,
    userId: locals.user?.id ?? null,
    via: viaPurchase ? 'purchase' : 'pass',
    ref: viaPurchase ? grant!.orderId : sub!.id,
    listPrice: product.pricePaise,
  });

  return new Response(renderWallpaperSvg(product, { preview: false }), {
    headers: {
      'Content-Type': 'image/svg+xml',
      'Content-Disposition': `attachment; filename="${product.id}-3840x2160.svg"`,
      'Cache-Control': 'private, no-store',
    },
  });
};
