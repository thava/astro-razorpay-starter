// /preview/:id.svg: small watermarked preview.
// Prerendered at build time into dist/client/preview/*.svg (plain static files).
import type { APIRoute, GetStaticPaths } from 'astro';
import { wallpapers, type Wallpaper } from '../../lib/products';
import { renderWallpaperSvg } from '../../lib/wallpaper-svg';

export const getStaticPaths = (() => wallpapers.map((w) => ({ params: { id: w.id }, props: { w } }))) satisfies GetStaticPaths;

export const GET: APIRoute<{ w: Wallpaper }> = ({ props }) =>
  new Response(renderWallpaperSvg(props.w, { preview: true }), {
    headers: { 'Content-Type': 'image/svg+xml' },
  });
