// SQLite via Node's built-in `node:sqlite` (no extra dependency).
// One file: $DATA_DIR/backdrop.db. Schema is created on first open.
//
// Only the Backdrop Pass (subscriptions) needs state. One-time purchases
// stay stateless (signed download tokens), as before.
import { mkdirSync } from 'node:fs';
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
    current_end           INTEGER,               -- end of the paid period (unix seconds)
    cancel_at_period_end  INTEGER NOT NULL DEFAULT 0,
    updated_at            INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS subscriptions_user ON subscriptions(user_id);
  CREATE TABLE IF NOT EXISTS webhook_events (
    id           TEXT PRIMARY KEY,               -- x-razorpay-event-id (dedupe retries)
    event        TEXT NOT NULL,
    received_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meta (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
  );
`;

let db: DatabaseSync | undefined;

export function getDb(): DatabaseSync {
  if (!db) {
    const dir = resolve(DATA_DIR);
    mkdirSync(dir, { recursive: true });
    db = new DatabaseSync(join(dir, 'backdrop.db'));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA);
  }
  return db;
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
