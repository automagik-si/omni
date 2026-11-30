/**
 * Regression tests for `omni-F7`: real cursor pagination on
 * `GET /instances/:id/groups` and `GET /instances/:id/contacts` (both plugin-backed
 * and `platform_identities` DB fallback).
 */

import { describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { PersonService, decodeIdentityCursor, encodeIdentityCursor } from '../../../services/persons';
import type { AppVariables } from '../../../types';
import { instancesRoutes } from '../instances';

const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';

interface MockOptions {
  channel?: string;
  groups?: Array<{ externalId: string; name: string }>;
  contacts?: Array<{ platformUserId: string; name: string; isGroup: boolean }>;
  identitiesPage?: {
    items: Array<{
      platformUserId: string;
      platformUsername: string;
      profilePicUrl: string | null;
      profileData: Record<string, unknown>;
    }>;
    hasMore: boolean;
    cursor?: string;
  };
}

function mountInstancesApp(opts: MockOptions = {}) {
  const fetchContactsCalls: Array<{ instanceId: string; options: Record<string, unknown> }> = [];
  const listIdentitiesCalls: Array<{ instanceId: string; options: { limit?: number; cursor?: string } }> = [];

  const plugin = {
    fetchGroups: mock(async () => ({
      totalFetched: opts.groups?.length ?? 0,
      groups: opts.groups ?? [],
    })),
    fetchContacts: mock(async (instanceId: string, options: Record<string, unknown>) => {
      fetchContactsCalls.push({ instanceId, options });
      const all = opts.contacts ?? [];
      const cap = typeof options.limit === 'number' ? options.limit : all.length;
      const sliced = all.slice(0, cap);
      return {
        totalFetched: sliced.length,
        contacts: sliced,
      };
    }),
  };

  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', { id: 'key-1', name: 'test', scopes: ['*'], instanceIds: null, expiresAt: null } as never);
    c.set('channelRegistry', { get: () => plugin } as never);
    c.set('services', {
      instances: {
        getById: async () => ({ id: INSTANCE_ID, channel: opts.channel ?? 'whatsapp-baileys' }),
      },
      persons: {
        listIdentitiesByInstance: async (instanceId: string, options: { limit?: number; cursor?: string }) => {
          listIdentitiesCalls.push({ instanceId, options });
          return opts.identitiesPage ?? { items: [], hasMore: false, cursor: undefined };
        },
      },
    } as never);
    await next();
  });
  app.route('/instances', instancesRoutes);

  return { app, fetchContactsCalls, listIdentitiesCalls };
}

describe('omni-F7: GET /instances/:id/groups and /contacts cursor pagination', () => {
  test('GET /instances/:id/groups paginates all 5 groups across 3 pages and clears cursor on final page', async () => {
    const groups = [1, 2, 3, 4, 5].map((i) => ({ externalId: `g-${i}`, name: `Group ${i}` }));
    const { app } = mountInstancesApp({ groups });

    const r1 = await app.request(`/instances/${INSTANCE_ID}/groups?limit=2`);
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as {
      items: Array<{ externalId: string }>;
      meta: { totalFetched: number; totalMatched: number; hasMore: boolean; cursor?: string };
    };
    expect(b1.items.map((g) => g.externalId)).toEqual(['g-1', 'g-2']);
    expect(b1.meta.hasMore).toBe(true);
    expect(typeof b1.meta.cursor).toBe('string');
    expect(b1.meta.totalMatched).toBe(5);

    const r2 = await app.request(
      `/instances/${INSTANCE_ID}/groups?limit=2&cursor=${encodeURIComponent(b1.meta.cursor as string)}`,
    );
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as typeof b1;
    expect(b2.items.map((g) => g.externalId)).toEqual(['g-3', 'g-4']);
    expect(b2.meta.hasMore).toBe(true);
    expect(typeof b2.meta.cursor).toBe('string');
    expect(b2.meta.cursor).not.toBe(b1.meta.cursor);

    const r3 = await app.request(
      `/instances/${INSTANCE_ID}/groups?limit=2&cursor=${encodeURIComponent(b2.meta.cursor as string)}`,
    );
    expect(r3.status).toBe(200);
    const b3 = (await r3.json()) as typeof b1;
    expect(b3.items.map((g) => g.externalId)).toEqual(['g-5']);
    expect(b3.meta.hasMore).toBe(false);
    expect(b3.meta.cursor).toBeUndefined();
  });

  test('GET /instances/:id/groups rejects malformed cursors with 400 INVALID_CURSOR', async () => {
    const groups = [{ externalId: 'g-1', name: 'Group 1' }];
    const { app } = mountInstancesApp({ groups });
    const negativeOffset = Buffer.from(JSON.stringify({ offset: -1 })).toString('base64url');

    for (const badCursor of ['garbage', negativeOffset]) {
      const res = await app.request(`/instances/${INSTANCE_ID}/groups?cursor=${encodeURIComponent(badCursor)}`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('INVALID_CURSOR');
    }
  });

  test('GET /instances/:id/contacts paginates plugin-backed contacts across pages and rejects malformed cursor', async () => {
    const contacts = [1, 2, 3, 4, 5].map((i) => ({
      platformUserId: `c-${i}@s.whatsapp.net`,
      name: `Contact ${i}`,
      isGroup: false,
    }));
    const { app } = mountInstancesApp({ contacts });

    const r1 = await app.request(`/instances/${INSTANCE_ID}/contacts?limit=2`);
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as {
      items: Array<{ platformUserId: string }>;
      meta: { hasMore: boolean; cursor?: string };
    };
    expect(b1.items.map((c) => c.platformUserId)).toEqual(['c-1@s.whatsapp.net', 'c-2@s.whatsapp.net']);
    expect(b1.meta.hasMore).toBe(true);
    expect(typeof b1.meta.cursor).toBe('string');

    const r2 = await app.request(
      `/instances/${INSTANCE_ID}/contacts?limit=2&cursor=${encodeURIComponent(b1.meta.cursor as string)}`,
    );
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as typeof b1;
    expect(b2.items.map((c) => c.platformUserId)).toEqual(['c-3@s.whatsapp.net', 'c-4@s.whatsapp.net']);
    expect(b2.meta.hasMore).toBe(true);
    expect(typeof b2.meta.cursor).toBe('string');

    const r3 = await app.request(
      `/instances/${INSTANCE_ID}/contacts?limit=2&cursor=${encodeURIComponent(b2.meta.cursor as string)}`,
    );
    expect(r3.status).toBe(200);
    const b3 = (await r3.json()) as typeof b1;
    expect(b3.items.map((c) => c.platformUserId)).toEqual(['c-5@s.whatsapp.net']);
    expect(b3.meta.hasMore).toBe(false);
    expect(b3.meta.cursor).toBeUndefined();

    const bad = await app.request(`/instances/${INSTANCE_ID}/contacts?cursor=garbage`);
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { error: { code: string } };
    expect(badBody.error.code).toBe('INVALID_CURSOR');
  });

  test('GET /instances/:id/contacts paginates Discord contacts across Page 1, 2, and 3 without truncation', async () => {
    const contacts = [1, 2, 3, 4, 5].map((i) => ({
      platformUserId: `user-${i}`,
      name: `User ${i}`,
      isGroup: false,
    }));
    const { app, fetchContactsCalls } = mountInstancesApp({ channel: 'discord', contacts });

    const r1 = await app.request(`/instances/${INSTANCE_ID}/contacts?guildId=111222&limit=2`);
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as {
      items: Array<{ platformUserId: string }>;
      meta: { hasMore: boolean; cursor?: string };
    };
    expect(b1.items.map((c) => c.platformUserId)).toEqual(['user-1', 'user-2']);
    expect(b1.meta.hasMore).toBe(true);
    expect(typeof b1.meta.cursor).toBe('string');
    expect(fetchContactsCalls[0]?.options).toEqual({ guildId: '111222', limit: 3 });

    const r2 = await app.request(
      `/instances/${INSTANCE_ID}/contacts?guildId=111222&limit=2&cursor=${encodeURIComponent(b1.meta.cursor as string)}`,
    );
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as typeof b1;
    expect(b2.items.map((c) => c.platformUserId)).toEqual(['user-3', 'user-4']);
    expect(b2.meta.hasMore).toBe(true);
    expect(typeof b2.meta.cursor).toBe('string');
    expect(fetchContactsCalls[1]?.options).toEqual({ guildId: '111222', limit: 5 });

    const r3 = await app.request(
      `/instances/${INSTANCE_ID}/contacts?guildId=111222&limit=2&cursor=${encodeURIComponent(b2.meta.cursor as string)}`,
    );
    expect(r3.status).toBe(200);
    const b3 = (await r3.json()) as typeof b1;
    expect(b3.items.map((c) => c.platformUserId)).toEqual(['user-5']);
    expect(b3.meta.hasMore).toBe(false);
    expect(b3.meta.cursor).toBeUndefined();
    expect(fetchContactsCalls[2]?.options).toEqual({ guildId: '111222', limit: 7 });
  });

  test('GET /instances/:id/contacts fetches 1000 for Discord when search or excludeGroups is set and caps lookahead at 1000', async () => {
    const contacts = [
      { platformUserId: 'user-1', name: 'Group 1', isGroup: true },
      { platformUserId: 'user-2', name: 'Group 2', isGroup: true },
      { platformUserId: 'user-3', name: 'Group 3', isGroup: true },
      { platformUserId: 'user-4', name: 'Alpha', isGroup: false },
      { platformUserId: 'user-5', name: 'Target Person', isGroup: false },
    ];
    const { app, fetchContactsCalls } = mountInstancesApp({ channel: 'discord', contacts });

    const searchRes = await app.request(
      `/instances/${INSTANCE_ID}/contacts?guildId=111222&limit=2&search=${encodeURIComponent('Target')}`,
    );
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      items: Array<{ platformUserId: string }>;
      meta: { hasMore: boolean; cursor?: string };
    };
    expect(searchBody.items.map((c) => c.platformUserId)).toEqual(['user-5']);
    expect(searchBody.meta.hasMore).toBe(false);
    expect(fetchContactsCalls[0]?.options).toEqual({ guildId: '111222', limit: 1000 });

    const excludeRes = await app.request(
      `/instances/${INSTANCE_ID}/contacts?guildId=111222&limit=2&excludeGroups=true`,
    );
    expect(excludeRes.status).toBe(200);
    const excludeBody = (await excludeRes.json()) as typeof searchBody;
    expect(excludeBody.items.map((c) => c.platformUserId)).toEqual(['user-4', 'user-5']);
    expect(excludeBody.meta.hasMore).toBe(false);
    expect(fetchContactsCalls[1]?.options).toEqual({ guildId: '111222', limit: 1000 });

    const capRes = await app.request(`/instances/${INSTANCE_ID}/contacts?guildId=111222&limit=1000`);
    expect(capRes.status).toBe(200);
    expect(fetchContactsCalls[2]?.options).toEqual({ guildId: '111222', limit: 1000 });

    const cursorAt998 = Buffer.from(JSON.stringify({ offset: 998 })).toString('base64url');
    const offsetCapRes = await app.request(
      `/instances/${INSTANCE_ID}/contacts?guildId=111222&limit=5&cursor=${encodeURIComponent(cursorAt998)}`,
    );
    expect(offsetCapRes.status).toBe(200);
    expect(fetchContactsCalls[3]?.options).toEqual({ guildId: '111222', limit: 1000 });
  });

  test('GET /instances/:id/contacts honors excludeGroups=false and rejects invalid boolean values', async () => {
    const contacts = [
      { platformUserId: 'group-1', name: 'Group 1', isGroup: true },
      { platformUserId: 'user-1', name: 'User 1', isGroup: false },
    ];
    const { app, fetchContactsCalls } = mountInstancesApp({ channel: 'discord', contacts });

    const r1 = await app.request(`/instances/${INSTANCE_ID}/contacts?guildId=111222&limit=1&excludeGroups=false`);
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as {
      items: Array<{ platformUserId: string; isGroup: boolean }>;
      meta: { hasMore: boolean; cursor?: string; totalMatched: number };
    };
    expect(b1.items.map((c) => c.platformUserId)).toEqual(['group-1']);
    expect(b1.meta.hasMore).toBe(true);
    expect(typeof b1.meta.cursor).toBe('string');
    expect(fetchContactsCalls[0]?.options).toEqual({ guildId: '111222', limit: 2 });

    const r2 = await app.request(
      `/instances/${INSTANCE_ID}/contacts?guildId=111222&limit=1&excludeGroups=false&cursor=${encodeURIComponent(b1.meta.cursor as string)}`,
    );
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as typeof b1;
    expect(b2.items.map((c) => c.platformUserId)).toEqual(['user-1']);
    expect(b2.meta.hasMore).toBe(false);
    expect(b2.meta.cursor).toBeUndefined();
    expect(fetchContactsCalls[1]?.options).toEqual({ guildId: '111222', limit: 3 });

    const badRes = await app.request(`/instances/${INSTANCE_ID}/contacts?guildId=111222&limit=1&excludeGroups=invalid`);
    expect(badRes.status).toBe(400);
    expect(fetchContactsCalls).toHaveLength(2);
  });

  test('empty cursor (?cursor=) is treated as first page on groups, plugin contacts, and DB fallback contacts', async () => {
    const groups = [1, 2, 3].map((i) => ({ externalId: `g-${i}`, name: `Group ${i}` }));
    const contacts = [1, 2, 3].map((i) => ({ platformUserId: `u-${i}`, name: `User ${i}`, isGroup: false }));

    const { app: groupsApp } = mountInstancesApp({ groups });
    const gRes = await groupsApp.request(`/instances/${INSTANCE_ID}/groups?limit=2&cursor=`);
    expect(gRes.status).toBe(200);
    const gBody = (await gRes.json()) as { items: Array<{ externalId: string }>; meta: { hasMore: boolean } };
    expect(gBody.items.map((g) => g.externalId)).toEqual(['g-1', 'g-2']);
    expect(gBody.meta.hasMore).toBe(true);

    const { app: contactsApp } = mountInstancesApp({ contacts });
    const cRes = await contactsApp.request(`/instances/${INSTANCE_ID}/contacts?limit=2&cursor=`);
    expect(cRes.status).toBe(200);
    const cBody = (await cRes.json()) as { items: Array<{ platformUserId: string }>; meta: { hasMore: boolean } };
    expect(cBody.items.map((c) => c.platformUserId)).toEqual(['u-1', 'u-2']);
    expect(cBody.meta.hasMore).toBe(true);

    const { app: fallbackApp, listIdentitiesCalls } = mountInstancesApp({
      contacts: [],
      identitiesPage: {
        items: [
          {
            platformUserId: '5511999999999@s.whatsapp.net',
            platformUsername: 'Ana',
            profilePicUrl: null,
            profileData: {},
          },
        ],
        hasMore: false,
        cursor: undefined,
      },
    });
    const fRes = await fallbackApp.request(`/instances/${INSTANCE_ID}/contacts?limit=2&cursor=`);
    expect(fRes.status).toBe(200);
    expect(listIdentitiesCalls).toEqual([{ instanceId: INSTANCE_ID, options: { limit: 2, cursor: undefined } }]);
  });

  test('GET /instances/:id/contacts forwards composite or ISO cursor to DB fallback and rejects invalid DB cursor', async () => {
    const compositeCursor = encodeIdentityCursor(new Date('2026-11-20T10:00:00.000Z'), 'id-2');
    const isoCursor = '2026-11-20T10:00:00.000Z';
    const { app, listIdentitiesCalls } = mountInstancesApp({
      contacts: [],
      identitiesPage: {
        items: [
          {
            platformUserId: '5511999999999@s.whatsapp.net',
            platformUsername: 'Ana',
            profilePicUrl: null,
            profileData: {},
          },
        ],
        hasMore: false,
        cursor: undefined,
      },
    });

    const okComposite = await app.request(
      `/instances/${INSTANCE_ID}/contacts?limit=2&cursor=${encodeURIComponent(compositeCursor)}`,
    );
    expect(okComposite.status).toBe(200);

    const okIso = await app.request(
      `/instances/${INSTANCE_ID}/contacts?limit=2&cursor=${encodeURIComponent(isoCursor)}`,
    );
    expect(okIso.status).toBe(200);
    expect(listIdentitiesCalls).toEqual([
      { instanceId: INSTANCE_ID, options: { limit: 2, cursor: compositeCursor } },
      { instanceId: INSTANCE_ID, options: { limit: 2, cursor: isoCursor } },
    ]);
    const okBody = (await okIso.json()) as { meta: { hasMore: boolean; cursor?: string } };
    expect(okBody.meta.hasMore).toBe(false);
    expect(okBody.meta.cursor).toBeUndefined();

    const bad = await app.request(`/instances/${INSTANCE_ID}/contacts?limit=2&cursor=not-a-valid-cursor`);
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { error: { code: string } };
    expect(badBody.error.code).toBe('INVALID_CURSOR');
    expect(listIdentitiesCalls).toHaveLength(2);
  });

  test('PersonService.listIdentitiesByInstance emits composite (createdAt, id) cursor and never skips equal timestamps', async () => {
    const sameTs = new Date('2026-11-20T12:00:00.000Z');
    const allRows = [
      { id: 'id-c', createdAt: sameTs },
      { id: 'id-b', createdAt: sameTs },
      { id: 'id-a', createdAt: sameTs },
    ];

    // Simulate PostgreSQL ORDER BY created_at DESC, id DESC with composite cursor predicate
    let capturedOrderByArgs: unknown[] = [];
    let capturedWhereSql = '';
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();

    const db = {
      select: () => ({
        from: () => ({
          where: (cond: unknown) => {
            if (cond) {
              capturedWhereSql = dialect.sqlToQuery(cond as never).sql;
            }
            return {
              orderBy: (...orderArgs: unknown[]) => {
                capturedOrderByArgs = orderArgs;
                return {
                  limit: async (lim: number) => {
                    // Decode the last cursor via captured params if present
                    const params = cond ? dialect.sqlToQuery(cond as never).params : [];
                    let filtered = [...allRows];
                    if (params.length >= 4) {
                      const cursorDate = new Date(params[1] as string | Date);
                      const cursorId = params[3] as string;
                      filtered = filtered.filter(
                        (r) =>
                          r.createdAt.getTime() < cursorDate.getTime() ||
                          (r.createdAt.getTime() === cursorDate.getTime() && r.id < cursorId),
                      );
                    }
                    return filtered.slice(0, lim);
                  },
                };
              },
            };
          },
        }),
      }),
    } as unknown as ConstructorParameters<typeof PersonService>[0];

    const personService = new PersonService(db, null);

    // Page 1 (limit=2): returns id-c, id-b and composite cursor pointing at (sameTs, 'id-b')
    const page1 = await personService.listIdentitiesByInstance(INSTANCE_ID, { limit: 2 });
    expect(page1.items.map((r) => r.id)).toEqual(['id-c', 'id-b']);
    expect(page1.hasMore).toBe(true);
    expect(page1.cursor).toBeDefined();
    expect(capturedOrderByArgs).toHaveLength(2);
    expect(decodeIdentityCursor(page1.cursor as string)).toEqual({ createdAt: sameTs, id: 'id-b' });

    // Page 2 (limit=2, cursor=page1.cursor): returns remaining equal-timestamp row 'id-a', clears cursor
    const page2 = await personService.listIdentitiesByInstance(INSTANCE_ID, { limit: 2, cursor: page1.cursor });
    expect(page2.items.map((r) => r.id)).toEqual(['id-a']);
    expect(page2.hasMore).toBe(false);
    expect(page2.cursor).toBeUndefined();
    expect(capturedWhereSql).toContain('"created_at" <');
    expect(capturedWhereSql).toContain('"id" <');
  });
});
