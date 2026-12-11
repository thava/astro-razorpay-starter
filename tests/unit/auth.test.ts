// Input helpers of the magic-link login (src/lib/auth.ts).
import { describe, expect, it } from 'vitest';
import { normalizeEmail, safeNext } from '../../src/lib/auth';

describe('normalizeEmail', () => {
  it('trims and lowercases valid addresses', () => expect(normalizeEmail('  Me@Example.COM ')).toBe('me@example.com'));
  it.each(['', 'nope', 'a@b', 'a b@c.d', 42, null])('rejects %j', (v) => expect(normalizeEmail(v)).toBeNull());
});

describe('safeNext (open-redirect guard)', () => {
  it('keeps local paths', () => expect(safeNext('/account?tab=1')).toBe('/account?tab=1'));
  it.each(['//evil.com', 'https://evil.com', 'javascript:alert(1)', '', undefined])('falls back for %j', (v) =>
    expect(safeNext(v)).toBe('/account'),
  );
});
