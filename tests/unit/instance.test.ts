// App + instance ownership of Razorpay objects (src/lib/instance.ts).
// vitest.config.ts sets APP_NAME=shop-web, APP_INSTANCE_ID=unit.
import { describe, expect, it } from 'vitest';
import { instanceNotes, ownershipOf } from '../../src/lib/instance';

describe('ownershipOf', () => {
  it('ours only when app AND instance match', () => {
    expect(ownershipOf({ app: 'shop-web', instance: 'unit', productId: 'x' })).toBe('ours');
  });
  it('same app, other instance → other_instance', () => {
    expect(ownershipOf({ app: 'shop-web', instance: 'staging' })).toBe('other_instance');
  });
  it('other app → other_app, even with the same instance id', () => {
    expect(ownershipOf({ app: 'blog-web', instance: 'unit' })).toBe('other_app');
    expect(ownershipOf({ app: 'blog-web' })).toBe('other_app');
  });
  it('untagged objects with our fields → legacy; anything else → other_app', () => {
    expect(ownershipOf({ productId: 'neon-grid', userId: '1' })).toBe('legacy');
    expect(ownershipOf({ app: 'backdrop' })).toBe('legacy'); // former app name, before instance tags
    expect(ownershipOf({ foo: 'bar' })).toBe('other_app');
    expect(ownershipOf([])).toBe('other_app'); // Razorpay sends [] for "no notes"
    expect(ownershipOf(null)).toBe('other_app');
  });
  it('instanceNotes() tags what we create', () => {
    expect(instanceNotes()).toEqual({ app: 'shop-web', instance: 'unit' });
    expect(ownershipOf(instanceNotes())).toBe('ours');
  });
});
