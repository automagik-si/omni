import { describe, expect, test } from 'bun:test';
import type { EventBus, GenericEventHandler, OmniEvent } from '@omni/core';
import { buildSubject, matchesPattern } from '@omni/core/events/nats';
import type { Database } from '@omni/db';
import { getTableName } from 'drizzle-orm';
import { setupChatUnreadListener, setupContactNamesListener, setupLidMappingListener } from '../event-listeners';

async function deliver(
  setup: (bus: EventBus, db: Database) => Promise<void>,
  type: OmniEvent['type'],
  payload: Record<string, unknown>,
) {
  const writes: Array<{ table: string; values: Record<string, unknown> }> = [];
  const handlers = new Map<string, GenericEventHandler>();
  const bus = {
    subscribePattern: async (pattern: string, handler: GenericEventHandler) => {
      handlers.set(pattern, handler);
    },
  } as unknown as EventBus;
  const db = {
    insert: (table: Parameters<typeof getTableName>[0]) => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: async () => {
          writes.push({ table: getTableName(table), values });
        },
      }),
    }),
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [{ id: 'chat-1', name: null }] }) }),
    }),
    update: (table: Parameters<typeof getTableName>[0]) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          writes.push({ table: getTableName(table), values });
          return Object.assign(Promise.resolve([]), { returning: async () => [{ id: 'chat-1' }] });
        },
      }),
    }),
  } as unknown as Database;
  await setup(bus, db);
  const subject = buildSubject(type, 'whatsapp-baileys', 'inst-1');
  const event: Parameters<GenericEventHandler>[0] = {
    id: 'evt-1',
    type,
    payload,
    timestamp: Date.now(),
    metadata: { instanceId: 'inst-1', channelType: 'whatsapp-baileys', correlationId: 'corr-1' },
  };
  for (const [pattern, handler] of handlers) {
    if (matchesPattern(subject, pattern)) await handler(event);
  }
  return writes;
}

describe('custom event listener subject routing', () => {
  test('persists LID mappings published with channel and instance tokens', async () => {
    const writes = await deliver(setupLidMappingListener, 'custom.lid-mapping.batch', {
      mappings: [{ lidJid: 'fixture@lid', phoneJid: 'fixture@s.whatsapp.net' }],
    });
    expect(writes).toContainEqual({
      table: 'chat_id_mappings',
      values: expect.objectContaining({ lidId: 'fixture@lid', phoneId: 'fixture@s.whatsapp.net' }),
    });
  });

  test('persists contact names published with channel and instance tokens', async () => {
    const writes = await deliver(setupContactNamesListener, 'custom.contacts.names', {
      names: [{ jid: 'fixture@lid', name: 'Contact' }],
    });
    expect(writes).toContainEqual({ table: 'chats', values: expect.objectContaining({ name: 'Contact' }) });
  });

  test('persists unread counts published with channel and instance tokens', async () => {
    const writes = await deliver(setupChatUnreadListener, 'custom.chat.unread-updated', {
      chatId: 'fixture@lid',
      unreadCount: 7,
    });
    expect(writes).toContainEqual({ table: 'chats', values: expect.objectContaining({ unreadCount: 7 }) });
  });
});
