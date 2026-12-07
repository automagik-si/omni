import { describe, expect, test } from 'bun:test';
import type { EventBus, OmniEvent } from '@omni/core';
import type { Database } from '@omni/db';
import { setupEventPersistence } from '../event-persistence';

async function handlerFailingWith(type: 'message.received' | 'message.sent', failure: unknown) {
  const handlers = new Map<string, (event: OmniEvent) => Promise<void>>();
  const db = {
    insert: () => ({
      values: () => ({
        onConflictDoUpdate: async () => {
          throw failure;
        },
      }),
    }),
  } as unknown as Database;
  await setupEventPersistence(
    {
      subscribe: async (eventType: string, handler: (event: OmniEvent) => Promise<void>) => {
        handlers.set(eventType, handler);
      },
      subscribePattern: async () => undefined,
    } as unknown as EventBus,
    db,
  );
  const handler = handlers.get(type);
  if (!handler) throw new Error(`Missing ${type} handler`);
  return handler;
}

const eventOf = (type: string) =>
  ({
    id: '3f8b1c2e-5d4a-4b6c-9e7f-0a1b2c3d4e5f',
    type,
    timestamp: 1700000000000,
    metadata: {},
    payload: { externalId: 'message-1', chatId: 'chat-1', content: { type: 'text' } },
  }) as unknown as OmniEvent;

describe('event journal persistence', () => {
  for (const type of ['message.received', 'message.sent'] as const) {
    test(`${type} acks a row the row-level security check refuses, since a retry fails the same way`, async () => {
      const refusal = Object.assign(new Error('insert failed'), {
        cause: Object.assign(new Error('new row violates row-level security policy'), { code: '42501' }),
      });
      const handler = await handlerFailingWith(type, refusal);
      await expect(handler(eventOf(type))).resolves.toBeUndefined();
    });

    test(`${type} propagates a missing table privilege for retry`, async () => {
      const denied = Object.assign(new Error('insert failed'), {
        cause: Object.assign(new Error('permission denied for table omni_events'), { code: '42501' }),
      });
      const handler = await handlerFailingWith(type, denied);
      await expect(handler(eventOf(type))).rejects.toBe(denied);
    });

    test(`${type} propagates a journal write failure for retry`, async () => {
      const handlers = new Map<string, (event: OmniEvent) => Promise<void>>();
      const failure = new Error('journal unavailable');
      const db = {
        insert: () => ({
          values: () => ({
            onConflictDoUpdate: async () => {
              throw failure;
            },
          }),
        }),
      } as unknown as Database;
      await setupEventPersistence(
        {
          subscribe: async (eventType: string, handler: (event: OmniEvent) => Promise<void>) => {
            handlers.set(eventType, handler);
          },
          subscribePattern: async () => undefined,
        } as unknown as EventBus,
        db,
      );
      const handler = handlers.get(type);
      if (!handler) throw new Error(`Missing ${type} handler`);
      const event = {
        id: '3f8b1c2e-5d4a-4b6c-9e7f-0a1b2c3d4e5f',
        type,
        timestamp: 1700000000000,
        metadata: {},
        payload: { externalId: 'message-1', chatId: 'chat-1', content: { type: 'text' } },
      } as unknown as OmniEvent;
      await expect(handler(event)).rejects.toBe(failure);
    });
  }
});
