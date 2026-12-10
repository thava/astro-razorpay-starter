// Runs only for on-demand routes (the Node server). Prerendered pages never reach it.
// Adds CORS for /api/* when the static client is hosted on a different origin.
import { defineMiddleware } from 'astro:middleware';
import { ALLOWED_ORIGINS } from 'astro:env/server';

const allowed = new Set(
  ALLOWED_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean),
);

export const onRequest = defineMiddleware(async ({ request, url }, next) => {
  if (!url.pathname.startsWith('/api/')) return next();

  const origin = request.headers.get('Origin');
  const cors: Record<string, string> =
    origin && allowed.has(origin)
      ? {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '600',
          Vary: 'Origin',
        }
      : {};

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  const res = await next();
  for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
  return res;
});
