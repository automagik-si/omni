/**
 * Regression test for `omni-F8`: shared constant-time string comparison helper
 * and webhook verifier adoption across channel handlers.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as core from '../index';

describe('timingSafeEqualStrings (omni-F8)', () => {
  test('is exported from @omni/core and compares equal/unequal/different-length strings safely', () => {
    const fn = (core as Record<string, unknown>).timingSafeEqualStrings as
      | ((a: string, b: string) => boolean)
      | undefined;
    expect(typeof fn).toBe('function');
    if (!fn) return;

    expect(fn('secret-token', 'secret-token')).toBe(true);
    expect(fn('', '')).toBe(true);
    expect(fn('secret-token', 'secret-tokeX')).toBe(false);
    expect(fn('secret-token', 'secret')).toBe(false);
    expect(fn('secret', 'secret-token')).toBe(false);
    expect(fn('ümlaut-🔑', 'ümlaut-🔑')).toBe(true);
    expect(fn('ümlaut-🔑', 'ümlaut-🔐')).toBe(false);
  });

  test('all 5 webhook verifiers use timingSafeEqualStrings instead of ===/!==', () => {
    const repoRoot = resolve(import.meta.dir, '../../../..');
    const files = [
      'packages/api/src/middleware/webhook-auth.ts',
      'packages/channel-gupshup/src/handlers/webhooks.ts',
      'packages/channel-asc-flow/src/handlers/webhook.ts',
      'packages/channel-asc/src/handlers/webhook.ts',
      'packages/channel-whatsapp-business/src/handlers/webhook.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(repoRoot, rel), 'utf8');
      expect(src).toContain('timingSafeEqualStrings(');
    }
  });
});
