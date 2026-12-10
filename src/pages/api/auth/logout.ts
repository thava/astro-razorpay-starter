// POST /api/auth/logout  ->  { ok }
import type { APIRoute } from 'astro';
import { deleteSession, SESSION_COOKIE } from '../../../lib/auth';
import { json } from '../../../lib/razorpay';

export const prerender = false;

export const POST: APIRoute = ({ cookies }) => {
  deleteSession(cookies.get(SESSION_COOKIE)?.value);
  cookies.delete(SESSION_COOKIE, { path: '/' });
  return json({ ok: true });
};
