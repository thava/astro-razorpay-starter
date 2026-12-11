// Starts the BUILT server (scripts/start.mjs → dist/server/entry.mjs) as a child process with an
// explicit, minimal environment (never the project .env), and helpers to talk to it.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const ROOT = resolve(import.meta.dirname, '../..');

export function requireBuild(): void {
  if (!existsSync(join(ROOT, 'dist/server/entry.mjs'))) throw new Error('dist/ not found: run `pnpm build` before the api/integration tests');
}

export function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
    s.on('error', fail);
  });
}

/** Runs a node script from the repo with a clean env; resolves with exit code and output. */
export function runNode(args: string[], env: Record<string, string>, timeoutMs = 30_000): Promise<{ code: number | null; out: string }> {
  return new Promise((ok) => {
    const p = spawn(process.execPath, args, { cwd: ROOT, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('exit', (code) => (clearTimeout(t), ok({ code, out })));
  });
}

export interface TestServer {
  url: string;
  dataDir: string;
  logs(): string;
  db(): DatabaseSync;
  stop(): Promise<void>;
}

export async function startServer(env: Record<string, string>): Promise<TestServer> {
  requireBuild();
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), 'digital-shop-test-'));
  const child: ChildProcess = spawn(process.execPath, ['scripts/start.mjs'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir, ...env },
  });
  let logs = '';
  child.stdout!.on('data', (d) => (logs += d));
  child.stderr!.on('data', (d) => (logs += d));
  const url = `http://localhost:${port}`;
  for (let i = 0; ; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}):\n${logs}`);
    try {
      await fetch(`${url}/`);
      break;
    } catch {
      if (i > 100) throw new Error(`server did not start:\n${logs}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  let handle: DatabaseSync | undefined;
  return {
    url,
    dataDir,
    logs: () => logs,
    db: () => (handle ??= new DatabaseSync(join(dataDir, 'digital-shop.db'), { readOnly: true })),
    stop: async () => {
      handle?.close();
      child.kill();
      await new Promise((r) => child.once('exit', r));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export const hmac = (data: string, key: string) => createHmac('sha256', key).update(data).digest('hex');

/** POST a webhook body signed like Razorpay does. */
export function sendWebhook(url: string, secret: string, body: unknown, eventId?: string) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return fetch(`${url}/api/razorpay-webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': hmac(raw, secret), ...(eventId ? { 'X-Razorpay-Event-Id': eventId } : {}) },
    body: raw,
  });
}

export const postJson = (url: string, body: unknown, cookie?: string) =>
  fetch(url, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });

/** Magic-link login: request a link, read it from the server log, follow it. Returns the session cookie. */
export async function login(server: TestServer, email: string, next = '/account'): Promise<string> {
  const before = server.logs().length;
  const res = await postJson(`${server.url}/api/auth/request-link`, { email, next });
  if (!res.ok) throw new Error(`request-link ${res.status}`);
  let link: string | undefined;
  for (let i = 0; i < 50 && !link; i++) {
    link = server.logs().slice(before).match(/magic link for \S+: (\S+)/)?.[1];
    if (!link) await new Promise((r) => setTimeout(r, 50));
  }
  if (!link) throw new Error('magic link not found in server log');
  const cb = await fetch(link.replace(/^https?:\/\/[^/]+/, server.url), { redirect: 'manual' });
  const cookie = cb.headers.get('set-cookie')?.match(/bd_session=[^;]+/)?.[0];
  if (!cookie) throw new Error(`no session cookie (status ${cb.status})`);
  return cookie;
}
