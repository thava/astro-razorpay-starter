// Download log: one row per successful full-resolution download.
//
//   via = 'purchase'  signed token from a one-time purchase  ref = order_xxx
//   via = 'pass'      logged-in user with an active Pass     ref = sub_xxx
//
// Downloads never involve Razorpay and never cost anything (charged = 0).
// list_price records what the file would have cost, so you can report
// "value delivered by the Pass" or popular wallpapers. Money lives in
// purchases / subscription_charges.
import { getDb, now } from './db';

export interface DownloadInput {
  productId: string;
  userId: number | null;
  via: 'purchase' | 'pass';
  ref: string;
  listPrice: number;
}

export interface DownloadSummary {
  product_id: string;
  times: number;
  last_at: number;
  list_price: number;
}

export function recordDownload(d: DownloadInput): void {
  getDb()
    .prepare(
      'INSERT INTO downloads (product_id, user_id, via, ref, list_price, charged, downloaded_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
    )
    .run(d.productId, d.userId, d.via, d.ref, d.listPrice, now());
}

// Distinct wallpapers a user downloaded with the Pass, with counts.
export function getPassDownloads(userId: number): DownloadSummary[] {
  return getDb()
    .prepare(
      `SELECT product_id, COUNT(*) AS times, MAX(downloaded_at) AS last_at, MAX(list_price) AS list_price
       FROM downloads WHERE user_id = ? AND via = 'pass'
       GROUP BY product_id ORDER BY last_at DESC`,
    )
    .all(userId) as unknown as DownloadSummary[];
}
