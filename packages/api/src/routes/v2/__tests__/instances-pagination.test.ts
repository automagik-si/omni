/**
 * Regression tests for `omni-F7`: real cursor pagination on
 * `GET /instances/:id/groups` and `GET /instances/:id/contacts` (plugin-backed,
 * Discord provider-paged, and the `platform_identities` DB fallback).
 *
 * The successor of #1841 adds: a continuation is served from the source its
 * cursor names (never re-chosen from the plugin's current answer), Discord pages
 * on the provider past 1,000 members, and identity cursors carry a UUID that is
 * validated before any query. The real-PostgreSQL ordering/precision proof lives
 * in `src/__tests__/instances-contacts-cursor-postgres.test.ts`.
 */

import { describe, expect, mock, test } from 'bun:test';
import { ValidationError } from '@omni/core';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { PersonService, decodeIdentityCursor, encodeIdentityCursor } from '../../../services/persons';
import type { AppVariables } from '../../../types';
import { instancesRoutes } from '../instances';

const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
/** ISO datetimes zod accepts but PostgreSQL's timestamptz input refuses (offset > ±15:59, long fractions). */
const OUT_OF_RANGE_ISO = [
  '2026-11-20T12:00:00+16:00',
  '2026-11-20T12:00:00-20:00',
  '2026-11-20T12:00:00-23:59',
  '2026-11-20T12:00:00+03:60',
  '2026-11-20T12:00:00+99:99',
  '2026-11-20T12:00:00.1234567Z',
  `2026-11-20T12:00:00.${'1'.repeat(200)}Z`,
];
const IDENTITY_ID = '22222222-2222-4222-8222-222222222222';

type Contact = { platformUserId: string; name: string; isGroup: boolean };

interface MockState {
  channel: string;
  groups: Array<{ externalId: string; name: string }>;
  contacts: Contact[];
  identitiesPage: {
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

/** Discord-like snowflake ids, ascending, distinct digit counts never mixed. */
function discordMembers(count: number, name: (i: number) => string = (i) => `Member ${i}`): Contact[] {
  return Array.from({ length: count }, (_, i) => ({
    platformUserId: String(100_000_000_000_000_000n + BigInt(i)),
    name: name(i),
    isGroup: false,
  }));
}

function mountInstancesApp(initial: Partial<MockState> = {}) {
  const state: MockState = {
    channel: 'whatsapp-baileys',
    groups: [],
    contacts: [],
    identitiesPage: { items: [], hasMore: false, cursor: undefined },
    ...initial,
  };
  const fetchContactsCalls: Array<{ instanceId: string; options: Record<string, unknown> }> = [];
  const listIdentitiesCalls: Array<{ instanceId: string; options: { limit?: number; cursor?: string } }> = [];

  const plugin = {
    fetchGroups: mock(async () => ({ totalFetched: state.groups.length, groups: state.groups })),
    fetchContacts: mock(async (instanceId: string, options: Record<string, unknown>) => {
      fetchContactsCalls.push({ instanceId, options });
      let all = state.contacts;
      if (typeof options.after === 'string') {
        // Provider paging, as Discord's REST members.list: ascending id after `after`, ≤1000.
        if (typeof options.limit !== 'number' || options.limit > 1000) throw new Error('limit must be ≤ 1000');
        const after = BigInt(options.after);
        all = all.filter((c) => BigInt(c.platformUserId) > after);
      }
      const sliced = typeof options.limit === 'number' ? all.slice(0, options.limit) : all;
      return { totalFetched: sliced.length, contacts: sliced };
    }),
  };

  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', { id: 'key-1', name: 'test', scopes: ['*'], instanceIds: null, expiresAt: null } as never);
    c.set('channelRegistry', { get: () => plugin } as never);
    c.set('services', {
      instances: {
        getById: async () => ({ id: INSTANCE_ID, channel: state.channel }),
      },
      persons: {
        listIdentitiesByInstance: async (instanceId: string, options: { limit?: number; cursor?: string }) => {
          // enrichContactNames reads the first 1000 identities; only record contact-list calls.
          if (options.limit !== 1000 || options.cursor !== undefined) listIdentitiesCalls.push({ instanceId, options });
          return state.identitiesPage;
        },
      },
    } as never);
    await next();
  });
  app.route('/instances', instancesRoutes);

  return { app, state, plugin, fetchContactsCalls, listIdentitiesCalls };
}

type Page = {
  items: Array<{ platformUserId: string }>;
  meta: { hasMore: boolean; cursor?: string; totalFetched: number; totalMatched?: number };
};

async function getPage(app: Hono<{ Variables: AppVariables }>, query: string): Promise<{ status: number; body: Page }> {
  const res = await app.request(`/instances/${INSTANCE_ID}/contacts?${query}`);
  return { status: res.status, body: (await res.json()) as Page };
}

function withCursor(query: string, cursor: string | undefined): string {
  return `${query}&cursor=${encodeURIComponent(cursor as string)}`;
}

async function expectInvalidCursor(res: Response) {
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: { code: string } };
  expect(body.error.code).toBe('INVALID_CURSOR');
}

describe('omni-F7: GET /instances/:id/groups cursor pagination', () => {
  test('paginates all 5 groups across 3 pages and clears cursor on final page', async () => {
    const groups = [1, 2, 3, 4, 5].map((i) => ({ externalId: `g-${i}`, name: `Group ${i}` }));
    const { app } = mountInstancesApp({ groups });

    const seen: string[] = [];
    let cursor: string | undefined;
    const pages: Array<{ ids: string[]; hasMore: boolean; totalMatched: number }> = [];
    do {
      const res = await app.request(
        `/instances/${INSTANCE_ID}/groups?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: Array<{ externalId: string }>;
        meta: { totalMatched: number; hasMore: boolean; cursor?: string };
      };
      pages.push({
        ids: body.items.map((g) => g.externalId),
        hasMore: body.meta.hasMore,
        totalMatched: body.meta.totalMatched,
      });
      seen.push(...body.items.map((g) => g.externalId));
      cursor = body.meta.cursor;
      if (!body.meta.hasMore) expect(body.meta.cursor).toBeUndefined();
    } while (cursor);

    expect(pages.map((p) => p.ids)).toEqual([['g-1', 'g-2'], ['g-3', 'g-4'], ['g-5']]);
    expect(pages.map((p) => p.hasMore)).toEqual([true, true, false]);
    expect(pages.every((p) => p.totalMatched === 5)).toBe(true);
    expect(seen).toEqual(groups.map((g) => g.externalId));
  });

  test('rejects malformed and foreign-source cursors with 400 INVALID_CURSOR', async () => {
    const { app } = mountInstancesApp({ groups: [{ externalId: 'g-1', name: 'Group 1' }] });
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const badCursors = [
      'garbage',
      b64({ src: 'plugin', offset: -1 }),
      b64({ offset: 2 }),
      b64({ src: 'discord', guildId: '1', after: '5' }),
      encodeIdentityCursor('2026-11-20T10:00:00.000000Z', IDENTITY_ID),
    ];
    for (const badCursor of badCursors) {
      await expectInvalidCursor(
        await app.request(`/instances/${INSTANCE_ID}/groups?cursor=${encodeURIComponent(badCursor)}`),
      );
    }
  });
});

describe('omni-F7: GET /instances/:id/contacts — plugin source', () => {
  test('paginates plugin-backed contacts across pages and rejects a malformed cursor', async () => {
    const contacts = [1, 2, 3, 4, 5].map((i) => ({
      platformUserId: `c-${i}@s.whatsapp.net`,
      name: `Contact ${i}`,
      isGroup: false,
    }));
    const { app } = mountInstancesApp({ contacts });

    const p1 = await getPage(app, 'limit=2');
    expect(p1.body.items.map((c) => c.platformUserId)).toEqual(['c-1@s.whatsapp.net', 'c-2@s.whatsapp.net']);
    expect(p1.body.meta.hasMore).toBe(true);
    const p2 = await getPage(app, withCursor('limit=2', p1.body.meta.cursor));
    expect(p2.body.items.map((c) => c.platformUserId)).toEqual(['c-3@s.whatsapp.net', 'c-4@s.whatsapp.net']);
    const p3 = await getPage(app, withCursor('limit=2', p2.body.meta.cursor));
    expect(p3.body.items.map((c) => c.platformUserId)).toEqual(['c-5@s.whatsapp.net']);
    expect(p3.body.meta.hasMore).toBe(false);
    expect(p3.body.meta.cursor).toBeUndefined();

    await expectInvalidCursor(await app.request(`/instances/${INSTANCE_ID}/contacts?cursor=garbage`));
  });

  test('a plugin cursor stays on the plugin when the plugin later returns nothing (no identities, no 400)', async () => {
    const contacts = [1, 2, 3].map((i) => ({ platformUserId: `c-${i}`, name: `Contact ${i}`, isGroup: false }));
    const { app, state, listIdentitiesCalls } = mountInstancesApp({
      contacts,
      identitiesPage: {
        items: [{ platformUserId: 'stored-1', platformUsername: 'Stored', profilePicUrl: null, profileData: {} }],
        hasMore: true,
        cursor: encodeIdentityCursor('2026-11-20T10:00:00.000000Z', IDENTITY_ID),
      },
    });

    const p1 = await getPage(app, 'limit=2');
    expect(p1.body.meta.hasMore).toBe(true);

    state.contacts = []; // plugin cache emptied (disconnect / restart) between pages
    const p2 = await getPage(app, withCursor('limit=2', p1.body.meta.cursor));

    expect(p2.status).toBe(200);
    expect(p2.body.items).toEqual([]);
    expect(p2.body.meta.hasMore).toBe(false);
    expect(p2.body.meta.cursor).toBeUndefined();
    expect(listIdentitiesCalls).toEqual([]);
  });

  test('an identities cursor stays on platform_identities when the plugin later returns contacts', async () => {
    const identityCursor = encodeIdentityCursor('2026-11-20T10:00:00.123456Z', IDENTITY_ID);
    const { app, state, fetchContactsCalls, listIdentitiesCalls } = mountInstancesApp({
      contacts: [],
      identitiesPage: {
        items: [{ platformUserId: 'stored-1', platformUsername: 'Stored', profilePicUrl: null, profileData: {} }],
        hasMore: true,
        cursor: identityCursor,
      },
    });

    const p1 = await getPage(app, 'limit=1');
    expect(p1.body.items.map((c) => c.platformUserId)).toEqual(['stored-1']);
    expect(p1.body.meta.cursor).toBe(identityCursor);

    state.contacts = [{ platformUserId: 'live-1', name: 'Live', isGroup: false }]; // plugin came back
    const callsBefore = fetchContactsCalls.length;
    const p2 = await getPage(app, withCursor('limit=1', p1.body.meta.cursor));

    expect(p2.status).toBe(200);
    expect(p2.body.items.map((c) => c.platformUserId)).toEqual(['stored-1']);
    expect(fetchContactsCalls.length).toBe(callsBefore);
    expect(listIdentitiesCalls.map((call) => call.options)).toEqual([
      { limit: 1, cursor: undefined },
      { limit: 1, cursor: identityCursor },
    ]);
  });

  test('a legacy ISO cursor (emitted before the composite cursor) is still served from platform_identities', async () => {
    const isoCursor = '2026-11-20T10:00:00.000Z';
    const { app, state, fetchContactsCalls, listIdentitiesCalls } = mountInstancesApp({
      contacts: [{ platformUserId: 'live-1', name: 'Live', isGroup: false }],
    });
    state.identitiesPage = { items: [], hasMore: false, cursor: undefined };

    const res = await getPage(app, withCursor('limit=2', isoCursor));

    expect(res.status).toBe(200);
    expect(fetchContactsCalls).toHaveLength(0);
    expect(listIdentitiesCalls).toEqual([{ instanceId: INSTANCE_ID, options: { limit: 2, cursor: isoCursor } }]);
    expect(res.body.meta.cursor).toBeUndefined();
  });

  test('identity cursors with a non-UUID id or a bad timestamp are 400 INVALID_CURSOR before any query', async () => {
    const { app, listIdentitiesCalls, fetchContactsCalls } = mountInstancesApp({ contacts: [] });
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const bad = [
      b64({ src: 'identities', createdAt: '2026-11-20T10:00:00.000000Z', id: 'id-2' }),
      b64({ src: 'identities', createdAt: '2026-11-20T10:00:00.000000Z', id: "x'; drop table persons; --" }),
      b64({ src: 'identities', createdAt: 'yesterday', id: IDENTITY_ID }),
      b64({ createdAt: '2026-11-20T10:00:00.000Z', id: IDENTITY_ID }),
      '2026-13-40T99:00:00Z',
      '0000-01-01T00:00:00Z',
      b64({ src: 'identities', createdAt: '0000-01-01T00:00:00Z', id: IDENTITY_ID }),
      ...OUT_OF_RANGE_ISO,
      b64({ src: 'identities', createdAt: `2026-11-20T10:00:00.${'1'.repeat(200)}Z`, id: IDENTITY_ID }),
      'not-a-valid-cursor',
    ];
    for (const cursor of bad) {
      await expectInvalidCursor(
        await app.request(`/instances/${INSTANCE_ID}/contacts?cursor=${encodeURIComponent(cursor)}`),
      );
    }
    expect(listIdentitiesCalls).toEqual([]);
    expect(fetchContactsCalls).toEqual([]);
  });

  test('the platform_identities fallback derives phone and isGroup from the WhatsApp JID, as before', async () => {
    const { app } = mountInstancesApp({
      contacts: [],
      identitiesPage: {
        items: [
          {
            platformUserId: '5511999999999@s.whatsapp.net',
            platformUsername: 'Ana',
            profilePicUrl: null,
            profileData: {},
          },
          {
            platformUserId: '120363000000000000@g.us',
            platformUsername: 'Family',
            profilePicUrl: null,
            profileData: {},
          },
          { platformUserId: '123456789012345678', platformUsername: 'Other', profilePicUrl: null, profileData: {} },
        ],
        hasMore: false,
      },
    });
    const res = await app.request(`/instances/${INSTANCE_ID}/contacts?limit=5`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ platformUserId: string; phone?: string; isGroup: boolean }> };
    expect(body.items.map(({ platformUserId, phone, isGroup }) => ({ platformUserId, phone, isGroup }))).toEqual([
      { platformUserId: '5511999999999@s.whatsapp.net', phone: '5511999999999', isGroup: false },
      { platformUserId: '120363000000000000@g.us', phone: undefined, isGroup: true },
      { platformUserId: '123456789012345678', phone: undefined, isGroup: false },
    ]);
  });

  test('a cursor the service still refuses (ValidationError) is 400 INVALID_CURSOR, never a 500 with driver text', async () => {
    const throwingApp = new Hono<{ Variables: AppVariables }>();
    throwingApp.use('*', async (c, next) => {
      c.set('apiKey', { id: 'key-1', name: 'test', scopes: ['*'], instanceIds: null, expiresAt: null } as never);
      c.set('channelRegistry', {
        get: () => ({ fetchContacts: async () => ({ totalFetched: 0, contacts: [] }) }),
      } as never);
      c.set('services', {
        instances: { getById: async () => ({ id: INSTANCE_ID, channel: 'whatsapp-baileys' }) },
        persons: {
          listIdentitiesByInstance: async () => {
            throw new ValidationError('Invalid pagination cursor', { cursor: ['INVALID_CURSOR'] });
          },
        },
      } as never);
      await next();
    });
    throwingApp.route('/instances', instancesRoutes);
    await expectInvalidCursor(
      await throwingApp.request(
        `/instances/${INSTANCE_ID}/contacts?cursor=${encodeURIComponent('2026-11-20T10:00:00Z')}`,
      ),
    );
  });

  test('a contacts 500 never echoes SQL or driver text', async () => {
    const app = new Hono<{ Variables: AppVariables }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', { id: 'key-1', name: 'test', scopes: ['*'], instanceIds: null, expiresAt: null } as never);
      c.set('channelRegistry', {
        get: () => ({ fetchContacts: async () => ({ totalFetched: 0, contacts: [] }) }),
      } as never);
      c.set('services', {
        instances: { getById: async () => ({ id: INSTANCE_ID, channel: 'whatsapp-baileys' }) },
        persons: {
          listIdentitiesByInstance: async () => {
            // What drizzle really throws: the SQL in the message, the PostgresError as cause.
            const driver = Object.assign(new Error('relation "platform_identities" does not exist'), {
              name: 'PostgresError',
              code: '42P01',
            });
            throw new DrizzleQueryError('select "id", "person_id" from "platform_identities" where …', [], driver);
          },
        },
      } as never);
      await next();
    });
    app.route('/instances', instancesRoutes);

    const res = await app.request(`/instances/${INSTANCE_ID}/contacts`);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('CONTACTS_FETCH_FAILED');
    expect(body.error.message).not.toContain('select');
    expect(body.error.message).not.toContain('platform_identities');
  });

  test('excludeGroups=false keeps groups; an invalid boolean is rejected', async () => {
    const contacts = [
      { platformUserId: 'group-1', name: 'Group 1', isGroup: true },
      { platformUserId: 'user-1', name: 'User 1', isGroup: false },
    ];
    const { app } = mountInstancesApp({ contacts });

    const keep = await getPage(app, 'limit=5&excludeGroups=false');
    expect(keep.body.items.map((c) => c.platformUserId)).toEqual(['group-1', 'user-1']);
    const drop = await getPage(app, 'limit=5&excludeGroups=true');
    expect(drop.body.items.map((c) => c.platformUserId)).toEqual(['user-1']);
    const bad = await app.request(`/instances/${INSTANCE_ID}/contacts?limit=1&excludeGroups=invalid`);
    expect(bad.status).toBe(400);
  });

  test('empty cursor (?cursor=) is the first page on groups, plugin contacts and DB fallback contacts', async () => {
    const { app: groupsApp } = mountInstancesApp({
      groups: [1, 2, 3].map((i) => ({ externalId: `g-${i}`, name: `Group ${i}` })),
    });
    const gRes = await groupsApp.request(`/instances/${INSTANCE_ID}/groups?limit=2&cursor=`);
    expect(gRes.status).toBe(200);
    expect(((await gRes.json()) as { items: Array<{ externalId: string }> }).items.map((g) => g.externalId)).toEqual([
      'g-1',
      'g-2',
    ]);

    const { app: contactsApp } = mountInstancesApp({
      contacts: [1, 2, 3].map((i) => ({ platformUserId: `u-${i}`, name: `User ${i}`, isGroup: false })),
    });
    const cRes = await getPage(contactsApp, 'limit=2&cursor=');
    expect(cRes.body.items.map((c) => c.platformUserId)).toEqual(['u-1', 'u-2']);

    const { app: fallbackApp, listIdentitiesCalls } = mountInstancesApp({ contacts: [] });
    const fRes = await getPage(fallbackApp, 'limit=2&cursor=');
    expect(fRes.status).toBe(200);
    expect(listIdentitiesCalls).toEqual([{ instanceId: INSTANCE_ID, options: { limit: 2, cursor: undefined } }]);
  });
});

describe('omni-F7: GET /instances/:id/contacts — Discord provider paging', () => {
  test('walks a 2,500-member guild at limit=1000 in 3 pages: every member once, in order', async () => {
    const members = discordMembers(2500);
    const { app, fetchContactsCalls } = mountInstancesApp({ channel: 'discord', contacts: members });

    const seen: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await getPage(
        app,
        cursor ? withCursor('guildId=111222&limit=1000', cursor) : 'guildId=111222&limit=1000',
      );
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((c) => c.platformUserId));
      pageSizes.push(page.body.items.length);
      cursor = page.body.meta.cursor;
      expect(page.body.meta.hasMore).toBe(cursor !== undefined);
    } while (cursor);

    expect(pageSizes).toEqual([1000, 1000, 500]);
    expect(seen).toEqual(members.map((m) => m.platformUserId));
    for (const call of fetchContactsCalls) {
      expect(call.options.guildId).toBe('111222');
      expect(call.options.limit as number).toBeLessThanOrEqual(1000);
      expect(typeof call.options.after).toBe('string');
    }
    expect(fetchContactsCalls[0]?.options).toEqual({ guildId: '111222', limit: 1000, after: '0' });
  });

  test('small pages ask the provider for limit + 1 only, resuming after the last served member', async () => {
    const members = discordMembers(5);
    const { app, fetchContactsCalls } = mountInstancesApp({ channel: 'discord', contacts: members });

    const p1 = await getPage(app, 'guildId=111222&limit=2');
    expect(p1.body.items.map((c) => c.platformUserId)).toEqual(members.slice(0, 2).map((m) => m.platformUserId));
    expect(p1.body.meta.hasMore).toBe(true);
    expect(fetchContactsCalls[0]?.options).toEqual({ guildId: '111222', limit: 3, after: '0' });

    const p2 = await getPage(app, withCursor('guildId=111222&limit=2', p1.body.meta.cursor));
    expect(p2.body.items.map((c) => c.platformUserId)).toEqual(members.slice(2, 4).map((m) => m.platformUserId));
    expect(fetchContactsCalls[1]?.options).toEqual({ guildId: '111222', limit: 3, after: members[1]?.platformUserId });

    const p3 = await getPage(app, withCursor('guildId=111222&limit=2', p2.body.meta.cursor));
    expect(p3.body.items.map((c) => c.platformUserId)).toEqual([members[4]?.platformUserId as string]);
    expect(p3.body.meta.hasMore).toBe(false);
    expect(p3.body.meta.cursor).toBeUndefined();
  });

  test('search across a 3,000-member guild finds matches beyond the first 1,000 members', async () => {
    const members = discordMembers(3000, (i) => (i % 700 === 699 ? `Target ${i}` : `Member ${i}`));
    const targets = members.filter((m) => m.name.startsWith('Target')).map((m) => m.platformUserId);
    expect(targets.length).toBe(4);
    const { app } = mountInstancesApp({ channel: 'discord', contacts: members });

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const query = 'guildId=111222&limit=3&search=target';
      const page = await getPage(app, cursor ? withCursor(query, cursor) : query);
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((c) => c.platformUserId));
      cursor = page.body.meta.cursor;
    } while (cursor);

    expect(seen).toEqual(targets);
  });

  test('a sparse search spends a bounded provider budget per request and resumes from the last scanned member', async () => {
    const members = discordMembers(12_500, (i) => (i === 12_400 ? 'Needle' : `Member ${i}`));
    const { app, fetchContactsCalls } = mountInstancesApp({ channel: 'discord', contacts: members });

    const p1 = await getPage(app, 'guildId=111222&limit=10&search=needle');
    expect(p1.body.items).toEqual([]);
    expect(p1.body.meta.hasMore).toBe(true);
    expect(fetchContactsCalls).toHaveLength(10);

    const p2 = await getPage(app, withCursor('guildId=111222&limit=10&search=needle', p1.body.meta.cursor));
    expect(p2.body.items.map((c) => c.platformUserId)).toEqual([members[12_400]?.platformUserId as string]);
    expect(p2.body.meta.hasMore).toBe(false);
    expect(fetchContactsCalls[10]?.options.after).toBe(members[9_999]?.platformUserId);
  });

  test('a Discord cursor is bound to its guild and source', async () => {
    const { app, state } = mountInstancesApp({ channel: 'discord', contacts: discordMembers(5) });
    const p1 = await getPage(app, 'guildId=111222&limit=2');
    const discordCursor = p1.body.meta.cursor as string;

    await expectInvalidCursor(
      await app.request(
        `/instances/${INSTANCE_ID}/contacts?guildId=999&limit=2&cursor=${encodeURIComponent(discordCursor)}`,
      ),
    );
    const pluginCursor = Buffer.from(JSON.stringify({ src: 'plugin', offset: 2 })).toString('base64url');
    await expectInvalidCursor(
      await app.request(`/instances/${INSTANCE_ID}/contacts?guildId=111222&cursor=${encodeURIComponent(pluginCursor)}`),
    );

    state.channel = 'whatsapp-baileys';
    await expectInvalidCursor(
      await app.request(`/instances/${INSTANCE_ID}/contacts?limit=2&cursor=${encodeURIComponent(discordCursor)}`),
    );
  });

  test('an empty guild on the first page falls back to stored identities; guildId stays required', async () => {
    const { app, listIdentitiesCalls } = mountInstancesApp({ channel: 'discord', contacts: [] });
    const page = await getPage(app, 'guildId=111222&limit=2');
    expect(page.status).toBe(200);
    expect(listIdentitiesCalls).toEqual([{ instanceId: INSTANCE_ID, options: { limit: 2, cursor: undefined } }]);

    const missing = await app.request(`/instances/${INSTANCE_ID}/contacts?limit=2`);
    expect(missing.status).toBe(400);
  });
});

describe('omni-F7: identity cursor codec and PersonService query', () => {
  test('encode/decode round-trips microseconds and accepts legacy ISO; rejects non-UUID ids', () => {
    const cursor = encodeIdentityCursor('2026-11-20T10:00:00.123456Z', IDENTITY_ID);
    expect(decodeIdentityCursor(cursor)).toEqual({
      kind: 'composite',
      createdAt: '2026-11-20T10:00:00.123456Z',
      id: IDENTITY_ID,
    });
    expect(decodeIdentityCursor('2026-11-20T10:00:00.000Z')).toEqual({
      kind: 'iso',
      createdAt: '2026-11-20T10:00:00.000Z',
    });
    expect(decodeIdentityCursor('2026-11-20T10:00:00.000999+03:00')).toEqual({
      kind: 'iso',
      createdAt: '2026-11-20T10:00:00.000999+03:00',
    });
    // PostgreSQL has no year 0: both forms refuse it instead of failing the cast later.
    expect(decodeIdentityCursor('0000-01-01T00:00:00Z')).toBeNull();
    expect(decodeIdentityCursor(encodeIdentityCursor('0000-01-01T00:00:00.000000Z', IDENTITY_ID))).toBeNull();
    // Only what PostgreSQL's timestamptz input accepts: offsets within ±15:59, ≤ 6 fractional digits.
    for (const raw of OUT_OF_RANGE_ISO) expect(decodeIdentityCursor(raw)).toBeNull();
    for (const raw of ['2026-11-20T10:00:00+15:59', '2026-11-20T10:00:00-15:59', '2026-11-20T10:00:00+0300']) {
      expect(decodeIdentityCursor(raw)).toEqual({ kind: 'iso', createdAt: raw });
    }
    // The composite form is exactly what the API renders (UTC, six fractional digits).
    for (const createdAt of [
      '2026-11-20T10:00:00.123Z',
      '2026-11-20T10:00:00.1234567Z',
      '2026-11-20T10:00:00.000000+01:00',
      `2026-11-20T10:00:00.${'1'.repeat(200)}Z`,
    ]) {
      expect(decodeIdentityCursor(encodeIdentityCursor(createdAt, IDENTITY_ID))).toBeNull();
    }
    const nonUuid = Buffer.from(
      JSON.stringify({ src: 'identities', createdAt: '2026-11-20T10:00:00.000000Z', id: 'id-2' }),
    ).toString('base64url');
    expect(decodeIdentityCursor(nonUuid)).toBeNull();
  });

  function fakeDb(rows: Array<{ id: string; cursorCreatedAt: string }>) {
    const dialect = new PgDialect();
    const captured: { where?: { sql: string; params: unknown[] } } = {};
    const db = {
      select: () => ({
        from: () => ({
          where: (cond: unknown) => {
            captured.where = dialect.sqlToQuery(cond as never);
            return {
              orderBy: () => ({
                limit: async (lim: number) =>
                  rows.slice(0, lim).map((r) => ({ identity: { id: r.id }, cursorCreatedAt: r.cursorCreatedAt })),
              }),
            };
          },
        }),
      }),
    } as unknown as ConstructorParameters<typeof PersonService>[0];
    return { db, captured };
  }

  test('emits a composite cursor from the PostgreSQL microsecond text and seeks with a row comparison', async () => {
    const rows = [
      { id: '33333333-3333-4333-8333-333333333333', cursorCreatedAt: '2026-11-20T12:00:00.000003Z' },
      { id: '33333333-3333-4333-8333-333333333332', cursorCreatedAt: '2026-11-20T12:00:00.000002Z' },
      { id: '33333333-3333-4333-8333-333333333331', cursorCreatedAt: '2026-11-20T12:00:00.000001Z' },
    ];
    const { db, captured } = fakeDb(rows);
    const service = new PersonService(db, null);

    const page1 = await service.listIdentitiesByInstance(INSTANCE_ID, { limit: 2 });
    expect(page1.hasMore).toBe(true);
    expect(decodeIdentityCursor(page1.cursor as string)).toEqual({
      kind: 'composite',
      createdAt: '2026-11-20T12:00:00.000002Z',
      id: '33333333-3333-4333-8333-333333333332',
    });

    await service.listIdentitiesByInstance(INSTANCE_ID, { limit: 2, cursor: page1.cursor });
    expect(captured.where?.sql).toContain('("platform_identities"."created_at", "platform_identities"."id") < (');
    expect(captured.where?.sql).toContain('::timestamptz');
    expect(captured.where?.sql).toContain('::uuid');
    expect(captured.where?.params).toContain('2026-11-20T12:00:00.000002Z');
  });

  test('a PostgreSQL data exception caused by the cursor is a ValidationError; other DB errors pass through', async () => {
    const failingDb = (code: string) =>
      ({
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: () => ({
                limit: async () => {
                  throw Object.assign(new Error('Failed query: select "id" from "platform_identities"'), {
                    cause: Object.assign(new Error('driver'), { code }),
                  });
                },
              }),
            }),
          }),
        }),
      }) as unknown as ConstructorParameters<typeof PersonService>[0];
    const cursor = '2026-11-20T10:00:00Z';

    await expect(
      new PersonService(failingDb('22009'), null).listIdentitiesByInstance(INSTANCE_ID, { cursor }),
    ).rejects.toBeInstanceOf(ValidationError);
    const passthrough = new PersonService(failingDb('57P01'), null).listIdentitiesByInstance(INSTANCE_ID, { cursor });
    await expect(passthrough).rejects.not.toBeInstanceOf(ValidationError);
    // Without a cursor, a data exception is not the caller's fault: it is not relabelled.
    await expect(
      new PersonService(failingDb('22009'), null).listIdentitiesByInstance(INSTANCE_ID, {}),
    ).rejects.not.toBeInstanceOf(ValidationError);
  });

  test('throws ValidationError for an undecodable cursor instead of sending it to SQL', async () => {
    const { db, captured } = fakeDb([]);
    const service = new PersonService(db, null);
    await expect(service.listIdentitiesByInstance(INSTANCE_ID, { cursor: 'not-a-cursor' })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(captured.where).toBeUndefined();
  });
});
