// SQLite via Node's built-in `node:sqlite` (no extra dependency).
// One file: $DATA_DIR/digital-shop.db (an existing backdrop.db, the app's former name, keeps
// being used). Schema is created on first open.
//
// Access control for one-time purchases stays stateless (signed download tokens).
// The purchases table is a HISTORY (who bought what), filled by
// /api/verify-payment and by the order.paid webhook, whichever comes first.
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from 'astro:env/server';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id          INTEGER PRIMARY KEY,
    email       TEXT NOT NULL UNIQUE,
    created_at  INTEGER NOT NULL                 -- unix seconds
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,                -- random, stored in the bd_session cookie
    user_id     INTEGER NOT NULL REFERENCES users(id),
    expires_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS login_tokens (
    token_hash  TEXT PRIMARY KEY,                -- sha256 of the magic-link token
    email       TEXT NOT NULL,
    next        TEXT NOT NULL,
    expires_at  INTEGER NOT NULL,
    used_at     INTEGER
  );
  CREATE TABLE IF NOT EXISTS subscriptions (
    id                    TEXT PRIMARY KEY,      -- Razorpay sub_xxx
    user_id               INTEGER NOT NULL REFERENCES users(id),
    plan_id               TEXT NOT NULL,
    status                TEXT NOT NULL,         -- mirror of Razorpay status
    current_start         INTEGER,               -- start of the paid period (unix seconds)
    current_end           INTEGER,               -- end of the paid period (unix seconds)
    cancel_at_period_end  INTEGER NOT NULL DEFAULT 0,
    updated_at            INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS subscriptions_user ON subscriptions(user_id);
  CREATE TABLE IF NOT EXISTS webhook_events (
    id           TEXT PRIMARY KEY,               -- x-razorpay-event-id (dedupe retries)
    event        TEXT NOT NULL,
    received_at  INTEGER NOT NULL,
    body         TEXT                            -- raw JSON as delivered (audit + shape checks)
  );
  CREATE TABLE IF NOT EXISTS purchases (
    order_id      TEXT PRIMARY KEY,              -- Razorpay order_xxx
    payment_id    TEXT,
    product_id    TEXT NOT NULL,
    user_id       INTEGER REFERENCES users(id),  -- set when the buyer was logged in
    email         TEXT,                          -- as typed in checkout (from the webhook)
    amount        INTEGER NOT NULL,              -- paise
    currency      TEXT NOT NULL,
    paid_at       INTEGER NOT NULL,              -- unix seconds
    seen_verify   INTEGER NOT NULL DEFAULT 0,    -- recorded by /api/verify-payment
    seen_webhook  INTEGER NOT NULL DEFAULT 0     -- recorded by the order.paid webhook
  );
  CREATE INDEX IF NOT EXISTS purchases_user ON purchases(user_id);
  CREATE TABLE IF NOT EXISTS subscription_charges (
    payment_id       TEXT PRIMARY KEY,           -- pay_xxx (dedupes retries / duplicate events)
    subscription_id  TEXT NOT NULL,              -- sub_xxx
    user_id          INTEGER REFERENCES users(id),
    invoice_id       TEXT,                       -- inv_xxx
    amount           INTEGER NOT NULL,           -- paise
    currency         TEXT NOT NULL,
    period_start     INTEGER,                    -- billing period this charge paid for
    period_end       INTEGER,
    charged_at       INTEGER NOT NULL,           -- unix seconds
    seen_verify      INTEGER NOT NULL DEFAULT 0, -- first charge, recorded by /api/subscription/verify
    seen_webhook     INTEGER NOT NULL DEFAULT 0  -- recorded by subscription.charged
  );
  CREATE INDEX IF NOT EXISTS subscription_charges_user ON subscription_charges(user_id);
  CREATE TABLE IF NOT EXISTS downloads (
    id               INTEGER PRIMARY KEY,
    product_id       TEXT NOT NULL,
    user_id          INTEGER REFERENCES users(id), -- NULL for anonymous token downloads
    via              TEXT NOT NULL,              -- 'purchase' (signed token) | 'pass' (subscription)
    ref              TEXT NOT NULL,              -- order_xxx for purchase, sub_xxx for pass
    list_price       INTEGER NOT NULL,           -- catalogue price at download time (paise)
    charged          INTEGER NOT NULL DEFAULT 0, -- always 0: a download never charges; money is in
                                                 -- purchases / subscription_charges
    downloaded_at    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS downloads_user ON downloads(user_id, product_id);
  CREATE TABLE IF NOT EXISTS meta (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
  );
`;

let db: DatabaseSync | undefined;

/** $DATA_DIR/digital-shop.db, or a pre-rename backdrop.db if that is what exists. */
export function dbFile(dir: string): string {
  const legacy = join(dir, 'backdrop.db');
  const current = join(dir, 'digital-shop.db');
  return existsSync(legacy) && !existsSync(current) ? legacy : current;
}

export function getDb(): DatabaseSync {
  if (!db) {
    const dir = resolve(DATA_DIR);
    mkdirSync(dir, { recursive: true });
    db = new DatabaseSync(dbFile(dir));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA);
    migrate(db);
  }
  return db;
}

// Tiny forward-only migrations for databases created by older versions.
function migrate(db: DatabaseSync): void {
  const cols = (table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  if (!cols('webhook_events').includes('body')) db.exec('ALTER TABLE webhook_events ADD COLUMN body TEXT');
  if (!cols('subscriptions').includes('current_start')) db.exec('ALTER TABLE subscriptions ADD COLUMN current_start INTEGER');
}

export const now = () => Math.floor(Date.now() / 1000);

export function getMeta(key: string): string | undefined {
  const row = getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

export function setMeta(key: string, value: string): void {
  getDb()
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}
