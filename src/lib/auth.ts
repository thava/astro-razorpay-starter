// Passwordless login: email magic link -> session cookie.
//
//   requestLogin(email)  -> raw token (emailed as /api/auth/callback?token=...)
//   consumeLogin(token)  -> user (single use, 15 min)
//   createSession(user)  -> session id (bd_session cookie, 30 days)
//   getSessionUser(id)   -> user | null   (called by middleware on every on-demand request)
import { createHash, randomBytes } from 'node:crypto';
import type { AstroCookies } from 'astro';
import { getDb, now } from './db';

export interface User {
  id: number;
  email: string;
}

export const SESSION_COOKIE = 'bd_session';
const SESSION_TTL = 30 * 24 * 3600;
const LOGIN_TOKEN_TTL = 15 * 60;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const randomId = () => randomBytes(32).toString('base64url');

export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const email = input.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
}

// Only allow same-site relative redirects ("/account"), never "//evil.com" or "https://...".
export function safeNext(next: unknown, fallback = '/account'): string {
  return typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : fallback;
}

export function requestLogin(email: string, next: string): string {
  const token = randomId();
  getDb()
    .prepare('INSERT INTO login_tokens (token_hash, email, next, expires_at) VALUES (?, ?, ?, ?)')
    .run(sha256(token), email, next, now() + LOGIN_TOKEN_TTL);
  return token; // only the hash is stored
}

export function consumeLogin(token: string): { user: User; next: string } | null {
  const db = getDb();
  const row = db
    .prepare('SELECT token_hash, email, next FROM login_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
    .get(sha256(token), now()) as { token_hash: string; email: string; next: string } | undefined;
  if (!row) return null;

  db.prepare('UPDATE login_tokens SET used_at = ? WHERE token_hash = ?').run(now(), row.token_hash);
  db.prepare('INSERT INTO users (email, created_at) VALUES (?, ?) ON CONFLICT(email) DO NOTHING').run(row.email, now());
  const user = db.prepare('SELECT id, email FROM users WHERE email = ?').get(row.email) as unknown as User;
  return { user, next: row.next };
}

export function createSession(userId: number): string {
  const id = randomId();
  getDb().prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)').run(id, userId, now() + SESSION_TTL);
  return id;
}

export function getSessionUser(sessionId: string | undefined): User | null {
  if (!sessionId) return null;
  const row = getDb()
    .prepare('SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?')
    .get(sessionId, now()) as User | undefined;
  return row ? { id: row.id, email: row.email } : null;
}

export function deleteSession(sessionId: string | undefined): void {
  if (sessionId) getDb().prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function setSessionCookie(cookies: AstroCookies, sessionId: string, secure: boolean): void {
  cookies.set(SESSION_COOKIE, sessionId, {
    path: '/',
    httpOnly: true, // not readable from JS
    sameSite: 'lax', // not sent on cross-site POSTs (CSRF protection)
    secure,
    maxAge: SESSION_TTL,
  });
}
