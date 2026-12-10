// GET /api/auth/callback?token=...  ->  sets the session cookie, redirects to `next`
import type { APIRoute } from 'astro';
import { SITE_URL } from 'astro:env/server';
import { consumeLogin, createSession, setSessionCookie } from '../../../lib/auth';

export const prerender = false;

export const GET: APIRoute = ({ url, cookies, redirect }) => {
  const result = consumeLogin(url.searchParams.get('token') ?? '');
  if (!result) return redirect('/login?error=expired', 303);

  // Secure cookie when the PUBLIC site is https (behind a TLS proxy, set SITE_URL=https://...).
  const secure = (SITE_URL || url.origin).startsWith('https:');
  setSessionCookie(cookies, createSession(result.user.id), secure);
  return redirect(result.next, 303);
};
