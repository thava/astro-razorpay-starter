// Subscription status → access (isEntitled in src/lib/pass.ts).
import { describe, expect, it } from 'vitest';
import { isEntitled, type SubscriptionRow } from '../../src/lib/pass';

const now = Math.floor(Date.now() / 1000);
const sub = (over: Partial<SubscriptionRow>): SubscriptionRow => ({
  id: 'sub_1', user_id: 1, plan_id: 'plan_1', status: 'active', current_start: now - 100, current_end: now + 1000,
  cancel_at_period_end: 0, updated_at: now, ...over,
});

describe('isEntitled', () => {
  it.each(['authenticated', 'active', 'pending'])('%s grants access', (status) => {
    expect(isEntitled(sub({ status }))).toBe(true);
  });
  it.each(['created', 'halted', 'cancelled', 'completed', 'expired', 'paused'])('%s does not', (status) => {
    expect(isEntitled(sub({ status }))).toBe(false);
  });
  it('cancelled at period end keeps access until current_end', () => {
    expect(isEntitled(sub({ status: 'cancelled', cancel_at_period_end: 1, current_end: now + 60 }))).toBe(true);
    expect(isEntitled(sub({ status: 'cancelled', cancel_at_period_end: 1, current_end: now - 60 }))).toBe(false);
  });
  it('no subscription → no access', () => {
    expect(isEntitled(null)).toBe(false);
    expect(isEntitled(undefined)).toBe(false);
  });
});
