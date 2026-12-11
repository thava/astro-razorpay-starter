// Vitest through Astro's getViteConfig, so modules importing astro:env/* resolve as in the app.
//
//   pnpm test               unit + api   (no network, no secrets; api needs `pnpm build` first)
//   pnpm test:integration   real Razorpay TEST mode (needs RAZORPAY_TEST_KEY_ID / _SECRET; skips otherwise)
/// <reference types="vitest/config" />
import { getViteConfig } from 'astro/config';

// Fixed fake environment for unit tests: no real keys are ever needed or read here.
const unitEnv = {
  RAZORPAY_KEY_ID: 'rzp_test_unit',
  RAZORPAY_KEY_SECRET: 'unit-secret',
  RAZORPAY_WEBHOOK_SECRET: 'unit-webhook-secret',
  APP_NAME: 'shop-web',
  APP_INSTANCE_ID: 'unit',
  DATA_DIR: './node_modules/.cache/digital-shop-unit',
};
// astro:env is resolved in THIS (main) process, so the fake values go into process.env here
// (test.env alone only reaches the workers). API/integration tests start servers as child
// processes with their own explicit environment, so this doesn't leak into them.
Object.assign(process.env, unitEnv);

export default getViteConfig(
  {
  test: {
    projects: [
      { extends: true, test: { name: 'unit', include: ['tests/unit/**/*.test.ts'], env: unitEnv } },
      { extends: true, test: { name: 'api', include: ['tests/api/**/*.test.ts'], testTimeout: 20_000, hookTimeout: 60_000 } },
      { extends: true, test: { name: 'integration', include: ['tests/integration/**/*.test.ts'], testTimeout: 60_000, hookTimeout: 120_000 } },
    ],
  },
  },
  // Never load the project .env in tests: it may hold real (even live) secrets.
  // Astro's env loader reads the ASTRO config's vite.envDir, hence the inline config here.
  { vite: { envDir: './tests/env' } },
);
