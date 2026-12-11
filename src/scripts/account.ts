// /account buttons: sign out, cancel (at period end | now). (Subscribe is handled by checkout.ts.)
// Cancel buttons confirm with a second click (data-confirm text) instead of window.confirm().
// JSON POSTs: cross-site forms can't forge them, and the session cookie is SameSite=Lax.
import { PUBLIC_API_BASE_URL } from 'astro:env/client';

const API = PUBLIC_API_BASE_URL.replace(/\/$/, '');

async function post(path: string, body: unknown = {}) {
  const res = await fetch(`${API}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

document.querySelector('[data-logout]')?.addEventListener('click', async () => {
  await post('/api/auth/logout').catch(() => {});
  location.href = '/';
});

document.querySelectorAll<HTMLButtonElement>('[data-cancel]').forEach((btn) => btn.addEventListener('click', async (e) => {
  const button = e.currentTarget as HTMLButtonElement;
  // First click arms the button, second click within 5 s cancels.
  if (!button.dataset.armed) {
    button.dataset.armed = '1';
    button.dataset.label = button.textContent ?? '';
    button.textContent = button.dataset.confirm ?? 'Click again to confirm';
    setTimeout(() => {
      delete button.dataset.armed;
      button.textContent = button.dataset.label ?? '';
    }, 5000);
    return;
  }
  button.disabled = true;
  try {
    await post('/api/subscription/cancel', { when: button.dataset.cancel });
    location.reload();
  } catch (err) {
    const statusEl = document.getElementById('status')!;
    statusEl.className = 'mt-8 rounded-xl border border-red-800 bg-red-950 px-5 py-4 text-sm text-red-100';
    statusEl.textContent = (err as Error).message;
    button.disabled = false;
  }
}));
