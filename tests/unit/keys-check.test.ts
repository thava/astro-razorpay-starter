// Shared secrets check used by the build, dev server, pnpm start and pnpm check:env.
import { describe, expect, it } from 'vitest';
import { banner, checkSecrets, consequences } from '../../scripts/keys-check.mjs';

describe('checkSecrets', () => {
  it('reports missing API keys and webhook secret separately', () => {
    expect(checkSecrets({})).toEqual({ apiKeys: ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'], webhookSecret: true });
    expect(checkSecrets({ RAZORPAY_KEY_ID: 'k', RAZORPAY_KEY_SECRET: ' ' })).toEqual({ apiKeys: ['RAZORPAY_KEY_SECRET'], webhookSecret: true });
    expect(checkSecrets({ RAZORPAY_KEY_ID: 'k', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'w' })).toEqual({ apiKeys: [], webhookSecret: false });
  });
  it('explains what stops working', () => {
    const text = consequences({ apiKeys: [], webhookSecret: true }).join('\n');
    expect(text).toMatch(/RAZORPAY_WEBHOOK_SECRET/);
    expect(text).toMatch(/503/);
  });
  it('draws a box around every line', () => {
    const lines = banner('Title', ['a', 'longer line']).trim().split('\n');
    expect(new Set(lines.map((l) => l.length)).size).toBe(1);
  });
});
