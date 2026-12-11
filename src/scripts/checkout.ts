// Browser-side checkout flow. Contains NO secrets: the public key_id
// arrives from /api/create-order together with the order.
//
//   click Buy -> POST /api/create-order -> open Razorpay modal
//     success   -> POST /api/verify-payment -> link to /purchase (SSR receipt)
//     failed    -> show error (payment.failed event)
//     dismissed -> show "cancelled"
//
//   click Subscribe -> POST /api/subscription/create   (401 -> /login?next=here)
//     -> open Razorpay modal with subscription_id (not order_id)
//     success -> POST /api/subscription/verify -> /account
//
// This script ships in the STATIC client (dist/client). It only talks to the
// Node server through fetch(), so the page can be hosted by any web server.

import { PUBLIC_API_BASE_URL } from 'astro:env/client';

// '' = same origin (web server proxies /api). Set at build time when the API lives elsewhere.
const API = PUBLIC_API_BASE_URL.replace(/\/$/, '');

declare global {
  interface Window {
    Razorpay: new (options: Record<string, unknown>) => { open(): void; on(ev: string, cb: (r: any) => void): void };
  }
}

type Tone = 'info' | 'success' | 'error';
const tones: Record<Tone, string> = {
  info: 'border-stone-700 bg-stone-900 text-stone-200',
  success: 'border-emerald-700 bg-emerald-950 text-emerald-100',
  error: 'border-red-800 bg-red-950 text-red-100',
};

const statusEl = document.getElementById('status')!;

function showStatus(tone: Tone, message: string, link?: { href: string; label: string }) {
  statusEl.className = `mb-8 rounded-xl border px-5 py-4 text-sm ${tones[tone]}`;
  statusEl.textContent = message;
  if (link) {
    const a = document.createElement('a');
    a.href = link.href;
    a.textContent = link.label;
    a.className = 'ml-3 font-semibold underline underline-offset-4';
    statusEl.append(a);
  }
  statusEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function postJSON(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `Request failed (${res.status})`), { status: res.status });
  return data;
}

async function buy(button: HTMLButtonElement) {
  const productId = button.dataset.productId!;
  if (!window.Razorpay) {
    showStatus('error', 'Could not load Razorpay Checkout. Check your connection and try again.');
    return;
  }

  button.disabled = true;
  showStatus('info', 'Creating order…');

  try {
    const order = await postJSON(`${API}/api/create-order`, { productId });

    const rzp = new window.Razorpay({
      key: order.key_id,
      order_id: order.order_id,
      amount: order.amount,
      currency: order.currency,
      name: 'Digital Shop',
      description: order.product.title,
      theme: { color: '#fbbf24' },

      // Called by Razorpay after a successful payment.
      handler: async (resp: { razorpay_payment_id: string; razorpay_order_id: string; razorpay_signature: string }) => {
        showStatus('info', 'Verifying payment…');
        try {
          const result = await postJSON(`${API}/api/verify-payment`, resp);
          showStatus('success', `Payment verified (${result.payment_id}). Thank you!`, {
            href: API + result.purchaseUrl,
            label: `Get your ${result.product.title} download`,
          });
        } catch (err) {
          showStatus('error', `Payment could not be verified: ${(err as Error).message}`);
        } finally {
          button.disabled = false;
        }
      },

      modal: {
        // User closed the modal without paying.
        ondismiss: () => {
          button.disabled = false;
          if (!statusEl.textContent?.startsWith('Payment failed')) {
            showStatus('info', 'Payment cancelled. You have not been charged.');
          }
        },
      },
    });

    rzp.on('payment.failed', (resp: { error: { description?: string; reason?: string } }) => {
      showStatus('error', `Payment failed: ${resp.error.description ?? resp.error.reason ?? 'unknown error'}`);
    });

    statusEl.className = 'hidden';
    statusEl.textContent = '';
    rzp.open();
  } catch (err) {
    showStatus('error', (err as Error).message);
    button.disabled = false;
  }
}

// ---- Digital Shop Subscription ------------------------------------------

async function subscribe(button: HTMLButtonElement) {
  if (!window.Razorpay) {
    showStatus('error', 'Could not load Razorpay Checkout. Check your connection and try again.');
    return;
  }

  button.disabled = true;
  showStatus('info', 'Preparing your subscription…');

  try {
    const sub = await postJSON(`${API}/api/subscription/create`, {});

    const rzp = new window.Razorpay({
      key: sub.key_id,
      subscription_id: sub.subscription_id, // instead of order_id; amount comes from the plan
      name: 'Digital Shop',
      description: `${sub.plan.name} (${sub.plan.period})`,
      prefill: { email: sub.email },
      theme: { color: '#fbbf24' },

      // First payment / mandate done. Renewals are reported by webhooks, not here.
      handler: async (resp: { razorpay_payment_id: string; razorpay_subscription_id: string; razorpay_signature: string }) => {
        showStatus('info', 'Verifying subscription…');
        try {
          await postJSON(`${API}/api/subscription/verify`, resp);
          location.href = '/account';
        } catch (err) {
          showStatus('error', `Subscription could not be verified: ${(err as Error).message}`);
          button.disabled = false;
        }
      },

      modal: {
        ondismiss: () => {
          button.disabled = false;
          if (!statusEl.textContent?.startsWith('Payment failed')) {
            showStatus('info', 'Subscription not started. You have not been charged.');
          }
        },
      },
    });

    rzp.on('payment.failed', (resp: { error: { description?: string; reason?: string } }) => {
      showStatus('error', `Payment failed: ${resp.error.description ?? resp.error.reason ?? 'unknown error'}`);
    });

    statusEl.className = 'hidden';
    statusEl.textContent = '';
    rzp.open();
  } catch (err) {
    const e = err as Error & { status?: number };
    if (e.status === 401) {
      location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
      return;
    }
    showStatus(e.status === 409 ? 'success' : 'error', e.message, e.status === 409 ? { href: '/account', label: 'Go to your account' } : undefined);
    button.disabled = false;
  }
}

document.querySelectorAll<HTMLButtonElement>('button[data-subscribe]').forEach((btn) => {
  btn.addEventListener('click', () => subscribe(btn));
});

document.querySelectorAll<HTMLButtonElement>('button[data-buy]').forEach((btn) => {
  btn.addEventListener('click', () => buy(btn));
});

export {};
