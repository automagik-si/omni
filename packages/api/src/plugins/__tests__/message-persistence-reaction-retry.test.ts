import { describe, expect, mock, test } from 'bun:test';
import { type EventBus, type OmniEvent, RetryLaterError } from '@omni/core';
import type { Services } from '../../services';
import { setupMessagePersistence } from '../message-persistence';

async function harness() {
  const handlers = new Map<string, (event: OmniEvent) => Promise<void>>();
  const state = { chat: false, message: false };
  const addReaction = mock(async () => undefined);
  const removeReaction = mock(async () => undefined);
  await setupMessagePersistence(
    {
      subscribe: async (type: string, handler: (event: OmniEvent) => Promise<void>) => {
        handlers.set(type, handler);
      },
    } as unknown as EventBus,
    {
      db: {},
      chats: {
        findByExternalIdSmart: async () => (state.chat ? { id: 'chat-1', channel: 'discord' } : null),
      },
      messages: {
        getByExternalId: async () => (state.message ? { id: 'message-1' } : null),
        addReaction,
        removeReaction,
      },
    } as unknown as Services,
  );
  const fire = (type: string, attempt = 1) => {
    const handler = handlers.get(type);
    if (!handler) throw new Error(`Missing ${type} handler`);
    return handler({
      id: 'reaction-event',
      type,
      timestamp: 1_700_000_000_000,
      metadata: { instanceId: 'instance-1', deliveryAttempt: attempt },
      payload: { chatId: 'channel-1', messageId: 'external-1', from: 'actor-1', emoji: '+' },
    } as OmniEvent);
  };
  return { state, addReaction, removeReaction, fire };
}

describe('reaction persistence retries', () => {
  for (const missing of ['chat', 'message'] as const) {
    test(`a reaction waits for its missing ${missing} and applies after redelivery`, async () => {
      const h = await harness();
      h.state.chat = missing !== 'chat';
      await expect(h.fire('reaction.received')).rejects.toBeInstanceOf(RetryLaterError);
      expect(h.addReaction).not.toHaveBeenCalled();
      h.state.chat = true;
      h.state.message = true;
      await h.fire('reaction.received', 2);
      expect(h.addReaction).toHaveBeenCalledTimes(1);
    });
  }

  for (const type of ['reaction.received', 'reaction.removed']) {
    test(`${type} propagates a database failure for redelivery`, async () => {
      const h = await harness();
      h.state.chat = true;
      h.state.message = true;
      const failure = new Error('write unavailable');
      const write = type === 'reaction.received' ? h.addReaction : h.removeReaction;
      write.mockImplementationOnce(async () => {
        throw failure;
      });
      await expect(h.fire(type)).rejects.toBe(failure);
      await h.fire(type, 2);
      expect(write).toHaveBeenCalledTimes(2);
    });
  }
});
