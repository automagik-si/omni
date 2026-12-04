import { describe, expect, test } from 'bun:test';
import type { EventBus, OmniEvent } from '@omni/core';
import type { Database } from '@omni/db';
import { setupEventPersistence } from '../event-persistence';

describe('event journal persistence', () => {
  for (const type of ['message.received', 'message.sent'] as const) {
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
