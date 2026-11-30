/**
 * Per-IP rate-limit keying behind a trusted proxy.
 *
 * With TRUSTED_PROXY_HEADER set, the bucket must be keyed on the hop the
 * trusted proxy wrote — the RIGHTMOST entry of an append-style header such as
 * X-Forwarded-For — never on the client-controlled leftmost hop, otherwise a
 * forged header lets a client pick its own bucket or evict a victim's.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { TenantKeyService } from '../../services/tenant-keys';
import type { TenantAuthContext } from '../../tenancy/auth-context';
import type { AppVariables } from '../../types';
import { budgetMiddleware, rateLimitMiddleware, resolveClientIp } from '../rate-limit';

describe('resolveClientIp', () => {
  test('single-value (overwrite-style) header is used as-is', () => {
    expect(resolveClientIp('203.0.113.7', '10.0.0.1')).toBe('203.0.113.7');
  });

  test('append-style header: the rightmost hop wins, not the client-controlled first hop', () => {
    expect(resolveClientIp('1.2.3.4, 198.51.100.9, 203.0.113.7', '10.0.0.1')).toBe('203.0.113.7');
  });

  test('whitespace and empty entries are tolerated', () => {
    expect(resolveClientIp(' 1.2.3.4 ,, 203.0.113.7 , ', '10.0.0.1')).toBe('203.0.113.7');
  });

  test('falls back to the socket peer address when no trusted header value is present', () => {
    expect(resolveClientIp(undefined, '10.0.0.1')).toBe('10.0.0.1');
  });

  test('an empty header value does not yield an empty identifier', () => {
    expect(resolveClientIp('', undefined)).toBeUndefined();
    expect(resolveClientIp(',', undefined)).toBeUndefined();
  });

  test('a hop that is not an IP literal yields no identifier instead of an attacker-shaped key', () => {
    // A port suffix would otherwise give every connection its own bucket.
    expect(resolveClientIp('1.1.1.1, 203.0.113.7:5678', '10.0.0.1')).toBeUndefined();
    expect(resolveClientIp('[::1]:8080', '10.0.0.1')).toBeUndefined();
    expect(resolveClientIp('not-an-address', '10.0.0.1')).toBeUndefined();
    expect(resolveClientIp('999.1.1.1', '10.0.0.1')).toBeUndefined();
    expect(resolveClientIp(undefined, 'garbage')).toBeUndefined();
  });

  test('IPv6 and IPv4-mapped IPv6 peers (what Bun reports on dual-stack sockets) are accepted', () => {
    expect(resolveClientIp(undefined, '::ffff:127.0.0.1')).toBe('::ffff:127.0.0.1');
    expect(resolveClientIp('2001:db8::1', undefined)).toBe('2001:db8::1');
  });
});

describe('rateLimitMiddleware behind a trusted proxy', () => {
  const originalHeader = process.env.TRUSTED_PROXY_HEADER;

  beforeEach(() => {
    process.env.TRUSTED_PROXY_HEADER = 'X-Forwarded-For';
  });

  afterEach(() => {
    if (originalHeader === undefined) Reflect.deleteProperty(process.env, 'TRUSTED_PROXY_HEADER');
    else process.env.TRUSTED_PROXY_HEADER = originalHeader;
  });

  function buildApp() {
    const app = new Hono<{ Variables: AppVariables }>();
    app.use('*', rateLimitMiddleware);
    app.get('/ping', (c) => c.json({ ok: true }));
    return app;
  }

  async function remaining(app: Hono<{ Variables: AppVariables }>, xff: string): Promise<number> {
    const res = await app.request('/ping', { headers: { 'X-Forwarded-For': xff } });
    expect(res.status).toBe(200);
    return Number(res.headers.get('X-RateLimit-Remaining'));
  }

  test('requests that differ only in the forged first hop share one bucket', async () => {
    const app = buildApp();
    // Unique trusted hop per test run so the module-global store cannot bleed
    // state in from other tests.
    const trustedHop = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;

    const first = await remaining(app, `1.1.1.1, ${trustedHop}`);
    const second = await remaining(app, `2.2.2.2, ${trustedHop}`);

    expect(second).toBe(first - 1);
  });

  test('requests from different trusted hops are keyed separately', async () => {
    const app = buildApp();
    const hopA = `198.51.100.${Math.floor(Math.random() * 100) + 1}`;
    const hopB = `198.51.100.${Math.floor(Math.random() * 100) + 101}`;

    const firstA = await remaining(app, `1.1.1.1, ${hopA}`);
    const firstB = await remaining(app, `1.1.1.1, ${hopB}`);

    // Same forged first hop, different trusted hop: B is a fresh window, not
    // one request behind A.
    expect(firstB).toBe(firstA);
  });
});

describe('per-key rateLimit, category limiters, and budget enforcement (omni-F2)', () => {
  const savedFlag = process.env.OMNI_MULTITENANCY_ENABLED;

  afterEach(() => {
    if (savedFlag === undefined) Reflect.deleteProperty(process.env, 'OMNI_MULTITENANCY_ENABLED');
    else process.env.OMNI_MULTITENANCY_ENABLED = savedFlag;
  });

  test('rateLimitMiddleware enforces per-key rateLimit instead of global 1000', async () => {
    const keyId = `key-${crypto.randomUUID()}`;
    const app = new Hono<{ Variables: AppVariables }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', {
        id: keyId,
        name: 'tight-key',
        scopes: ['*'],
        instanceIds: null,
        expiresAt: null,
        rateLimit: 2,
      });
      await next();
    });
    app.use('*', rateLimitMiddleware);
    app.get('/ping', (c) => c.json({ ok: true }));

    const r1 = await app.request('/ping');
    expect(r1.status).toBe(200);
    expect(r1.headers.get('X-RateLimit-Limit')).toBe('2');
    expect(r1.headers.get('X-RateLimit-Remaining')).toBe('1');

    const r2 = await app.request('/ping');
    expect(r2.status).toBe(200);
    expect(r2.headers.get('X-RateLimit-Limit')).toBe('2');
    expect(r2.headers.get('X-RateLimit-Remaining')).toBe('0');

    const r3 = await app.request('/ping');
    expect(r3.status).toBe(429);
    expect(r3.headers.get('X-RateLimit-Limit')).toBe('2');
    expect(r3.headers.get('X-RateLimit-Remaining')).toBe('0');
    const body = (await r3.json()) as { error: { code: string; details: { limit: number } } };
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.details.limit).toBe(2);
  });

  test('rateLimitMiddleware fails closed when per-key rateLimit is 0', async () => {
    const keyId = `key-${crypto.randomUUID()}`;
    const app = new Hono<{ Variables: AppVariables }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', {
        id: keyId,
        name: 'zero-limit-key',
        scopes: ['*'],
        instanceIds: null,
        expiresAt: null,
        rateLimit: 0,
      });
      await next();
    });
    app.use('*', rateLimitMiddleware);
    app.get('/ping', (c) => c.json({ ok: true }));

    const r1 = await app.request('/ping');
    expect(r1.status).toBe(429);
    expect(r1.headers.get('X-RateLimit-Limit')).toBe('0');
    expect(r1.headers.get('X-RateLimit-Remaining')).toBe('0');
  });

  test('createApp enforces per-key rateLimit, category limiters (instances=30, messages=60), and no outer header overwrite', async () => {
    const { createApp } = await import('../../app');
    const fakeDb = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ execute: async () => [] }),
    } as never;
    const { app, services } = createApp(fakeDb, null, null, null);
    (services.audit as unknown as { log: () => Promise<void> }).log = async () => {};
    (services.turns as unknown as { getOpenByApiKey: () => Promise<null> }).getOpenByApiKey = async () => null;

    const tightKeyId = `tight-${crypto.randomUUID()}`;
    const defaultInstKeyId = `inst-${crypto.randomUUID()}`;
    const defaultMsgKeyId = `msg-${crypto.randomUUID()}`;
    const highLimitKeyId = `high-${crypto.randomUUID()}`;

    (services.apiKeys as unknown as { validate: (k: string) => Promise<unknown> }).validate = async (k: string) => {
      if (k === 'tight-key') {
        return {
          id: tightKeyId,
          name: 'tight',
          scopes: ['*'],
          instanceIds: null,
          rateLimit: 2,
          profile: null,
          chatAllowlist: [],
          instanceAllowlist: [],
          outboundRecipientAllowlist: [],
          profileOverrides: null,
        };
      }
      if (k === 'default-inst-key') {
        return {
          id: defaultInstKeyId,
          name: 'inst',
          scopes: ['*'],
          instanceIds: null,
          rateLimit: null,
          profile: null,
          chatAllowlist: [],
          instanceAllowlist: [],
          outboundRecipientAllowlist: [],
          profileOverrides: null,
        };
      }
      if (k === 'default-msg-key') {
        return {
          id: defaultMsgKeyId,
          name: 'msg',
          scopes: ['*'],
          instanceIds: null,
          rateLimit: null,
          profile: null,
          chatAllowlist: [],
          instanceAllowlist: [],
          outboundRecipientAllowlist: [],
          profileOverrides: null,
        };
      }
      if (k === 'high-limit-key') {
        return {
          id: highLimitKeyId,
          name: 'high',
          scopes: ['*'],
          instanceIds: null,
          rateLimit: 200,
          profile: null,
          chatAllowlist: [],
          instanceAllowlist: [],
          outboundRecipientAllowlist: [],
          profileOverrides: null,
        };
      }
      return null;
    };
    (services.instances as unknown as { list: () => Promise<unknown> }).list = async () => ({
      items: [],
      hasMore: false,
      cursor: undefined,
    });
    (services.messages as unknown as { list: () => Promise<unknown>; count: () => Promise<number> }).list =
      async () => ({
        items: [],
        hasMore: false,
        cursor: undefined,
      });
    (services.messages as unknown as { count: () => Promise<number> }).count = async () => 0;

    // 1. Per-key rateLimit=2 on general route (/api/v2/auth/validate)
    for (let i = 0; i < 2; i++) {
      const res = await app.request('/api/v2/auth/validate', {
        method: 'POST',
        headers: { 'x-api-key': 'tight-key' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('X-RateLimit-Limit')).toBe('2');
    }
    const tightBlocked = await app.request('/api/v2/auth/validate', {
      method: 'POST',
      headers: { 'x-api-key': 'tight-key' },
    });
    expect(tightBlocked.status).toBe(429);
    expect(tightBlocked.headers.get('X-RateLimit-Limit')).toBe('2');

    // 2. Category limiter on /api/v2/instances (30/min) — outer general limiter must NOT overwrite headers to 1000
    for (let i = 0; i < 30; i++) {
      const res = await app.request('/api/v2/instances', { headers: { 'x-api-key': 'default-inst-key' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('X-RateLimit-Limit')).toBe('30');
    }
    const instBlocked = await app.request('/api/v2/instances', { headers: { 'x-api-key': 'default-inst-key' } });
    expect(instBlocked.status).toBe(429);
    expect(instBlocked.headers.get('X-RateLimit-Limit')).toBe('30');
    expect(instBlocked.headers.get('X-RateLimit-Remaining')).toBe('0');

    // 3. Math.min(categoryLimit=30, keyLimit=200) === 30 on /api/v2/instances
    for (let i = 0; i < 30; i++) {
      const res = await app.request('/api/v2/instances', { headers: { 'x-api-key': 'high-limit-key' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('X-RateLimit-Limit')).toBe('30');
    }
    const highBlocked = await app.request('/api/v2/instances', { headers: { 'x-api-key': 'high-limit-key' } });
    expect(highBlocked.status).toBe(429);
    expect(highBlocked.headers.get('X-RateLimit-Limit')).toBe('30');

    // 4. Category limiter on /api/v2/messages (60/min)
    for (let i = 0; i < 60; i++) {
      const res = await app.request('/api/v2/messages', { headers: { 'x-api-key': 'default-msg-key' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('X-RateLimit-Limit')).toBe('60');
    }
    const msgBlocked = await app.request('/api/v2/messages', { headers: { 'x-api-key': 'default-msg-key' } });
    expect(msgBlocked.status).toBe(429);
    expect(msgBlocked.headers.get('X-RateLimit-Limit')).toBe('60');
    expect(msgBlocked.headers.get('X-RateLimit-Remaining')).toBe('0');
  });

  test('createApp enforces durable cumulative tenant key budget on mutations, exempts reads, and survives restarts', async () => {
    process.env.OMNI_MULTITENANCY_ENABLED = 'true';
    const { createApp } = await import('../../app');

    // Shared durable store backing two separate createApp() instances (simulates API restart / multi-process)
    const durableUsage = new Map<string, number>();
    const lineageBudget2 = `lin-${crypto.randomUUID()}`;
    const lineageBudget0 = `lin-${crypto.randomUUID()}`;
    const lineageFailing = `lin-${crypto.randomUUID()}`;
    let createCalls = 0;
    let listCalls = 0;

    function buildTestApp() {
      const txStub = {
        execute: async () => [],
        insert: () => ({ values: async () => [] }),
      };
      const fakeDb = {
        transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(txStub),
        insert: () => ({ values: async () => [] }),
      } as never;
      const { app, services } = createApp(fakeDb, null, null, null);
      (services.audit as unknown as { log: () => Promise<void> }).log = async () => {};
      (services.turns as unknown as { getOpenByApiKey: () => Promise<null> }).getOpenByApiKey = async () => null;
      (services.instances as unknown as { list: () => Promise<unknown>; create: () => Promise<unknown> }).list =
        async () => {
          listCalls++;
          return { items: [], hasMore: false, cursor: undefined };
        };
      (services.instances as unknown as { create: () => Promise<unknown> }).create = async () => {
        createCalls++;
        return {
          id: '22222222-2222-4222-8222-222222222222',
          name: 'created',
          channel: 'whatsapp-baileys',
          isActive: true,
        };
      };
      (
        services.tenantKeys as unknown as {
          reserveBudgetUnit: (
            actor: TenantAuthContext,
            limit: number,
          ) => Promise<{ allowed: boolean; used: number; limit: number }>;
          getBudgetUsed: (actor: TenantAuthContext) => Promise<number | null>;
        }
      ).reserveBudgetUnit = async (actor, limit) => {
        if (actor.tenantKeyLineageId === lineageFailing) {
          throw new Error('database unavailable');
        }
        const current = durableUsage.get(actor.tenantKeyLineageId) ?? 0;
        if (current >= limit) {
          return { allowed: false, used: current, limit };
        }
        const next = current + 1;
        durableUsage.set(actor.tenantKeyLineageId, next);
        return { allowed: true, used: next, limit };
      };
      (
        services.tenantKeys as unknown as {
          getBudgetUsed: (actor: TenantAuthContext) => Promise<number | null>;
        }
      ).getBudgetUsed = async (actor) => durableUsage.get(actor.tenantKeyLineageId) ?? 0;

      (
        services.requestAuthenticator as unknown as {
          authenticate: (input: { secret: string; requestId: string }) => Promise<unknown>;
          release: () => void;
        }
      ).authenticate = async ({ secret, requestId }) => {
        const isZero = secret === 'tenant-zero-budget';
        const isFailing = secret === 'tenant-db-fail';
        const lineageId = isZero ? lineageBudget0 : isFailing ? lineageFailing : lineageBudget2;
        return {
          ok: true,
          tenantSource: 'credential',
          context: {
            credentialClass: 'tenant',
            requestId,
            principalId: 'p-1',
            credentialId: `cred-${lineageId}`,
            tenantId: '11111111-1111-4111-8111-111111111111',
            tenantSlug: 'tenant-a',
            actorRole: 'tenant-admin',
            scopes: ['tenant:*'],
            membershipId: 'm-1',
            resourceConstraints: {},
            expiresAt: null,
            rateLimit: null,
            budget: isZero ? 0 : 2,
            delegationDepth: 0,
            rootKeyId: lineageId,
            policyVersion: 1,
            revocationEpoch: 1,
            tenantKeyLineageId: lineageId,
          },
        };
      };
      return app;
    }

    const appProcess1 = buildTestApp();
    const postInstance = (app: typeof appProcess1, key: string) =>
      app.request('/api/v2/instances', {
        method: 'POST',
        headers: { 'x-api-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'test-inst', channel: 'whatsapp-baileys' }),
      });

    // Safe read requests (GET) and read-only /auth/validate do NOT consume budget
    for (let i = 0; i < 5; i++) {
      const readRes = await appProcess1.request('/api/v2/instances', { headers: { 'x-api-key': 'tenant-budget-2' } });
      expect(readRes.status).toBe(200);
    }
    const validateRes = await appProcess1.request('/api/v2/auth/validate', {
      method: 'POST',
      headers: { 'x-api-key': 'tenant-budget-2' },
    });
    expect(validateRes.status).toBe(200);
    expect(listCalls).toBe(5);
    expect(durableUsage.get(lineageBudget2) ?? 0).toBe(0);

    // Mutating request #1 on process 1 consumes unit 1/2
    const r1 = await postInstance(appProcess1, 'tenant-budget-2');
    expect(r1.status).toBe(201);
    expect(r1.headers.get('X-Budget-Limit')).toBe('2');
    expect(r1.headers.get('X-Budget-Remaining')).toBe('1');

    // Simulate API restart (brand new createApp instance reading the same durable store)
    const appProcess2 = buildTestApp();

    // Mutating request #2 on process 2 consumes unit 2/2
    const r2 = await postInstance(appProcess2, 'tenant-budget-2');
    expect(r2.status).toBe(201);
    expect(r2.headers.get('X-Budget-Limit')).toBe('2');
    expect(r2.headers.get('X-Budget-Remaining')).toBe('0');

    // Mutating request #3 on process 2 fails closed with 402 BUDGET_EXCEEDED
    const callsBeforeBlocked = createCalls;
    const r3 = await postInstance(appProcess2, 'tenant-budget-2');
    expect(r3.status).toBe(402);
    expect(r3.headers.get('X-Budget-Limit')).toBe('2');
    expect(r3.headers.get('X-Budget-Remaining')).toBe('0');
    const body3 = (await r3.json()) as { error: { code: string } };
    expect(body3.error.code).toBe('BUDGET_EXCEEDED');
    expect(createCalls).toBe(callsBeforeBlocked);

    // Ordinary GET reads STILL succeed even after mutating budget is exhausted
    const readAfterExhausted = await appProcess2.request('/api/v2/instances', {
      headers: { 'x-api-key': 'tenant-budget-2' },
    });
    expect(readAfterExhausted.status).toBe(200);

    // budget <= 0 fails closed immediately on mutating request 1
    const rZero = await postInstance(appProcess2, 'tenant-zero-budget');
    expect(rZero.status).toBe(402);
    expect(rZero.headers.get('X-Budget-Limit')).toBe('0');
    expect(rZero.headers.get('X-Budget-Remaining')).toBe('0');
    expect(createCalls).toBe(callsBeforeBlocked);

    // DB/reservation failure fails closed (503) WITHOUT admitting the request
    const rDbFail = await postInstance(appProcess2, 'tenant-db-fail');
    expect(rDbFail.status).toBe(503);
    const bodyDbFail = (await rDbFail.json()) as { error: { code: string } };
    expect(bodyDbFail.error.code).toBe('BUDGET_CHECK_FAILED');
    expect(createCalls).toBe(callsBeforeBlocked);
  });

  test('budgetMiddleware reports live X-Budget-Remaining after concurrent reservations', async () => {
    let used = 0;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let resumeFirst!: () => void;
    const holdFirst = new Promise<void>((resolve) => {
      resumeFirst = resolve;
    });

    const app = new Hono<{ Variables: AppVariables }>();
    app.use('*', async (c, next) => {
      c.set('authContext', {
        credentialClass: 'tenant',
        requestId: crypto.randomUUID(),
        principalId: 'p-1',
        credentialId: 'cred-1',
        tenantId: '11111111-1111-4111-8111-111111111111',
        actorRole: 'tenant-admin',
        scopes: ['tenant:*'],
        membershipId: 'm-1',
        resourceConstraints: {},
        expiresAt: null,
        rateLimit: null,
        budget: 2,
        delegationDepth: 0,
        rootKeyId: 'lin-concurrent',
        policyVersion: 1,
        revocationEpoch: 1,
        tenantKeyLineageId: 'lin-concurrent',
      });
      c.set('services', {
        tenantKeys: {
          reserveBudgetUnit: async (_actor: TenantAuthContext, limit: number) => {
            if (used >= limit) return { allowed: false, used, limit };
            used += 1;
            return { allowed: true, used, limit };
          },
          getBudgetUsed: async () => used,
        },
      } as never);
      await next();
    });
    app.use('*', budgetMiddleware);
    app.post('/action/:slot', async (c) => {
      if (c.req.param('slot') === 'a') {
        releaseFirst();
        await holdFirst;
      }
      return c.json({ ok: true });
    });

    const reqA = app.request('/action/a', { method: 'POST' });
    await firstEntered;
    const resB = await app.request('/action/b', { method: 'POST' });
    expect(resB.status).toBe(200);
    expect(resB.headers.get('X-Budget-Remaining')).toBe('0');

    resumeFirst();
    const resA = await reqA;
    expect(resA.status).toBe(200);
    // Request A must reflect B's concurrent reservation (0 remaining, not stale 1)
    expect(resA.headers.get('X-Budget-Remaining')).toBe('0');

    const resC = await app.request('/action/c', { method: 'POST' });
    expect(resC.status).toBe(402);
  });

  test('rateLimitMiddleware does not publish an expired window after a slow handler finishes past resetAt', async () => {
    let fakeNow = 1_700_000_000_000;
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);

    let enteredSlow!: () => void;
    const slowReady = new Promise<void>((resolve) => {
      enteredSlow = resolve;
    });
    let releaseSlow!: () => void;
    const holdSlow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const keyId = `slow-window-${crypto.randomUUID()}`;
    const app = new Hono<{ Variables: AppVariables }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', {
        id: keyId,
        name: 'slow-test',
        scopes: ['*'],
        instanceIds: null,
        expiresAt: null,
        rateLimit: 5,
      });
      await next();
    });
    app.use('*', rateLimitMiddleware);
    app.post('/slow', async (c) => {
      enteredSlow();
      await holdSlow;
      return c.json({ ok: true });
    });
    app.post('/fast', (c) => c.json({ ok: true }));

    try {
      const slowReq = app.request('/slow', { method: 'POST' });
      await slowReady;

      // Advance clock past the 60s window reset and open a fresh window with /fast
      const oldResetSec = Math.ceil((fakeNow + 60_000) / 1000);
      fakeNow += 65_000;
      const newResetSec = Math.ceil((fakeNow + 60_000) / 1000);

      const fastRes = await app.request('/fast', { method: 'POST' });
      expect(fastRes.status).toBe(200);
      expect(fastRes.headers.get('X-RateLimit-Reset')).toBe(String(newResetSec));
      expect(fastRes.headers.get('X-RateLimit-Remaining')).toBe('4');

      // Now let the slow request finish: it must publish the active window (not oldResetSec)
      // and must NOT increment the new window's counter.
      releaseSlow();
      const slowRes = await slowReq;
      expect(slowRes.status).toBe(200);
      expect(slowRes.headers.get('X-RateLimit-Reset')).toBe(String(newResetSec));
      expect(slowRes.headers.get('X-RateLimit-Reset')).not.toBe(String(oldResetSec));
      expect(slowRes.headers.get('X-RateLimit-Remaining')).toBe('4');
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('TenantKeyService.reserveBudgetUnit atomically enforces budget_used < limit and getBudgetUsed reads latest count', async () => {
    let budgetUsed = 0;
    const budgetLimit = 2;
    const executedStatements: unknown[] = [];

    const mockDb = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
        const tx = {
          execute: async (stmt: unknown) => {
            executedStatements.push(stmt);
            return [];
          },
          update: () => ({
            set: () => ({
              where: () => ({
                returning: async () => {
                  if (budgetUsed < budgetLimit) {
                    budgetUsed += 1;
                    return [{ budgetUsed }];
                  }
                  return [];
                },
              }),
            }),
          }),
          select: () => ({
            from: () => ({
              where: () => ({
                limit: async () => [{ budgetUsed }],
              }),
            }),
          }),
        };
        return fn(tx);
      },
    };

    const svc = new TenantKeyService(mockDb as never);
    const actor: TenantAuthContext = {
      credentialClass: 'tenant',
      requestId: 'req-1',
      principalId: 'p-1',
      credentialId: 'c-1',
      tenantId: '11111111-1111-4111-8111-111111111111',
      actorRole: 'tenant-admin',
      scopes: ['tenant:*'],
      membershipId: 'm-1',
      resourceConstraints: {},
      expiresAt: null,
      rateLimit: null,
      budget: 2,
      delegationDepth: 0,
      rootKeyId: 'lin-1',
      policyVersion: 1,
      revocationEpoch: 1,
      tenantKeyLineageId: 'lin-1',
    };

    expect(await svc.reserveBudgetUnit(actor, 2)).toEqual({ allowed: true, used: 1, limit: 2 });
    expect(await svc.getBudgetUsed(actor)).toBe(1);
    expect(await svc.reserveBudgetUnit(actor, 2)).toEqual({ allowed: true, used: 2, limit: 2 });
    expect(await svc.reserveBudgetUnit(actor, 2)).toEqual({ allowed: false, used: 2, limit: 2 });
    // Confirms each operation opened an RLS-stamped tenant transaction (`set_config`)
    expect(executedStatements.length).toBe(4);
  });
});
