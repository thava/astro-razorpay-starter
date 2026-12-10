// /account buttons: sign out, cancel at period end. (Subscribe is handled by checkout.ts.)
// JSON POSTs: cross-site forms can't forge them, and the session cookie is SameSite=Lax.
import { PUBLIC_API_BASE_URL } from 'astro:env/client';

const API = PUBLIC_API_BASE_URL.replace(/\/$/, '');

async function post(path: string) {
  const res = await fetch(`${API}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

document.querySelector('[data-logout]')?.addEventListener('click', async () => {
  await post('/api/auth/logout').catch(() => {});
  location.href = '/';
});

document.querySelector<HTMLButtonElement>('[data-cancel]')?.addEventListener('click', async (e) => {
  const button = e.currentTarget as HTMLButtonElement;
  button.disabled = true;
  try {
    await post('/api/subscription/cancel');
    location.reload();
  } catch (err) {
    const statusEl = document.getElementById('status')!;
    statusEl.className = 'mt-8 rounded-xl border border-red-800 bg-red-950 px-5 py-4 text-sm text-red-100';
    statusEl.textContent = (err as Error).message;
    button.disabled = false;
  }
});
