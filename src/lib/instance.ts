// App + instance identity: tells THIS deployment's Razorpay objects apart from those of
//   - other apps/websites on the same Razorpay account   (different notes.app, e.g. "blog-web")
//   - other copies of this app (dev laptop, staging)       (same notes.app, different notes.instance)
//
//   every order / subscription / plan we create carries   notes.app = APP_NAME, notes.instance = <id>
//   webhooks / verify only act on objects where BOTH match this deployment
//
// APP_NAME: readable name of the app/website (default "digital-shop"), shown in Razorpay Dashboard notes,
// webhook logs and settlement reports, so one bank deposit can be split per app.
// Instance id: APP_INSTANCE_ID if set, otherwise generated once and stored in the DB (meta table),
// so each database is automatically its own instance. Servers sharing one DB share the id.
import { randomBytes } from 'node:crypto';
import { APP_INSTANCE_ID, APP_NAME } from 'astro:env/server';
import { getMeta, setMeta } from './db';

// Letters, digits, '.', '_' and '-', max 40 chars (Razorpay notes values allow up to 256).
const APP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
if (!APP_NAME_RE.test(APP_NAME)) {
  throw new Error(`APP_NAME "${APP_NAME}" is invalid: use letters, digits, '.', '_' or '-' (max 40), e.g. shop-web`);
}

export const appName = (): string => APP_NAME;

let cached: string | undefined;

export function getInstanceId(): string {
  if (cached) return cached;
  if (APP_INSTANCE_ID) return (cached = APP_INSTANCE_ID);
  let id = getMeta('instance_id');
  if (!id) {
    id = `bd_${randomBytes(6).toString('hex')}`;
    setMeta('instance_id', id);
    console.info(`[instance] generated instance id ${id} for app ${APP_NAME}`);
  }
  return (cached = id);
}

// Notes to put on every Razorpay object this instance creates (merged with object-specific notes).
export function instanceNotes(): { app: string; instance: string } {
  return { app: APP_NAME, instance: getInstanceId() };
}

export type Ownership = 'ours' | 'other_instance' | 'other_app' | 'legacy';

// Classify a Razorpay object by its notes.
//   ours            notes.app == APP_NAME and notes.instance == our instance id
//   other_instance  same app name, different instance (another copy of this app)
//   other_app       a different app name, or no recognisable tag at all
//   legacy          untagged object from before app/instance tags (has productId/userId)
export function ownershipOf(notes: Record<string, unknown> | unknown[] | null | undefined): Ownership {
  const n = (Array.isArray(notes) ? {} : (notes ?? {})) as Record<string, unknown>; // Razorpay sends [] for "no notes"
  if (n.instance || n.app) {
    // 'backdrop' = the app's former name, used on objects created before instance tags existed
    if (n.app !== APP_NAME) return n.instance || n.app !== 'backdrop' ? 'other_app' : 'legacy';
    return n.instance === getInstanceId() ? 'ours' : n.instance ? 'other_instance' : 'legacy';
  }
  return n.productId || n.userId ? 'legacy' : 'other_app';
}
