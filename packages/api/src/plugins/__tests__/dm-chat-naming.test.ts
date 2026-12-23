/**
 * Tests for WhatsApp DM chat naming invariants (#1831)
 *
 * Covers the active dev paths where:
 * - Symptom 1: raw JIDs (<digits>@lid, <digits>@s.whatsapp.net) are written onto DM chats
 *   or overwrite real contact names, or survive after canonicalId resolves.
 * - Symptom 2: the instance owner's profileName can still be written via contact-names
 *   events, contacts sync, history-sync fromMe poisoning, or inbound chatName shadowing.
 */

import { describe, expect, mock, test } from 'bun:test';
import type { EventBus } from '@omni/core';
import type { Database } from '@omni/db';
import { type SQL, getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Services } from '../../services';
import { ChatService } from '../../services/chats';
import { lookupRememberedContactName, setupContactNamesListener, setupLidMappingListener } from '../event-listeners';
import { setupMessagePersistence } from '../message-persistence';
import { setupSyncWorker } from '../sync-worker';

const dialect = new PgDialect();

/**
 * NATS subject matching: `*` is one token, `>` is the rest. The real bus publishes
 * `{type}.{channelType}.{instanceId}` and uses a subscribe pattern as the consumer's
 * filter subject as is, so a pattern without a wildcard never receives an event.
 */
function subjectMatches(pattern: string, subject: string): boolean {
  const want = pattern.split('.');
  const have = subject.split('.');
  for (let i = 0; i < want.length; i++) {
    if (want[i] === '>') return have.length > i;
    if (want[i] !== '*' && want[i] !== have[i]) return false;
  }
  return want.length === have.length;
}

function captureBus() {
  const handlers: Array<{ pattern: string; handler: (event: unknown) => Promise<void> }> = [];
  const bus = {
    subscribe: async (type: string, handler: (event: never) => Promise<void>) => {
      handlers.push({ pattern: `${type}.>`, handler: handler as unknown as (event: unknown) => Promise<void> });
      return { unsubscribe: async () => {} };
    },
    subscribePattern: async (pattern: string, handler: (event: never) => Promise<void>) => {
      handlers.push({ pattern, handler: handler as unknown as (event: unknown) => Promise<void> });
      return { unsubscribe: async () => {} };
    },
    publish: async () => ({ id: 'evt-1' }),
    publishGeneric: async () => ({ id: 'evt-1' }),
  } as unknown as EventBus;
  const fire = async (type: string, event: unknown) => {
    const subject = `${type}.whatsapp-baileys.test-instance`;
    const matched = handlers.filter((h) => subjectMatches(h.pattern, subject));
    if (matched.length === 0) throw new Error(`No handler registered for ${type}`);
    for (const h of matched) await h.handler(event);
  };
  return { bus, fire };
}

// ============================================================================
// Lightweight in-memory Drizzle DB fake for event-listeners & ChatService tests
// ============================================================================

interface FakeChat {
  id: string;
  instanceId: string;
  externalId: string;
  canonicalId: string | null;
  chatType: string;
  name: string | null;
  deletedAt: Date | null;
}

interface FakeInstance {
  id: string;
  profileName: string | null;
  ownerIdentifier: string | null;
}

interface FakeMapping {
  instanceId: string;
  lidId: string;
  phoneId: string;
}

interface FakeIdentity {
  instanceId: string;
  platformUserId: string;
  platformUsername: string | null;
}

interface FakeParticipant {
  chatId: string;
  platformUserId: string;
  displayName: string | null;
}

interface FakeStore {
  chats: FakeChat[];
  instances: FakeInstance[];
  mappings: FakeMapping[];
  identities: FakeIdentity[];
  participants: FakeParticipant[];
}

function renderSql(predicate: SQL | undefined): { sql: string; params: unknown[] } {
  if (!predicate) return { sql: '', params: [] };
  return dialect.sqlToQuery(predicate);
}

function extractEqMap(sqlText: string, params: unknown[]): Map<string, unknown> {
  const eqs = new Map<string, unknown>();
  const regex = /"([a-z_]+)"\s*=\s*\$(\d+)/g;
  for (const match of sqlText.matchAll(regex)) {
    const col = match[1];
    const idx = Number(match[2]) - 1;
    if (col && idx >= 0 && idx < params.length) {
      eqs.set(col, params[idx]);
    }
  }
  return eqs;
}

function extractInMap(sqlText: string, params: unknown[]): Map<string, unknown[]> {
  const ins = new Map<string, unknown[]>();
  const regex = /"([a-z_]+)"\s+in\s*\(([^)]+)\)/gi;
  for (const match of sqlText.matchAll(regex)) {
    const col = match[1];
    const listStr = match[2] ?? '';
    const values: unknown[] = [];
    for (const pMatch of listStr.matchAll(/\$(\d+)/g)) {
      const idx = Number(pMatch[1]) - 1;
      if (idx >= 0 && idx < params.length) values.push(params[idx]);
    }
    if (col) ins.set(col, values);
  }
  return ins;
}

function matchesChat(row: FakeChat, sqlText: string, params: unknown[]): boolean {
  const eqs = extractEqMap(sqlText, params);
  const ins = extractInMap(sqlText, params);
  if (eqs.has('id') && row.id !== eqs.get('id')) return false;
  if (eqs.has('instance_id') && row.instanceId !== eqs.get('instance_id')) return false;
  if (eqs.has('external_id') && row.externalId !== eqs.get('external_id')) return false;
  if (eqs.has('canonical_id') && row.canonicalId !== eqs.get('canonical_id')) return false;
  if (ins.has('external_id') && !ins.get('external_id')?.includes(row.externalId)) return false;
  if (ins.has('canonical_id') && (!row.canonicalId || !ins.get('canonical_id')?.includes(row.canonicalId)))
    return false;
  if (sqlText.includes('"canonical_id" is null') && row.canonicalId !== null) return false;
  if (sqlText.includes('"deleted_at" is null') && row.deletedAt !== null) return false;
  return true;
}

function applyFakeUpdate(
  store: FakeStore,
  table: string,
  patch: Record<string, unknown>,
  pred: SQL | undefined,
): FakeChat[] {
  if (table !== 'chats') return [];
  const { sql: sqlText, params } = renderSql(pred);
  const updated: FakeChat[] = [];
  for (const row of store.chats) {
    if (!matchesChat(row, sqlText, params)) continue;
    if ('canonicalId' in patch) row.canonicalId = patch.canonicalId as string | null;
    if ('name' in patch) row.name = patch.name as string | null;
    updated.push({ ...row });
  }
  return updated;
}

function upsertFakeMapping(store: FakeStore, vals: Record<string, unknown>): void {
  const existing = store.mappings.find((m) => m.instanceId === vals.instanceId && m.lidId === vals.lidId);
  if (existing) {
    existing.phoneId = vals.phoneId as string;
    return;
  }
  store.mappings.push({
    instanceId: vals.instanceId as string,
    lidId: vals.lidId as string,
    phoneId: vals.phoneId as string,
  });
}

function createFakeDb(store: FakeStore): Database {
  const queryTable = (table: string, sqlText: string, params: unknown[]): unknown[] => {
    const eqs = extractEqMap(sqlText, params);
    const ins = extractInMap(sqlText, params);

    if (table === 'chats') {
      return store.chats.filter((row) => matchesChat(row, sqlText, params));
    }
    if (table === 'instances') {
      return store.instances.filter((row) => !eqs.has('id') || row.id === eqs.get('id'));
    }
    if (table === 'chat_id_mappings') {
      return store.mappings.filter((row) => {
        if (eqs.has('instance_id') && row.instanceId !== eqs.get('instance_id')) return false;
        if (eqs.has('phone_id') && row.phoneId !== eqs.get('phone_id')) return false;
        if (eqs.has('lid_id') && row.lidId !== eqs.get('lid_id')) return false;
        return true;
      });
    }
    if (table === 'platform_identities') {
      return store.identities.filter((row) => {
        if (eqs.has('instance_id') && row.instanceId !== eqs.get('instance_id')) return false;
        if (eqs.has('platform_user_id') && row.platformUserId !== eqs.get('platform_user_id')) return false;
        if (ins.has('platform_user_id') && !ins.get('platform_user_id')?.includes(row.platformUserId)) return false;
        if (sqlText.includes('"platform_username" is not null') && !row.platformUsername) return false;
        return true;
      });
    }
    if (table === 'chat_participants') {
      return store.participants.filter((row) => {
        if (eqs.has('chat_id') && row.chatId !== eqs.get('chat_id')) return false;
        if (ins.has('chat_id') && !ins.get('chat_id')?.includes(row.chatId)) return false;
        if (sqlText.toLowerCase().includes('display_name') && sqlText.toLowerCase().includes('is not null')) {
          if (!row.displayName) return false;
        }
        return true;
      });
    }
    return [];
  };

  const handle = {
    select: (_cols?: unknown) => ({
      from: (tableObj: Parameters<typeof getTableName>[0]) => {
        const table = getTableName(tableObj);
        let wherePred: SQL | undefined;
        let maxRows: number | undefined;
        const exec = () => {
          const { sql: sqlText, params } = renderSql(wherePred);
          const rows = queryTable(table, sqlText, params);
          return maxRows !== undefined ? rows.slice(0, maxRows) : rows;
        };
        const builder = {
          where: (pred: SQL | undefined) => {
            wherePred = pred;
            return builder;
          },
          orderBy: () => builder,
          limit: (n: number) => {
            maxRows = n;
            return builder;
          },
          // biome-ignore lint/suspicious/noThenProperty: Drizzle query builders are thenables
          then: (resolve: (v: unknown[]) => unknown, reject?: (e: unknown) => unknown) =>
            Promise.resolve(exec()).then(resolve, reject),
        };
        return builder;
      },
    }),
    insert: (tableObj: Parameters<typeof getTableName>[0]) => {
      const table = getTableName(tableObj);
      return {
        values: (vals: Record<string, unknown>) => ({
          onConflictDoUpdate: async () => {
            if (table === 'chat_id_mappings') upsertFakeMapping(store, vals);
            return [];
          },
        }),
      };
    },
    update: (tableObj: Parameters<typeof getTableName>[0]) => {
      const table = getTableName(tableObj);
      return {
        set: (patch: Record<string, unknown>) => ({
          where: (pred: SQL | undefined) => {
            const res = applyFakeUpdate(store, table, patch, pred);
            return {
              returning: async () => res,
              // biome-ignore lint/suspicious/noThenProperty: Drizzle update builders are thenables
              then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
                Promise.resolve(res).then(resolve, reject),
            };
          },
        }),
      };
    },
    execute: async () => [],
  };

  return {
    ...handle,
    transaction: async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => cb(handle),
  } as unknown as Database;
}

// ============================================================================
// 1. message-persistence: raw JIDs, owner name shadowing, history-sync fromMe,
//    and late canonicalId name resolution
// ============================================================================

describe('message-persistence DM naming (#1831)', () => {
  const INSTANCE_ID = 'inst-wa-1';
  const OWNER_NAME = 'Account Owner';
  const LID_JID = '178590734150951@lid';
  const PHONE_JID = '5511900001234@s.whatsapp.net';

  function makePersistenceHarness(options: {
    existingChat?: { id: string; externalId: string; canonicalId: string | null; name: string | null } | null;
    contactNameByIdentity?: Record<string, string>;
    participantContactName?: string | null;
  }) {
    const chatsById = new Map<
      string,
      { id: string; externalId: string; canonicalId: string | null; name: string | null }
    >();
    if (options.existingChat) {
      chatsById.set(options.existingChat.id, { ...options.existingChat });
    }
    const createdMessages: Array<Record<string, unknown>> = [];
    const participantCalls: Array<{ chatId: string; platformUserId: string; defaults: Record<string, unknown> }> = [];
    const identityCalls: Array<{ data: Record<string, unknown>; opts: Record<string, unknown> }> = [];

    const services = {
      db: {
        update: () => ({ set: () => ({ where: async () => [] }) }),
      },
      instances: {
        getById: mock(async () => ({
          id: INSTANCE_ID,
          profileName: OWNER_NAME,
          ownerIdentifier: '5511900000000@s.whatsapp.net',
        })),
        updateLastMessageAt: mock(async () => {}),
      },
      persons: {
        findOrCreateIdentity: mock(async (data: Record<string, unknown>, opts: Record<string, unknown>) => {
          identityCalls.push({ data, opts });
          return { identity: { id: 'ident-1' }, person: { id: 'person-1' }, isNew: false };
        }),
        findContactNameByIdentities: mock(async (_instanceId: string, candidateIds: string[]) => {
          for (const candidate of candidateIds) {
            const hit = options.contactNameByIdentity?.[candidate];
            if (hit) return hit;
          }
          return null;
        }),
      },
      chats: {
        findByExternalIdSmart: mock(async (_inst: string, ext: string) => {
          for (const c of chatsById.values()) {
            if (c.externalId === ext || c.canonicalId === ext) return c;
          }
          return null;
        }),
        findOrCreate: mock(async (_inst: string, ext: string, defaults: Record<string, unknown>) => {
          for (const c of chatsById.values()) {
            if (c.externalId === ext) return { chat: c, created: false };
          }
          const created = {
            id: 'chat-new-1',
            externalId: ext,
            canonicalId: (defaults.canonicalId as string | null) ?? null,
            name: (defaults.name as string | null) ?? null,
          };
          chatsById.set(created.id, created);
          return { chat: created, created: true };
        }),
        update: mock(async (id: string, patch: Record<string, unknown>) => {
          const row = chatsById.get(id);
          if (row) {
            if ('name' in patch) row.name = patch.name as string | null;
            if ('canonicalId' in patch) row.canonicalId = patch.canonicalId as string | null;
          }
          return row ?? { id, ...patch };
        }),
        upsertLidMapping: mock(async () => {}),
        findOrCreateParticipant: mock(
          async (chatId: string, platformUserId: string, defaults: Record<string, unknown>) => {
            participantCalls.push({ chatId, platformUserId, defaults });
            return { participant: { displayName: (defaults.displayName as string | null) ?? null }, created: true };
          },
        ),
        recordParticipantActivity: mock(async () => {}),
        updateLastMessage: mock(async () => {}),
        resolveDmContactName: mock(async () => options.participantContactName ?? null),
      },
      messages: {
        findStoredInInstanceChat: mock(async () => null),
        findOrCreate: mock(async (_chatId: string, _extId: string, data: Record<string, unknown>) => {
          createdMessages.push(data);
          return { message: { id: 'msg-1' }, created: true };
        }),
      },
      consumerOffsets: {
        getOffset: mock(async () => 0),
        updateOffset: mock(async () => {}),
      },
    } as unknown as Services;

    return { services, chatsById, createdMessages, participantCalls, identityCalls };
  }

  test('inbound DM with raw @lid chatName uses contact pushName, and subsequent raw @lid chatName never overwrites it', async () => {
    const { bus, fire } = captureBus();
    const { services, chatsById } = makePersistenceHarness({});
    await setupMessagePersistence(bus, services);

    await fire('message.received', {
      id: 'evt-1',
      timestamp: Date.now(),
      metadata: { instanceId: INSTANCE_ID, channelType: 'whatsapp-baileys' },
      payload: {
        externalId: 'm1',
        chatId: LID_JID,
        from: '178590734150951',
        senderName: 'Alice',
        chatName: LID_JID,
        content: { type: 'text', text: 'hello' },
        rawPayload: { pushName: 'Alice', chatName: LID_JID, messageTimestamp: 1765000000 },
      },
    });

    const chat = chatsById.get('chat-new-1');
    expect(chat?.name).toBe('Alice');

    // Follow-up outbound message carrying raw @lid chatName must NOT overwrite "Alice"
    await fire('message.received', {
      id: 'evt-2',
      timestamp: Date.now(),
      metadata: { instanceId: INSTANCE_ID, channelType: 'whatsapp-baileys' },
      payload: {
        externalId: 'm2',
        chatId: LID_JID,
        from: '5511900000000',
        senderName: OWNER_NAME,
        chatName: LID_JID,
        content: { type: 'text', text: 'hi back' },
        rawPayload: { isFromMe: true, pushName: OWNER_NAME, chatName: LID_JID, messageTimestamp: 1765000010 },
      },
    });

    expect(chat?.name).toBe('Alice');
  });

  test('inbound DM where chatName equals owner profileName falls back to contact pushName', async () => {
    const { bus, fire } = captureBus();
    const { services, chatsById } = makePersistenceHarness({});
    await setupMessagePersistence(bus, services);

    await fire('message.received', {
      id: 'evt-own-1',
      timestamp: Date.now(),
      metadata: { instanceId: INSTANCE_ID, channelType: 'whatsapp-baileys' },
      payload: {
        externalId: 'm-own-1',
        chatId: PHONE_JID,
        from: '5511900001234',
        senderName: 'Bob',
        chatName: OWNER_NAME,
        content: { type: 'text', text: 'hey' },
        rawPayload: { pushName: 'Bob', chatName: OWNER_NAME, messageTimestamp: 1765000020 },
      },
    });

    expect(chatsById.get('chat-new-1')?.name).toBe('Bob');
  });

  test('history-sync outbound message (key.fromMe=true, no top-level isFromMe) does not stamp owner pushName onto chat, contact participant, or identity', async () => {
    const { bus, fire } = captureBus();
    const { services, participantCalls, identityCalls, chatsById } = makePersistenceHarness({});
    await setupMessagePersistence(bus, services);

    await fire('message.received', {
      id: 'evt-hist-1',
      timestamp: Date.now(),
      metadata: { instanceId: INSTANCE_ID, channelType: 'whatsapp-baileys', ingestMode: 'history-sync' },
      payload: {
        externalId: 'm-hist-1',
        chatId: PHONE_JID,
        from: '5511900001234', // WhatsApp history sync sets from = contactId even on fromMe messages
        senderName: OWNER_NAME,
        content: { type: 'text', text: 'my old sent msg' },
        rawPayload: {
          key: { remoteJid: PHONE_JID, fromMe: true, id: 'm-hist-1' },
          pushName: OWNER_NAME,
          messageTimestamp: 1765000030,
        },
      },
    });

    expect(chatsById.get('chat-new-1')?.name).toBeNull();
    // Contact's participant and identity must NEVER receive the owner's pushName
    for (const call of participantCalls) {
      expect(call.defaults.displayName).not.toBe(OWNER_NAME);
    }
    for (const call of identityCalls) {
      expect(call.opts.displayName).not.toBe(OWNER_NAME);
      expect(call.data.platformUsername).not.toBe(OWNER_NAME);
    }
  });

  test('when raw-JID-named @lid DM gets canonicalId via message.received resolvedPhoneJid, its name is replaced by the known contact name', async () => {
    const { bus, fire } = captureBus();
    const { services, chatsById } = makePersistenceHarness({
      existingChat: { id: 'chat-lid-1', externalId: LID_JID, canonicalId: null, name: LID_JID },
      contactNameByIdentity: { [PHONE_JID]: 'Carol AddressBook' },
    });
    await setupMessagePersistence(bus, services);

    await fire('message.received', {
      id: 'evt-canon-1',
      timestamp: Date.now(),
      metadata: { instanceId: INSTANCE_ID, channelType: 'whatsapp-baileys' },
      payload: {
        externalId: 'm-canon-1',
        chatId: LID_JID,
        from: '5511900000000',
        senderName: OWNER_NAME,
        content: { type: 'text', text: 'outbound msg with resolvedPhoneJid' },
        rawPayload: {
          isFromMe: true,
          resolvedPhoneJid: PHONE_JID,
          pushName: OWNER_NAME,
          messageTimestamp: 1765000040,
        },
      },
    });

    expect(chatsById.get('chat-lid-1')?.canonicalId).toBe(PHONE_JID);
    expect(chatsById.get('chat-lid-1')?.name).toBe('Carol AddressBook');
    expect(services.instances.getById).toHaveBeenCalledTimes(1);
  });

  const dmEvent = (
    id: string,
    chatId: string,
    opts: { pushName?: string; chatName?: string; resolvedPhoneJid?: string; channelType?: string },
  ) => ({
    id,
    timestamp: Date.now(),
    metadata: { instanceId: INSTANCE_ID, channelType: opts.channelType ?? 'whatsapp-baileys' },
    payload: {
      externalId: id,
      chatId,
      from: chatId,
      senderName: opts.pushName,
      chatName: opts.chatName,
      content: { type: 'text', text: 'hi' },
      rawPayload: { ...opts, messageTimestamp: 1765000050 },
    },
  });

  test('inbound DM with raw-JID name prefers remembered address-book name over message pushName', async () => {
    const [LID_AB, PHONE_AB] = ['178590734150952@lid', '5511900001235@s.whatsapp.net'];
    const { bus, fire } = captureBus();
    const store: FakeStore = {
      instances: [{ id: INSTANCE_ID, profileName: OWNER_NAME, ownerIdentifier: '5511900000000@s.whatsapp.net' }],
      chats: [],
      mappings: [],
      identities: [],
      participants: [],
    };
    await setupContactNamesListener(bus, createFakeDb(store));
    const { services, chatsById } = makePersistenceHarness({
      existingChat: { id: 'c-ab', externalId: LID_AB, canonicalId: null, name: LID_AB },
    });
    await setupMessagePersistence(bus, services);
    await fire('custom.contacts.names', {
      metadata: { instanceId: INSTANCE_ID },
      payload: { names: [{ jid: PHONE_AB, name: 'Alice AddressBook' }] },
    });
    await fire(
      'message.received',
      dmEvent('e-ab', LID_AB, { pushName: 'Alice Push', chatName: LID_AB, resolvedPhoneJid: PHONE_AB }),
    );
    expect(chatsById.get('c-ab')?.name).toBe('Alice AddressBook');

    // Subsequent inbound messages with raw/missing chatName keep the remembered name with 0 extra DB reads
    const ownerReads = (services.instances.getById as ReturnType<typeof mock>).mock.calls.length;
    await fire('message.received', dmEvent('e-ab-2', LID_AB, { pushName: 'Alice Push', chatName: LID_AB }));
    await fire('message.received', dmEvent('e-ab-3', LID_AB, { pushName: 'Alice Push 2' }));
    expect(chatsById.get('c-ab')?.name).toBe('Alice AddressBook');
    expect(services.instances.getById).toHaveBeenCalledTimes(ownerReads);
  });

  test('inbound stale DM with pushName and resolvedPhoneJid prefers known contact name, else keeps pushName', async () => {
    const run = async (id: string, lid: string, phone: string, name: string, identity?: Record<string, string>) => {
      const { bus, fire } = captureBus();
      const { services, chatsById } = makePersistenceHarness({
        existingChat: { id, externalId: lid, canonicalId: null, name },
        contactNameByIdentity: identity,
      });
      await setupMessagePersistence(bus, services);
      await fire('message.received', dmEvent(`e-${id}`, lid, { pushName: 'Dan Push', resolvedPhoneJid: phone }));
      return chatsById.get(id)?.name;
    };
    const [p1, p2, p3] = ['5511900001236', '5511900001237', '5511900001238'].map((n) => `${n}@s.whatsapp.net`) as [
      string,
      string,
      string,
    ];
    const long = 'K'.repeat(300);
    expect(await run('k1', '178590734150953@lid', p1, OWNER_NAME, { [p1]: 'Carol AddressBook' })).toBe(
      'Carol AddressBook',
    );
    expect(await run('k2', '178590734150954@lid', p2, '178590734150954@lid')).toBe('Dan Push');
    expect(await run('k3', '178590734150955@lid', p3, '178590734150955@lid', { [p3]: long })).toBe(long.slice(0, 255));
  });

  test('valid DM adds 0 instances.getById reads', async () => {
    const { bus, fire } = captureBus();
    const { services } = makePersistenceHarness({
      existingChat: { id: 'c-v', externalId: PHONE_JID, canonicalId: PHONE_JID, name: 'Alice' },
    });
    await setupMessagePersistence(bus, services);
    await fire('message.received', dmEvent('e-v', PHONE_JID, { pushName: 'Alice', chatName: 'Alice' }));
    expect(services.instances.getById).toHaveBeenCalledTimes(0);
  });

  test('non-WhatsApp DM skips WhatsApp name fallback and resolveKnownDmContactName', async () => {
    const { bus, fire } = captureBus();
    const { services, chatsById } = makePersistenceHarness({
      existingChat: { id: 'c-tg', externalId: 'tg-123', canonicalId: null, name: null },
      contactNameByIdentity: { 'tg-123': 'Telegram Identity' },
      participantContactName: 'Telegram Participant',
    });
    await setupMessagePersistence(bus, services);
    await fire(
      'message.received',
      dmEvent('e-tg', 'tg-123', { pushName: 'TG Push', chatName: OWNER_NAME, channelType: 'telegram' }),
    );
    expect(services.persons.findContactNameByIdentities).not.toHaveBeenCalled();
    expect(services.chats.resolveDmContactName).not.toHaveBeenCalled();
    expect(chatsById.get('c-tg')?.name).toBeNull();
  });
});

// ============================================================================
// 2. sync-worker: updateDmChatName rejects raw JIDs and owner profileName
// ============================================================================

describe('sync-worker contacts sync DM naming (#1831)', () => {
  const INSTANCE_ID = 'inst-sync-1';
  const OWNER_NAME = 'Account Owner';

  async function runContactsSync(
    chat: { id: string; externalId: string; canonicalId: string | null; name: string | null; chatType?: string },
    contacts: Array<{ platformUserId: string; name?: string; isGroup?: boolean }>,
  ) {
    const { bus, fire } = captureBus();
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const services = {
      syncJobs: {
        getById: mock(async () => ({ id: 'job-1', status: 'pending' })),
        start: mock(async () => ({ id: 'job-1', status: 'running' })),
        complete: mock(async () => {}),
        fail: mock(async () => {}),
        updateProgress: mock(async () => {}),
      },
      instances: {
        getById: mock(async () => ({
          id: INSTANCE_ID,
          channel: 'whatsapp-baileys',
          profileName: OWNER_NAME,
          ownerIdentifier: '5511900000000@s.whatsapp.net',
        })),
      },
      persons: {
        findOrCreateIdentity: mock(async () => ({ isNew: false, wasLinked: false })),
      },
      chats: {
        findByExternalIdSmart: mock(async () => ({ chatType: 'dm', ...chat })),
        update: mock(async (id: string, patch: Record<string, unknown>) => {
          updates.push({ id, patch });
          if ('name' in patch) chat.name = patch.name as string | null;
          return { ...chat, ...patch };
        }),
      },
    } as unknown as Services;

    const registry = {
      get: () => ({
        fetchContacts: async (_id: string, opts: { onContact: (c: unknown) => Promise<void> }) => {
          for (const contact of contacts) await opts.onContact(contact);
        },
      }),
    };

    await setupSyncWorker(bus, services, registry as never);
    await fire('sync.started', {
      payload: { jobId: 'job-1', instanceId: INSTANCE_ID, type: 'contacts', config: {} },
      metadata: {},
    });
    return { updates, chat, getById: services.instances.getById };
  }

  test('loads instance owner once per contacts sync job, not once per contact', async () => {
    const { getById } = await runContactsSync(
      { id: 'c-batch', externalId: '5511900008888@s.whatsapp.net', canonicalId: null, name: null },
      [
        { platformUserId: '5511900008881@s.whatsapp.net', name: 'Eva', isGroup: false },
        { platformUserId: '5511900008882@s.whatsapp.net', name: 'Leo', isGroup: false },
      ],
    );

    expect(getById).toHaveBeenCalledTimes(1);
  });

  test('never writes a raw @lid JID from fetchContacts onto an unnamed DM', async () => {
    const { updates, chat } = await runContactsSync(
      { id: 'c1', externalId: '178590734150951@lid', canonicalId: null, name: null },
      [{ platformUserId: '178590734150951@lid', name: '178590734150951@lid', isGroup: false }],
    );

    expect(updates).toEqual([]);
    expect(chat.name).toBeNull();
  });

  test('never writes the owner profileName onto a non-self DM, and replaces an existing owner-named DM', async () => {
    const res1 = await runContactsSync(
      { id: 'c2', externalId: '5511900002222@s.whatsapp.net', canonicalId: null, name: null },
      [{ platformUserId: '5511900002222@s.whatsapp.net', name: OWNER_NAME, isGroup: false }],
    );
    expect(res1.updates).toEqual([]);
    expect(res1.chat.name).toBeNull();

    const res2 = await runContactsSync(
      { id: 'c3', externalId: '5511900003333@s.whatsapp.net', canonicalId: null, name: OWNER_NAME },
      [{ platformUserId: '5511900003333@s.whatsapp.net', name: 'Diana', isGroup: false }],
    );
    expect(res2.updates).toEqual([{ id: 'c3', patch: { name: 'Diana' } }]);
    expect(res2.chat.name).toBe('Diana');
  });
});

// ============================================================================
// 3. ChatService.nameForRead (enrichDmNames): skips raw-JID participant names
// ============================================================================

describe('ChatService.nameForRead raw-JID participant filtering (#1831)', () => {
  test('skips a participant whose displayName is a raw @lid JID and picks the real contact name', async () => {
    const store: FakeStore = {
      chats: [],
      instances: [],
      mappings: [],
      identities: [],
      participants: [
        { chatId: 'chat-enrich-1', platformUserId: '178590734150951', displayName: '178590734150951@lid' },
        { chatId: 'chat-enrich-1', platformUserId: '5511900004444', displayName: 'Eva' },
      ],
    };
    const svc = new ChatService(createFakeDb(store), null);
    const items = [
      {
        id: 'chat-enrich-1',
        instanceId: 'inst-1',
        externalId: '178590734150951@lid',
        canonicalId: '5511900004444@s.whatsapp.net',
        chatType: 'dm',
        name: '178590734150951@lid',
      },
    ];

    await svc.nameForRead(items as never);
    expect(items[0]?.name).toBe('Eva');
  });
});

// ============================================================================
// 4. event-listeners: custom.contacts.names guards & custom.lid-mapping.batch
//    late canonicalId contact-name replacement
// ============================================================================

describe('event-listeners DM naming & late canonicalId resolution (#1831)', () => {
  const INSTANCE_ID = 'inst-el-1';
  const OWNER_NAME = 'Account Owner';
  const OWNER_JID = '5511900000000@s.whatsapp.net';

  test('custom.contacts.names rejects raw JIDs and owner profileName, replaces owner-named DMs, and matches canonicalId', async () => {
    const store: FakeStore = {
      instances: [{ id: INSTANCE_ID, profileName: OWNER_NAME, ownerIdentifier: OWNER_JID }],
      chats: [
        {
          id: 'c-raw',
          instanceId: INSTANCE_ID,
          externalId: '111111111@lid',
          canonicalId: null,
          chatType: 'dm',
          name: null,
          deletedAt: null,
        },
        {
          id: 'c-own-guard',
          instanceId: INSTANCE_ID,
          externalId: '5511900001111@s.whatsapp.net',
          canonicalId: '5511900001111@s.whatsapp.net',
          chatType: 'dm',
          name: null,
          deletedAt: null,
        },
        {
          id: 'c-own-repair',
          instanceId: INSTANCE_ID,
          externalId: '5511900002222@s.whatsapp.net',
          canonicalId: '5511900002222@s.whatsapp.net',
          chatType: 'dm',
          name: OWNER_NAME,
          deletedAt: null,
        },
        {
          id: 'c-by-canon',
          instanceId: INSTANCE_ID,
          externalId: '222222222@lid',
          canonicalId: '5511900003333@s.whatsapp.net',
          chatType: 'dm',
          name: '222222222@lid',
          deletedAt: null,
        },
      ],
      mappings: [],
      identities: [],
      participants: [],
    };

    const { bus, fire } = captureBus();
    await setupContactNamesListener(bus, createFakeDb(store));

    await fire('custom.contacts.names', {
      metadata: { instanceId: INSTANCE_ID },
      payload: {
        names: [
          { jid: '111111111@lid', name: '111111111@lid' },
          { jid: '5511900001111@s.whatsapp.net', name: OWNER_NAME },
          { jid: '5511900002222@s.whatsapp.net', name: 'Frank' },
          { jid: '5511900003333@s.whatsapp.net', name: 'Grace' },
        ],
      },
    });

    expect(store.chats.find((c) => c.id === 'c-raw')?.name).toBeNull();
    expect(store.chats.find((c) => c.id === 'c-own-guard')?.name).toBeNull();
    expect(store.chats.find((c) => c.id === 'c-own-repair')?.name).toBe('Frank');
    expect(store.chats.find((c) => c.id === 'c-by-canon')?.name).toBe('Grace');
  });

  test('custom.lid-mapping.batch replaces raw @lid DM name using earlier custom.contacts.names entry for phone JID', async () => {
    const LID = '333333333@lid';
    const PHONE = '5511900004444@s.whatsapp.net';
    const store: FakeStore = {
      instances: [{ id: INSTANCE_ID, profileName: OWNER_NAME, ownerIdentifier: OWNER_JID }],
      chats: [
        {
          id: 'c-lid-late',
          instanceId: INSTANCE_ID,
          externalId: LID,
          canonicalId: null,
          chatType: 'dm',
          name: LID,
          deletedAt: null,
        },
      ],
      mappings: [],
      identities: [],
      participants: [],
    };

    const { bus, fire } = captureBus();
    const db = createFakeDb(store);
    await setupContactNamesListener(bus, db);
    await setupLidMappingListener(bus, db);

    // Address-book name arrives BEFORE the LID mapping exists
    await fire('custom.contacts.names', {
      metadata: { instanceId: INSTANCE_ID },
      payload: { names: [{ jid: PHONE, name: 'Hannah AddressBook' }] },
    });
    expect(store.chats[0]?.name).toBe(LID);

    // Later, LID mapping arrives and populates canonicalId
    await fire('custom.lid-mapping.batch', {
      metadata: { instanceId: INSTANCE_ID },
      payload: { mappings: [{ lidJid: LID, phoneJid: PHONE }] },
    });

    expect(store.chats[0]?.canonicalId).toBe(PHONE);
    expect(store.chats[0]?.name).toBe('Hannah AddressBook');
  });

  test('custom.lid-mapping.batch replaces raw @lid DM name from platform_identities or chat_participants (preferring address-book/identity over push name, skipping owner)', async () => {
    const LID_1 = '444444444@lid';
    const PHONE_1 = '5511900005555@s.whatsapp.net';
    const LID_2 = '555555555@lid';
    const PHONE_2 = '5511900006666@s.whatsapp.net';
    const LID_3 = '666666666@lid';
    const PHONE_3 = '5511900007777@s.whatsapp.net';

    const store: FakeStore = {
      instances: [{ id: INSTANCE_ID, profileName: OWNER_NAME, ownerIdentifier: OWNER_JID }],
      chats: [
        {
          id: 'c-ident',
          instanceId: INSTANCE_ID,
          externalId: LID_1,
          canonicalId: null,
          chatType: 'dm',
          name: LID_1,
          deletedAt: null,
        },
        {
          id: 'c-push',
          instanceId: INSTANCE_ID,
          externalId: LID_2,
          canonicalId: null,
          chatType: 'dm',
          name: LID_2,
          deletedAt: null,
        },
        {
          id: 'c-owner-only',
          instanceId: INSTANCE_ID,
          externalId: LID_3,
          canonicalId: null,
          chatType: 'dm',
          name: LID_3,
          deletedAt: null,
        },
      ],
      mappings: [],
      identities: [
        { instanceId: INSTANCE_ID, platformUserId: PHONE_1, platformUsername: 'Ivan Contact' },
        { instanceId: INSTANCE_ID, platformUserId: PHONE_3, platformUsername: OWNER_NAME },
      ],
      participants: [
        { chatId: 'c-ident', platformUserId: '444444444', displayName: 'Ivan Push' },
        { chatId: 'c-push', platformUserId: '5511900000000', displayName: OWNER_NAME },
        { chatId: 'c-push', platformUserId: '555555555', displayName: 'Julia Push' },
        { chatId: 'c-owner-only', platformUserId: '5511900000000', displayName: OWNER_NAME },
      ],
    };

    const { bus, fire } = captureBus();
    await setupLidMappingListener(bus, createFakeDb(store));

    await fire('custom.lid-mapping.batch', {
      metadata: { instanceId: INSTANCE_ID },
      payload: {
        mappings: [
          { lidJid: LID_1, phoneJid: PHONE_1 },
          { lidJid: LID_2, phoneJid: PHONE_2 },
          { lidJid: LID_3, phoneJid: PHONE_3 },
        ],
      },
    });

    expect(store.chats.find((c) => c.id === 'c-ident')?.canonicalId).toBe(PHONE_1);
    expect(store.chats.find((c) => c.id === 'c-ident')?.name).toBe('Ivan Contact');

    expect(store.chats.find((c) => c.id === 'c-push')?.canonicalId).toBe(PHONE_2);
    expect(store.chats.find((c) => c.id === 'c-push')?.name).toBe('Julia Push');

    expect(store.chats.find((c) => c.id === 'c-owner-only')?.canonicalId).toBe(PHONE_3);
    // Never replaced with the owner's profileName
    expect(store.chats.find((c) => c.id === 'c-owner-only')?.name).not.toBe(OWNER_NAME);
  });

  function dmStore(id: string, externalId: string, canonicalId: string | null, name: string | null): FakeStore {
    return {
      instances: [{ id: INSTANCE_ID, profileName: OWNER_NAME, ownerIdentifier: OWNER_JID }],
      chats: [{ id, instanceId: INSTANCE_ID, externalId, canonicalId, chatType: 'dm', name, deletedAt: null }],
      mappings: [],
      identities: [],
      participants: [],
    };
  }

  test('custom.contacts.names recognises a self-chat keyed by @lid via canonicalId', async () => {
    const SELF_LID = '777777777@lid';
    const store = dmStore('c-self', SELF_LID, OWNER_JID, null);
    const { bus, fire } = captureBus();
    await setupContactNamesListener(bus, createFakeDb(store));
    await fire('custom.contacts.names', {
      metadata: { instanceId: INSTANCE_ID },
      payload: { names: [{ jid: SELF_LID, name: OWNER_NAME }] },
    });
    expect(store.chats[0]?.name).toBe(OWNER_NAME);
  });

  test('tenant-world custom.contacts.names refuses to overwrite remembered name when RLS hides the instance', async () => {
    const [LID_T, PHONE_T] = ['888888888@lid', '5511900009999@s.whatsapp.net'];
    const [TENANT_A, TENANT_B] = ['11111111-1111-4111-8111-1111111111ea', '22222222-2222-4222-8222-2222222222eb'];
    const store = dmStore('c-t', LID_T, null, LID_T);
    const saved = store.instances;
    const { bus, fire } = captureBus();
    const db = createFakeDb(store);
    await setupContactNamesListener(bus, db);
    await setupLidMappingListener(bus, db);
    const ev = (t: string, payload: unknown) => ({
      metadata: { instanceId: INSTANCE_ID, envelopeVersion: 1, tenantId: t },
      payload,
    });
    await fire('custom.contacts.names', ev(TENANT_A, { names: [{ jid: PHONE_T, name: 'Nora' }] }));
    store.instances = [];
    await fire('custom.contacts.names', ev(TENANT_B, { names: [{ jid: PHONE_T, name: 'Mallory' }] }));
    store.instances = saved;
    await fire('custom.lid-mapping.batch', ev(TENANT_A, { mappings: [{ lidJid: LID_T, phoneJid: PHONE_T }] }));
    expect(store.chats[0]?.name).toBe('Nora');
  });

  test('300-character contact names are bounded to 255 characters in updateChatName, cache, and backfill', async () => {
    const [ld, lc, li] = ['D'.repeat(300), 'C'.repeat(300), 'I'.repeat(300)];
    const [pd, pc, pi] = [
      '5511900009003@s.whatsapp.net',
      '5511900009001@s.whatsapp.net',
      '5511900009002@s.whatsapp.net',
    ];
    const store = dmStore('c-d', pd, pd, null);
    store.chats.push(
      ...dmStore('c-c', '901@lid', null, '901@lid').chats,
      ...dmStore('c-i', '902@lid', null, '902@lid').chats,
    );
    store.identities.push({ instanceId: INSTANCE_ID, platformUserId: pi, platformUsername: li });
    const { bus, fire } = captureBus();
    const db = createFakeDb(store);
    await setupContactNamesListener(bus, db);
    await setupLidMappingListener(bus, db);
    const meta = { instanceId: INSTANCE_ID };
    const names = [
      { jid: pd, name: ld },
      { jid: pc, name: lc },
    ];
    const mappings = [
      { lidJid: '901@lid', phoneJid: pc },
      { lidJid: '902@lid', phoneJid: pi },
    ];
    await fire('custom.contacts.names', { metadata: meta, payload: { names } });
    expect(lookupRememberedContactName(INSTANCE_ID, [pc])).toBe(lc.slice(0, 255));
    await fire('custom.lid-mapping.batch', { metadata: meta, payload: { mappings } });
    expect(store.chats.map((c) => c.name)).toEqual([ld.slice(0, 255), lc.slice(0, 255), li.slice(0, 255)]);
  });
});
