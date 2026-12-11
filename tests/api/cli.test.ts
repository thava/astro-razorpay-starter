// The secrets guard of `pnpm start` and the `pnpm check:env` preflight (offline).
import { describe, expect, it } from 'vitest';
import { requireBuild, runNode } from '../helpers/server';

const secrets = { RAZORPAY_KEY_ID: 'rzp_test_cli', RAZORPAY_KEY_SECRET: 'x', RAZORPAY_WEBHOOK_SECRET: 'w' };

describe('pnpm start (scripts/start.mjs)', () => {
  it.each([
    ['nothing', {}],
    ['only API keys', { RAZORPAY_KEY_ID: 'rzp_test_cli', RAZORPAY_KEY_SECRET: 'x' }],
    ['only the webhook secret', { RAZORPAY_WEBHOOK_SECRET: 'w' }],
  ])('refuses to start with %s set', async (_, env) => {
    requireBuild();
    const { code, out } = await runNode(['scripts/start.mjs'], env);
    expect(code).toBe(1);
    expect(out).toMatch(/server not started/);
    expect(out).toMatch(/ALLOW_NO_RAZORPAY_KEYS=1 pnpm start/);
  });
});

describe('pnpm check:env (scripts/check-env.mjs)', () => {
  const check = async (env: Record<string, string>) => {
    const { code, out } = await runNode(['scripts/check-env.mjs', '--json'], { DATA_DIR: './node_modules/.cache/check-env', ...env });
    return { code, report: JSON.parse(out) as { ok: boolean; mode: string; results: { level: string; message: string }[] } };
  };
  it('fails when secrets are missing', async () => {
    const { code, report } = await check({});
    expect(code).toBe(1);
    expect(report.ok).toBe(false);
  });
  it('passes a complete test-mode environment', async () => {
    const { code, report } = await check(secrets);
    expect(code).toBe(0);
    expect(report.mode).toBe('TEST');
  });
  it('warns about real money at test prices in LIVE mode and errors on http SITE_URL', async () => {
    const { code, report } = await check({
      ...secrets, RAZORPAY_KEY_ID: 'rzp_live_cli', CATALOG: 'live-test', PASS_AMOUNT_PAISE: '100', SITE_URL: 'http://shop.example.com',
    });
    expect(code).toBe(1);
    const text = report.results.map((r) => `${r.level}: ${r.message}`).join('\n');
    expect(text).toMatch(/warn: LIVE keys with ₹1 prices/);
    expect(text).toMatch(/error: SITE_URL=.*needs https/);
  });
  it('rejects unknown catalogues and bad values', async () => {
    const { code, report } = await check({ ...secrets, CATALOG: 'nope', APP_NAME: 'bad name!', PASS_AMOUNT_PAISE: '50' });
    expect(code).toBe(1);
    expect(report.results.filter((r) => r.level === 'error').length).toBeGreaterThanOrEqual(3);
  });
});
