/**
 * Unit tests for AccessService
 *
 * Tests mode-aware access control (disabled/blocklist/allowlist),
 * caching behavior, pattern matching, and priority tie-breaking.
 */

import { describe, expect, mock, test } from 'bun:test';
import type { CacheProvider, EventBus } from '@omni/core';
import type { AccessMode, AccessRule, Database } from '@omni/db';
import { AccessService, type CheckAccessResult, accessFallbackCandidates, runAccessFallbackChain } from '../access';

// ============================================================================
// Helpers
// ============================================================================

function createRule(overrides: Partial<AccessRule> = {}): AccessRule {
  return {
    id: 'rule-1',
    tenantId: null,
    instanceId: 'inst-1',
    ruleType: 'deny',
    phonePattern: null,
    platformUserId: null,
    personId: null,
    priority: 0,
    enabled: true,
    reason: null,
    expiresAt: null,
    action: 'block',
    blockMessage: null,
    metadata: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  };
}

function createInstance(mode: AccessMode = 'blocklist') {
  return { id: 'inst-1', accessMode: mode };
}

/**
 * Create a mock DB that returns the given rules from getApplicableRules.
 */
function createMockDb(rules: AccessRule[]) {
  return {
    select: mock(() => ({
      from: mock(() => ({
        where: mock(() => ({
          orderBy: mock(() => Promise.resolve(rules)),
          limit: mock(() => Promise.resolve([])),
        })),
        orderBy: mock(() => Promise.resolve(rules)),
        limit: mock(() => Promise.resolve([])),
        $dynamic: mock(() => ({
          where: mock(() => ({
            orderBy: mock(() => Promise.resolve(rules)),
          })),
          orderBy: mock(() => Promise.resolve(rules)),
        })),
      })),
    })),
    insert: mock(() => ({
      values: mock(() => ({
        returning: mock(() => Promise.resolve([createRule()])),
      })),
    })),
    update: mock(() => ({
      set: mock(() => ({
        where: mock(() => ({
          returning: mock(() => Promise.resolve([createRule()])),
        })),
      })),
    })),
    delete: mock(() => ({
      where: mock(() => ({
        returning: mock(() => Promise.resolve([createRule()])),
      })),
    })),
  } as unknown as Database;
}

function createMockEventBus(): EventBus {
  return {
    publish: mock(() => Promise.resolve()),
    subscribe: mock(() => Promise.resolve({ unsubscribe: mock(() => {}) })),
    close: mock(() => Promise.resolve()),
  } as unknown as EventBus;
}

function createMockCache() {
  const store = new Map<string, unknown>();
  const cache = {
    _store: store,
    get: mock(async (key: string) => store.get(key) ?? null),
    set: mock(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    delete: mock(async (key: string) => {
      store.delete(key);
    }),
    has: mock(async (key: string) => store.has(key)),
    clear: mock(async () => {
      store.clear();
    }),
    stats: mock(async () => ({ hits: 0, misses: 0, size: 0, evictions: 0 })),
  };
  return cache as typeof cache & CacheProvider;
}

// ============================================================================
// Mode-Aware Access Control Tests
// ============================================================================

describe('AccessService', () => {
  describe('checkAccess - disabled mode', () => {
    test('always allows when mode is disabled, regardless of rules', async () => {
      const denyRule = createRule({ ruleType: 'deny', platformUserId: '+5511999@s.whatsapp.net' });
      const db = createMockDb([denyRule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('disabled'), '+5511999@s.whatsapp.net', 'whatsapp');

      expect(result.allowed).toBe(true);
      expect(result.mode).toBe('disabled');
      expect(result.reason).toContain('disabled');
    });

    test('does not query DB when disabled', async () => {
      const db = createMockDb([]);
      const service = new AccessService(db, null);

      await service.checkAccess(createInstance('disabled'), '+5511999@s.whatsapp.net', 'whatsapp');

      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('checkAccess - blocklist mode', () => {
    test('allows when no rules match', async () => {
      const db = createMockDb([]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), '+5511999@s.whatsapp.net', 'whatsapp');

      expect(result.allowed).toBe(true);
      expect(result.mode).toBe('blocklist');
    });

    test('denies when deny rule matches', async () => {
      const denyRule = createRule({
        ruleType: 'deny',
        phonePattern: '+55*',
      });
      const db = createMockDb([denyRule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), '+5511999@s.whatsapp.net', 'whatsapp');

      expect(result.allowed).toBe(false);
      expect(result.mode).toBe('blocklist');
      expect(result.rule?.id).toBe('rule-1');
    });

    test('allows when allow rule matches with higher priority over deny', async () => {
      const rules = [
        createRule({ id: 'allow-1', ruleType: 'allow', platformUserId: '+5511999@s.whatsapp.net', priority: 10 }),
        createRule({ id: 'deny-1', ruleType: 'deny', phonePattern: '+55*', priority: 5 }),
      ];
      const db = createMockDb(rules);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), '+5511999@s.whatsapp.net', 'whatsapp');

      expect(result.allowed).toBe(true);
      expect(result.rule?.id).toBe('allow-1');
    });
  });

  describe('checkAccess - allowlist mode', () => {
    test('denies when no rules match', async () => {
      const db = createMockDb([]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('allowlist'), '+5511999@s.whatsapp.net', 'whatsapp');

      expect(result.allowed).toBe(false);
      expect(result.mode).toBe('allowlist');
      expect(result.reason).toContain('default deny');
    });

    test('allows when allow rule matches', async () => {
      const allowRule = createRule({
        ruleType: 'allow',
        phonePattern: '+5511999*',
      });
      const db = createMockDb([allowRule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('allowlist'), '+5511999@s.whatsapp.net', 'whatsapp');

      expect(result.allowed).toBe(true);
      expect(result.mode).toBe('allowlist');
    });

    test('denies non-matching users even with allow rules present', async () => {
      const allowRule = createRule({
        ruleType: 'allow',
        phonePattern: '+5511999*',
      });
      const db = createMockDb([allowRule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('allowlist'), '+5521888@s.whatsapp.net', 'whatsapp');

      expect(result.allowed).toBe(false);
      expect(result.mode).toBe('allowlist');
    });

    test('denies when deny rule has higher priority than allow rule for same user', async () => {
      const rules = [
        createRule({ id: 'deny-1', ruleType: 'deny', platformUserId: '+5511999@s.whatsapp.net', priority: 10 }),
        createRule({ id: 'allow-1', ruleType: 'allow', phonePattern: '+55*', priority: 5 }),
      ];
      const db = createMockDb(rules);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('allowlist'), '+5511999@s.whatsapp.net', 'whatsapp');

      expect(result.allowed).toBe(false);
      expect(result.rule?.id).toBe('deny-1');
    });
  });

  // ============================================================================
  // Pattern Matching Tests
  // ============================================================================

  describe('pattern matching', () => {
    test('exact platformUserId match', async () => {
      const rule = createRule({ ruleType: 'deny', platformUserId: '+5511999@s.whatsapp.net' });
      const db = createMockDb([rule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), '+5511999@s.whatsapp.net', 'whatsapp');
      expect(result.allowed).toBe(false);
    });

    test('wildcard +55* matches Brazilian numbers', async () => {
      const rule = createRule({ ruleType: 'deny', phonePattern: '+55*' });
      const db = createMockDb([rule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(
        createInstance('blocklist'),
        '+5511999001234@s.whatsapp.net',
        'whatsapp',
      );
      expect(result.allowed).toBe(false);
    });

    test('wildcard *@g.us matches groups', async () => {
      const rule = createRule({ ruleType: 'deny', phonePattern: '*@g.us' });
      const db = createMockDb([rule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), '120363025@g.us', 'whatsapp');
      expect(result.allowed).toBe(false);
    });

    test('JID with @lid suffix matches bare platformUserId', async () => {
      const rule = createRule({ ruleType: 'deny', platformUserId: '54958418317348@lid' });
      const db = createMockDb([rule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), '54958418317348', 'whatsapp');
      expect(result.allowed).toBe(false);
    });

    test('JID with @g.us suffix matches bare platformUserId', async () => {
      const rule = createRule({ ruleType: 'deny', platformUserId: '120363421396472428@g.us' });
      const db = createMockDb([rule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), '120363421396472428', 'whatsapp');
      expect(result.allowed).toBe(false);
    });

    test('JID with @s.whatsapp.net suffix matches bare platformUserId', async () => {
      const rule = createRule({ ruleType: 'deny', platformUserId: '5512982298888@s.whatsapp.net' });
      const db = createMockDb([rule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), '5512982298888', 'whatsapp');
      expect(result.allowed).toBe(false);
    });

    test('bare platformUserId rule matches bare platformUserId', async () => {
      const rule = createRule({ ruleType: 'deny', platformUserId: '54958418317348' });
      const db = createMockDb([rule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), '54958418317348', 'whatsapp');
      expect(result.allowed).toBe(false);
    });

    test('non-matching pattern returns false', async () => {
      const rule = createRule({ ruleType: 'deny', phonePattern: '+1*' });
      const db = createMockDb([rule]);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), '+5511999@s.whatsapp.net', 'whatsapp');
      expect(result.allowed).toBe(true);
    });
  });

  // ============================================================================
  // Brazilian ninth digit and phone JIDs (#1968)
  // ============================================================================

  describe('Brazilian ninth digit (#1968)', () => {
    const WITH_NINE = '5531988887777';
    const WITHOUT_NINE = '553188887777';
    type Criteria = Partial<Pick<AccessRule, 'platformUserId' | 'phonePattern'>>;

    /** Whether the rule decides for this user: an allow rule and a deny rule must agree. */
    async function matches(criteria: Criteria, userId: string): Promise<boolean> {
      const allow = new AccessService(createMockDb([createRule({ ruleType: 'allow', ...criteria })]), null);
      const deny = new AccessService(createMockDb([createRule({ ruleType: 'deny', ...criteria })]), null);
      const allowed = (await allow.checkAccess(createInstance('allowlist'), userId, 'whatsapp')).allowed;
      const denied = !(await deny.checkAccess(createInstance('blocklist'), userId, 'whatsapp')).allowed;
      expect(allowed).toBe(denied);
      expect((await allow.evaluateAccess(createInstance('allowlist'), userId, 'whatsapp')).allowed).toBe(allowed);
      return allowed;
    }

    const matching: [string, Criteria, string][] = [
      ['13-digit id, 12-digit JID', { platformUserId: WITH_NINE }, `${WITHOUT_NINE}@s.whatsapp.net`],
      ['13-digit JID id, bare 12-digit user', { platformUserId: `${WITH_NINE}@s.whatsapp.net` }, WITHOUT_NINE],
      ['12-digit id, 13-digit JID', { platformUserId: WITHOUT_NINE }, `${WITH_NINE}@s.whatsapp.net`],
      ['12-digit @c.us id, bare 13-digit user', { platformUserId: `${WITHOUT_NINE}@c.us` }, WITH_NINE],
      ['area code below 31', { platformUserId: '5511988887777' }, '551188887777'],
      ['old number that itself starts with 9', { platformUserId: '5531996667777' }, '553196667777'],
      ['13-digit pattern, 12-digit JID', { phonePattern: `+${WITH_NINE}` }, `${WITHOUT_NINE}@s.whatsapp.net`],
      ['12-digit pattern, 13-digit JID', { phonePattern: `+${WITHOUT_NINE}` }, `${WITH_NINE}@s.whatsapp.net`],
      [
        'pattern with a suffix, other form',
        { phonePattern: `${WITH_NINE}@s.whatsapp.net` },
        `${WITHOUT_NINE}@s.whatsapp.net`,
      ],
      ['wildcard with the nine, 12-digit user', { phonePattern: '+5531988*' }, WITHOUT_NINE],
      ['wildcard without the nine, 13-digit user', { phonePattern: '+553188*' }, WITH_NINE],
    ];
    test.each(matching)('matches: %s', async (_name, criteria, userId) => {
      expect(await matches(criteria, userId)).toBe(true);
    });

    const notMatching: [string, Criteria, string][] = [
      ['another subscriber', { platformUserId: WITH_NINE }, '553188887778'],
      ['another area code', { platformUserId: WITH_NINE }, '553288887777'],
      ['landline, 13-digit id', { platformUserId: '5531932345678' }, '553132345678'],
      ['landline, 12-digit id', { platformUserId: '553132345678' }, '5531932345678'],
      ['landline, 13-digit pattern', { phonePattern: '5531932345678' }, '553132345678'],
      ['landline, 12-digit wildcard', { phonePattern: '553132*' }, '5531932345678'],
      ['non-Brazilian number', { platformUserId: '4431988887777' }, '443188887777'],
      ['non-Brazilian pattern', { phonePattern: '4431988887777' }, '443188887777'],
      ['invalid area code', { platformUserId: '5501988887777' }, '550188887777'],
      ['LID user', { platformUserId: WITH_NINE }, `${WITHOUT_NINE}@lid`],
      ['LID rule', { platformUserId: `${WITH_NINE}@lid` }, WITHOUT_NINE],
      ['group user', { platformUserId: WITH_NINE }, `${WITHOUT_NINE}@g.us`],
      ['group rule', { platformUserId: `${WITH_NINE}@g.us` }, WITHOUT_NINE],
      ['LID user, pattern', { phonePattern: WITH_NINE }, `${WITHOUT_NINE}@lid`],
      ['group user, wildcard', { phonePattern: '5531988*' }, `${WITHOUT_NINE}@g.us`],
      // 55 31 9 6… is a 13-digit prefix: it must not take in 55 31 9 96….
      ['wildcard that starts at the nine', { phonePattern: '553196*' }, '5531996667777'],
    ];
    test.each(notMatching)('does not match: %s', async (_name, criteria, userId) => {
      expect(await matches(criteria, userId)).toBe(false);
    });

    test('phonePattern reads a phone JID like the bare number', async () => {
      expect(await matches({ phonePattern: '+14155550123' }, '14155550123@s.whatsapp.net')).toBe(true);
      expect(await matches({ phonePattern: '+1415*0123' }, '14155550123@c.us')).toBe(true);
    });

    test('phonePattern does not read a LID or group JID as a number', async () => {
      expect(await matches({ phonePattern: '54958418317348' }, '54958418317348@lid')).toBe(false);
      expect(await matches({ phonePattern: '120363025' }, '120363025@g.us')).toBe(false);
    });

    test('patterns with an @suffix keep their meaning', async () => {
      expect(await matches({ phonePattern: '+14155550123@s.whatsapp.net' }, '14155550123@s.whatsapp.net')).toBe(true);
      expect(await matches({ phonePattern: '*@s.whatsapp.net' }, WITH_NINE)).toBe(false);
      expect(await matches({ phonePattern: '*@s.whatsapp.net' }, `${WITH_NINE}@lid`)).toBe(false);
    });

    test('rule order still decides: an equivalent rule ahead of the exact one wins', async () => {
      const rules = [
        createRule({ id: 'high', ruleType: 'deny', platformUserId: WITH_NINE, priority: 10 }),
        createRule({ id: 'low', ruleType: 'allow', platformUserId: WITHOUT_NINE, priority: 5 }),
      ];
      const service = new AccessService(createMockDb(rules), null);
      const result = await service.checkAccess(createInstance('allowlist'), WITHOUT_NINE, 'whatsapp');
      expect(result.rule?.id).toBe('high');
    });
  });

  // ============================================================================
  // Priority & Tie-breaking Tests
  // ============================================================================

  describe('priority and tie-breaking', () => {
    test('higher priority rule wins', async () => {
      const rules = [
        createRule({ id: 'high', ruleType: 'allow', platformUserId: 'user1', priority: 10 }),
        createRule({ id: 'low', ruleType: 'deny', platformUserId: 'user1', priority: 5 }),
      ];
      const db = createMockDb(rules);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), 'user1', 'discord');
      expect(result.allowed).toBe(true);
      expect(result.rule?.id).toBe('high');
    });

    test('same priority: newer rule wins (first in desc createdAt order)', async () => {
      const rules = [
        createRule({
          id: 'newer',
          ruleType: 'deny',
          platformUserId: 'user1',
          priority: 5,
          createdAt: new Date('2026-02-01'),
        }),
        createRule({
          id: 'older',
          ruleType: 'allow',
          platformUserId: 'user1',
          priority: 5,
          createdAt: new Date('2026-01-01'),
        }),
      ];
      const db = createMockDb(rules);
      const service = new AccessService(db, null);

      const result = await service.checkAccess(createInstance('blocklist'), 'user1', 'discord');
      // The "newer" rule is first in the array (as DB returns desc createdAt), so it wins
      expect(result.rule?.id).toBe('newer');
      expect(result.allowed).toBe(false);
    });
  });

  // ============================================================================
  // Cache Tests
  // ============================================================================

  describe('caching', () => {
    test('second call returns cached result (no DB query)', async () => {
      const rule = createRule({ ruleType: 'deny', platformUserId: 'user1' });
      const db = createMockDb([rule]);
      const cache = createMockCache();
      const service = new AccessService(db, null, cache);
      const instance = createInstance('blocklist');

      // First call: hits DB
      const result1 = await service.checkAccess(instance, 'user1', 'whatsapp');
      expect(result1.allowed).toBe(false);

      // Reset mock to track second call
      const selectCallCount = (db.select as ReturnType<typeof mock>).mock.calls.length;

      // Second call: should come from cache
      const result2 = await service.checkAccess(instance, 'user1', 'whatsapp');
      expect(result2.allowed).toBe(false);
      expect((db.select as ReturnType<typeof mock>).mock.calls.length).toBe(selectCallCount); // No new DB calls
    });

    test('create() clears cache', async () => {
      const cache = createMockCache();
      const db = createMockDb([]);
      const service = new AccessService(db, null, cache);

      // Populate cache
      cache._store.set('access:inst-1:user1', { allowed: true, reason: 'cached', mode: 'blocklist' as const });

      await service.create({
        instanceId: 'inst-1',
        ruleType: 'deny',
        priority: 0,
        enabled: true,
        action: 'block',
      });

      expect(cache.clear).toHaveBeenCalled();
    });

    test('update() clears cache', async () => {
      const cache = createMockCache();
      const rule = createRule();
      const db = createMockDb([rule]);
      // Make update return a rule
      (db.update as ReturnType<typeof mock>).mockReturnValue({
        set: mock(() => ({
          where: mock(() => ({
            returning: mock(() => Promise.resolve([rule])),
          })),
        })),
      });
      const service = new AccessService(db, null, cache);

      await service.update('rule-1', { priority: 10 });

      expect(cache.clear).toHaveBeenCalled();
    });

    test('delete() clears cache', async () => {
      const cache = createMockCache();
      const db = createMockDb([]);
      // Make delete return something
      (db.delete as ReturnType<typeof mock>).mockReturnValue({
        where: mock(() => ({
          returning: mock(() => Promise.resolve([createRule()])),
        })),
      });
      const service = new AccessService(db, null, cache);

      await service.delete('rule-1');

      expect(cache.clear).toHaveBeenCalled();
    });
  });

  // ============================================================================
  // Event Publishing Tests
  // ============================================================================

  describe('event publishing', () => {
    test('publishes access.denied on deny', async () => {
      const rule = createRule({ ruleType: 'deny', platformUserId: 'user1' });
      const db = createMockDb([rule]);
      const eventBus = createMockEventBus();
      const service = new AccessService(db, eventBus);

      await service.checkAccess(createInstance('blocklist'), 'user1', 'whatsapp');

      expect(eventBus.publish).toHaveBeenCalledWith(
        'access.denied',
        expect.objectContaining({
          instanceId: 'inst-1',
          platformUserId: 'user1',
          ruleId: 'rule-1',
        }),
      );
    });

    test('publishes access.allowed on allow rule', async () => {
      const rule = createRule({ ruleType: 'allow', platformUserId: 'user1' });
      const db = createMockDb([rule]);
      const eventBus = createMockEventBus();
      const service = new AccessService(db, eventBus);

      await service.checkAccess(createInstance('blocklist'), 'user1', 'whatsapp');

      expect(eventBus.publish).toHaveBeenCalledWith(
        'access.allowed',
        expect.objectContaining({
          instanceId: 'inst-1',
          platformUserId: 'user1',
          ruleId: 'rule-1',
        }),
      );
    });

    test('publishes default deny for allowlist with no matching rules', async () => {
      const db = createMockDb([]);
      const eventBus = createMockEventBus();
      const service = new AccessService(db, eventBus);

      await service.checkAccess(createInstance('allowlist'), 'unknown-user', 'whatsapp');

      expect(eventBus.publish).toHaveBeenCalledWith(
        'access.denied',
        expect.objectContaining({
          instanceId: 'inst-1',
          platformUserId: 'unknown-user',
          reason: 'Not in allowlist',
        }),
      );
    });

    test('does not publish events when eventBus is null', async () => {
      const rule = createRule({ ruleType: 'deny', platformUserId: 'user1' });
      const db = createMockDb([rule]);
      const service = new AccessService(db, null);

      // Should not throw
      const result = await service.checkAccess(createInstance('blocklist'), 'user1', 'whatsapp');
      expect(result.allowed).toBe(false);
    });
  });

  // ============================================================================
  // Result shape tests
  // ============================================================================

  describe('result shape', () => {
    test('includes mode in result', async () => {
      const db = createMockDb([]);
      const service = new AccessService(db, null);

      const blocklist = await service.checkAccess(createInstance('blocklist'), 'u', 'w');
      expect(blocklist.mode).toBe('blocklist');

      const allowlist = await service.checkAccess(createInstance('allowlist'), 'u', 'w');
      expect(allowlist.mode).toBe('allowlist');

      const disabled = await service.checkAccess(createInstance('disabled'), 'u', 'w');
      expect(disabled.mode).toBe('disabled');
    });
  });
});

// ============================================================================
// Pure evaluation (opt-in ingest access journal, 0083)
// ============================================================================

describe('AccessService.evaluateAccess', () => {
  const cases: { name: string; mode: AccessMode; rules: AccessRule[]; user: string }[] = [
    { name: 'blocklist, no rule', mode: 'blocklist', rules: [], user: 'u1' },
    {
      name: 'blocklist, deny rule',
      mode: 'blocklist',
      rules: [createRule({ ruleType: 'deny', platformUserId: 'u1' })],
      user: 'u1',
    },
    { name: 'allowlist, no rule', mode: 'allowlist', rules: [], user: 'u1' },
    {
      name: 'allowlist, allow rule',
      mode: 'allowlist',
      rules: [createRule({ ruleType: 'allow', platformUserId: 'u1' })],
      user: 'u1',
    },
    {
      name: 'allowlist, phone pattern',
      mode: 'allowlist',
      rules: [createRule({ ruleType: 'allow', phonePattern: '+55*' })],
      user: '5511999000001',
    },
  ];

  test('evaluateAccess returns the same decision as checkAccess and publishes no access event', async () => {
    for (const c of cases) {
      // Separate services and caches: a shared cache would let evaluateAccess
      // read checkAccess's cached result and prove nothing.
      const checkBus = createMockEventBus();
      const checked = await new AccessService(createMockDb(c.rules), checkBus, createMockCache()).checkAccess(
        createInstance(c.mode),
        c.user,
        'whatsapp',
      );

      const evalBus = createMockEventBus();
      const evalCache = createMockCache();
      const evaluated = await new AccessService(createMockDb(c.rules), evalBus, evalCache).evaluateAccess(
        createInstance(c.mode),
        c.user,
        'whatsapp',
      );

      expect({ case: c.name, ...evaluated }).toEqual({ case: c.name, ...checked });
      expect(evalBus.publish).not.toHaveBeenCalled();
      expect(evalCache.set).not.toHaveBeenCalled();
    }
  });

  test('disabled mode short-circuits without a DB read', async () => {
    const db = createMockDb([createRule({ ruleType: 'deny', platformUserId: 'u1' })]);
    const result = await new AccessService(db, null).evaluateAccess(createInstance('disabled'), 'u1', 'whatsapp');
    expect(result).toEqual({ allowed: true, reason: 'Access control disabled', mode: 'disabled' });
    expect(db.select).not.toHaveBeenCalled();
  });

  test('reads the checkAccess cache entry (same key) and never writes it', async () => {
    const cache = createMockCache();
    const db = createMockDb([]);
    const checker = new AccessService(db, null, cache);
    const cached = await checker.checkAccess(createInstance('allowlist'), 'u1', 'whatsapp');
    expect(cache.set).toHaveBeenCalledTimes(1);

    const evaluator = new AccessService(
      createMockDb([createRule({ ruleType: 'allow', platformUserId: 'u1' })]),
      null,
      cache,
    );
    const evaluated = await evaluator.evaluateAccess(createInstance('allowlist'), 'u1', 'whatsapp');
    expect(evaluated).toEqual(cached);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });
});

describe('runAccessFallbackChain', () => {
  const denied: CheckAccessResult = { allowed: false, reason: 'no', mode: 'allowlist' };
  const allowed: CheckAccessResult = { allowed: true, reason: 'yes', mode: 'allowlist' };

  test('tries primary, then participantAlt, then resolvedSenderPhone, in order', async () => {
    const calls: string[] = [];
    const fallbacks: string[] = [];
    const result = await runAccessFallbackChain(
      { primaryId: 'lid-1', participantAlt: '5511999000001', resolvedSenderPhone: '5511999000002' },
      async (id) => {
        calls.push(id);
        return denied;
      },
      (attempt, id) => fallbacks.push(`${attempt}:${id}`),
    );
    expect(calls).toEqual(['lid-1', '5511999000001', '5511999000002']);
    expect(fallbacks).toEqual(['participantAlt:5511999000001', 'resolvedSenderPhone:5511999000002']);
    expect(result).toBe(denied);
  });

  test('checks every id after an allowed answer, and reports a fallback only while denied', async () => {
    const calls: string[] = [];
    const fallbacks: string[] = [];
    const result = await runAccessFallbackChain(
      { primaryId: 'lid-1', participantAlt: '5511999000001', resolvedSenderPhone: '5511999000002' },
      async (id) => {
        calls.push(id);
        return id === '5511999000001' ? allowed : denied;
      },
      (attempt) => fallbacks.push(attempt),
    );
    expect(calls).toEqual(['lid-1', '5511999000001', '5511999000002']);
    expect(fallbacks).toEqual(['participantAlt']);
    expect(result).toBe(allowed);
  });

  test('disabled mode stops at the first answer', async () => {
    const calls: string[] = [];
    await runAccessFallbackChain({ primaryId: 'p', participantAlt: '5511999000001' }, async (id) => {
      calls.push(id);
      return { allowed: true, reason: 'off', mode: 'disabled' };
    });
    expect(calls).toEqual(['p']);
  });

  test('skips fallbacks that repeat an earlier id', async () => {
    const calls: string[] = [];
    await runAccessFallbackChain(
      { primaryId: '5511999000001', participantAlt: '5511999000001', resolvedSenderPhone: '5511999000001' },
      async (id) => {
        calls.push(id);
        return denied;
      },
    );
    expect(calls).toEqual(['5511999000001']);
  });

  test('accessFallbackCandidates keeps only phone-shaped fallbacks', () => {
    expect(
      accessFallbackCandidates({
        from: '100000001',
        rawPayload: { key: { participantAlt: '5511999000001@s.whatsapp.net' }, resolvedSenderPhone: '5511999000002' },
      }),
    ).toEqual({ primaryId: '100000001', participantAlt: '5511999000001', resolvedSenderPhone: '5511999000002' });
    expect(
      accessFallbackCandidates({ rawPayload: { key: { participantAlt: 'abc@lid' }, resolvedSenderPhone: '12' } }),
    ).toEqual({ primaryId: '', participantAlt: undefined, resolvedSenderPhone: undefined });
  });
});

describe('one access decision across all known sender ids', () => {
  const LID = '100000000000001';
  const PHONE = '5511999000001';
  const lidRule = (o: Partial<AccessRule>) => createRule({ id: 'lid', platformUserId: LID, ...o });
  const phoneRule = (o: Partial<AccessRule>) => createRule({ id: 'phone', platformUserId: PHONE, ...o });
  const allow = { ruleType: 'allow', action: 'allow' } as const;
  const senders = {
    participantAlt: { from: LID, rawPayload: { key: { participantAlt: `${PHONE}@s.whatsapp.net` } } },
    resolvedSenderPhone: { from: LID, rawPayload: { resolvedSenderPhone: PHONE } },
  };

  function setup(mode: AccessMode, rules: AccessRule[]) {
    const bus = createMockEventBus();
    // The query orders by priority, highest first; the mock returns what it is given.
    const service = new AccessService(
      createMockDb([...rules].sort((a, b) => b.priority - a.priority)),
      bus,
      createMockCache(),
    );
    const decide = (sender: { from: string; rawPayload?: unknown }, method: 'checkAccess' | 'evaluateAccess') =>
      runAccessFallbackChain(accessFallbackCandidates(sender), (id) =>
        service[method](createInstance(mode), id, 'whatsapp-baileys'),
      );
    const events = () =>
      (bus.publish as ReturnType<typeof mock>).mock.calls.map(([type, payload]) => [type, payload.platformUserId]);
    return { decide, events };
  }

  const cases: [string, AccessMode, AccessRule[], boolean, string | undefined][] = [
    ['deny on the phone', 'blocklist', [phoneRule({})], false, 'phone'],
    [
      'deny pattern on the phone',
      'blocklist',
      [phoneRule({ platformUserId: null, phonePattern: '+5511*' })],
      false,
      'phone',
    ],
    ['deny on the first id', 'blocklist', [lidRule({})], false, 'lid'],
    ['no rule', 'blocklist', [], true, undefined],
    ['equal priority, deny on the phone', 'blocklist', [lidRule(allow), phoneRule({})], false, 'phone'],
    ['equal priority, deny on the first id', 'blocklist', [lidRule({}), phoneRule(allow)], false, 'lid'],
    ['higher allow on the first id', 'blocklist', [lidRule({ ...allow, priority: 5 }), phoneRule({})], true, 'lid'],
    ['higher allow on the phone', 'blocklist', [lidRule({}), phoneRule({ ...allow, priority: 5 })], true, 'phone'],
    ['allow on the phone', 'allowlist', [phoneRule(allow)], true, 'phone'],
    [
      'allow pattern on the phone',
      'allowlist',
      [phoneRule({ ...allow, platformUserId: null, phonePattern: '+5511*' })],
      true,
      'phone',
    ],
    ['allow on the first id', 'allowlist', [lidRule(allow)], true, 'lid'],
    ['deny on the first id', 'allowlist', [lidRule({})], false, 'lid'],
    ['no rule', 'allowlist', [], false, undefined],
    ['equal priority, deny on the phone', 'allowlist', [lidRule(allow), phoneRule({})], false, 'phone'],
    ['higher deny on the first id', 'allowlist', [lidRule({ priority: 5 }), phoneRule(allow)], false, 'lid'],
    ['higher allow on the first id', 'allowlist', [lidRule({ ...allow, priority: 5 }), phoneRule({})], true, 'lid'],
  ];
  for (const [name, mode, rules, allowed, ruleId] of cases) {
    for (const [field, sender] of Object.entries(senders)) {
      test(`${mode}, ${name} (${field})`, async () => {
        for (const method of ['checkAccess', 'evaluateAccess'] as const) {
          const result = await setup(mode, rules).decide(sender, method);
          expect({ allowed: result.allowed, ruleId: result.rule?.id, mode: result.mode }).toEqual({
            allowed,
            ruleId,
            mode,
          });
        }
      });
    }
  }

  test('a sender with one id gets the same result and event as a direct check', async () => {
    for (const mode of ['blocklist', 'allowlist', 'disabled'] as const) {
      for (const rules of [[], [phoneRule({})], [phoneRule(allow)]]) {
        const chained = setup(mode, rules);
        const bus = createMockEventBus();
        const direct = await new AccessService(createMockDb(rules), bus).checkAccess(
          createInstance(mode),
          PHONE,
          'whatsapp-baileys',
        );
        expect(await chained.decide({ from: PHONE }, 'checkAccess')).toEqual(direct);
        expect(chained.events()).toEqual(
          (bus.publish as ReturnType<typeof mock>).mock.calls.map(([type, payload]) => [type, payload.platformUserId]),
        );
      }
    }
  });

  test('publishes one event, the one of the deciding id, and none again from the cache', async () => {
    for (const [mode, rules, event] of [
      ['allowlist', [lidRule(allow)], ['access.allowed', LID]],
      ['allowlist', [phoneRule(allow)], ['access.allowed', PHONE]],
      ['allowlist', [], ['access.denied', PHONE]],
      ['blocklist', [lidRule({}), phoneRule(allow)], ['access.denied', LID]],
      ['blocklist', [phoneRule({})], ['access.denied', PHONE]],
    ] as [AccessMode, AccessRule[], [string, string]][]) {
      const { decide, events } = setup(mode, rules);
      await decide(senders.participantAlt, 'checkAccess');
      expect(events()).toEqual([event]);
      await decide(senders.participantAlt, 'checkAccess');
      expect(events()).toEqual([event]);
    }
  });
});
