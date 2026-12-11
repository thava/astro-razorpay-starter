// Instance identity: tells THIS deployment's Razorpay objects apart from those of other copies
// of the app (dev laptops, staging, teammates) and of other apps sharing the Razorpay account.
//
//   every order / subscription / plan we create carries   notes.app = 'backdrop', notes.instance = <id>
//   every webhook / verify only acts on objects whose     notes.instance === getInstanceId()
//
// The id is APP_INSTANCE_ID if set, otherwise generated once and stored in the DB (meta table),
// so each database is automatically its own instance. Servers sharing one DB share the id.
import { randomBytes } from 'node:crypto';
import { APP_INSTANCE_ID } from 'astro:env/server';
import { getMeta, setMeta } from './db';

export const APP_TAG = 'backdrop';

let cached: string | undefined;

export function getInstanceId(): string {
  if (cached) return cached;
  if (APP_INSTANCE_ID) return (cached = APP_INSTANCE_ID);
  let id = getMeta('instance_id');
  if (!id) {
    id = `bd_${randomBytes(6).toString('hex')}`;
    setMeta('instance_id', id);
    console.info(`[instance] generated instance id ${id}`);
  }
  return (cached = id);
}

// Notes to put on every Razorpay object this instance creates (merged with object-specific notes).
export function instanceNotes(): { app: string; instance: string } {
  return { app: APP_TAG, instance: getInstanceId() };
}

export type Ownership = 'ours' | 'other_instance' | 'other_app' | 'legacy';

// Classify a Razorpay object by its notes.
//   ours            created by this instance
//   other_instance  created by another copy of this app (same notes.app, different instance)
//   other_app       no Backdrop tag (and not a legacy Backdrop object)
//   legacy          Backdrop object from before instance tags (has productId/userId but no instance)
export function ownershipOf(notes: Record<string, unknown> | unknown[] | null | undefined): Ownership {
  const n = (Array.isArray(notes) ? {} : (notes ?? {})) as Record<string, unknown>; // Razorpay sends [] for "no notes"
  if (n.instance) return n.instance === getInstanceId() ? 'ours' : n.app === APP_TAG ? 'other_instance' : 'other_app';
  if (n.app === APP_TAG || n.productId || n.userId) return 'legacy';
  return 'other_app';
}
