// POST /api/auth/request-link   { email, next? }  ->  { ok, devLink? }
// Creates a single-use magic link and "emails" it (see lib/mailer.ts).
import type { APIRoute } from 'astro';
import { SITE_URL } from 'astro:env/server';
import { normalizeEmail, requestLogin, safeNext } from '../../../lib/auth';
import { sendMagicLink } from '../../../lib/mailer';
import { json } from '../../../lib/razorpay';

export const prerender = false;

export const POST: APIRoute = async ({ request, url }) => {
  const body = await request.json().catch(() => null);
  const email = normalizeEmail(body?.email);
  if (!email) return json({ error: 'Enter a valid email address.' }, 400);

  const token = requestLogin(email, safeNext(body?.next));
  const link = `${SITE_URL || url.origin}/api/auth/callback?token=${token}`;
  await sendMagicLink(email, link);

  // Dev convenience: no mail server needed. Never returned in production builds.
  return json({ ok: true, ...(import.meta.env.DEV ? { devLink: link } : {}) });
};
