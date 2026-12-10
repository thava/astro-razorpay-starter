// /login: request a magic link. ?next=/path says where to land after login;
// ?error=expired is set by /api/auth/callback for used/expired links.
import { PUBLIC_API_BASE_URL } from 'astro:env/client';

const API = PUBLIC_API_BASE_URL.replace(/\/$/, '');
const form = document.getElementById('login-form') as HTMLFormElement;
const statusEl = document.getElementById('login-status')!;
const params = new URLSearchParams(location.search);

function show(tone: 'ok' | 'error', text: string, link?: string) {
  statusEl.className = `mt-6 rounded-xl border px-5 py-4 text-sm ${
    tone === 'ok' ? 'border-emerald-700 bg-emerald-950 text-emerald-100' : 'border-red-800 bg-red-950 text-red-100'
  }`;
  statusEl.textContent = text;
  if (link) {
    const a = Object.assign(document.createElement('a'), { href: link, textContent: 'Open sign-in link (dev only)' });
    a.className = 'mt-2 block font-semibold underline underline-offset-4';
    statusEl.append(a);
  }
}

if (params.get('error') === 'expired') show('error', 'That sign-in link is invalid or has expired. Request a new one.');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = form.querySelector('button')!;
  button.disabled = true;
  try {
    const res = await fetch(`${API}/api/auth/request-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: new FormData(form).get('email'), next: params.get('next') ?? '/account' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
    show('ok', 'Check your inbox for a sign-in link. It expires in 15 minutes.', data.devLink);
  } catch (err) {
    show('error', (err as Error).message);
  } finally {
    button.disabled = false;
  }
});
