/**
 * Regression test for `omni-F2`: ApiKeyService.validate() must preserve
 * `rateLimit` across cache hits and invalidate legacy cached entries lacking
 * the `rateLimit` field.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from '@omni/db';
import { CacheKeys, apiKeyCache } from '../../cache';
import { ApiKeyService } from '../api-keys';

function fakeKeyDb(row: Record<string, unknown> | null): { db: Database; reads: { count: number } } {
  const reads = { count: 0 };
  const thenable = {
    // biome-ignore lint/suspicious/noThenProperty: drizzle chains are thenables
    then: (fn?: () => void) => {
      fn?.();
      return thenable;
    },
    catch: () => thenable,
  };
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => {
            reads.count++;
            return Promise.resolve(row ? [row] : []);
          },
        }),
      }),
    }),
    update: () => ({ set: () => ({ where: () => thenable }) }),
  } as unknown as Database;
  return { db, reads };
}

afterEach(async () => {
  await apiKeyCache.clear();
});

describe('ApiKeyService.validate rateLimit caching (omni-F2)', () => {
  const plainKey = 'omni_sk_rate_limit_cache_probe_12345';

  test('returns configured rateLimit on both cache miss and cache hit', async () => {
    const service = new ApiKeyService({} as unknown as Database);
    const keyHash = await (service as unknown as { hashKey(k: string): Promise<string> }).hashKey(plainKey);
    const { db, reads } = fakeKeyDb({
      id: 'key-rl-1',
      name: 'rate-limited-key',
      status: 'active',
      expiresAt: null,
      scopes: ['*'],
      instanceIds: null,
      rateLimit: 5,
      createdBy: null,
      profile: null,
      chatAllowlist: [],
      instanceAllowlist: [],
      outboundRecipientAllowlist: [],
      profileOverrides: null,
      keyHash,
    });
    (service as unknown as { db: Database }).db = db;

    const miss = await service.validate(plainKey);
    expect(miss).not.toBeNull();
    expect(miss?.rateLimit).toBe(5);
    expect(reads.count).toBe(1);

    const hit = await service.validate(plainKey);
    expect(hit).not.toBeNull();
    expect(hit?.rateLimit).toBe(5);
    expect(reads.count).toBe(1);
  });

  test('invalidates legacy cache entries missing rateLimit and reloads from DB', async () => {
    const service = new ApiKeyService({} as unknown as Database);
    const keyHash = await (service as unknown as { hashKey(k: string): Promise<string> }).hashKey(plainKey);
    const { db, reads } = fakeKeyDb({
      id: 'key-rl-2',
      name: 'stale-entry-key',
      status: 'active',
      expiresAt: null,
      scopes: ['*'],
      instanceIds: null,
      rateLimit: 7,
      createdBy: null,
      profile: null,
      chatAllowlist: [],
      instanceAllowlist: [],
      outboundRecipientAllowlist: [],
      profileOverrides: null,
      keyHash,
    });
    (service as unknown as { db: Database }).db = db;

    await apiKeyCache.set(CacheKeys.apiKey(keyHash), {
      id: 'key-rl-2',
      name: 'stale-entry-key',
      status: 'active',
      expiresAt: null,
      scopes: ['*'],
      instanceIds: null,
      createdBy: null,
      profile: null,
      chatAllowlist: [],
      instanceAllowlist: [],
      outboundRecipientAllowlist: [],
      profileOverrides: null,
    });

    const reloaded = await service.validate(plainKey);
    expect(reloaded).not.toBeNull();
    expect(reloaded?.rateLimit).toBe(7);
    expect(reads.count).toBe(1);
  });
});
