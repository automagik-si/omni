import { describe, expect, test } from 'bun:test';
import type { EventBus, OmniEvent } from '@omni/core';
import type { Services } from '../../services';
import { setupMessagePersistence } from '../message-persistence';

async function subscribeOptions() {
  type Opts = {
    ackWaitMs?: number;
    concurrency?: number;
    batchSize?: number;
    maxRetries?: number;
    orderingKey?: (event: OmniEvent) => string;
  };
  const options = new Map<string, Opts | undefined>();
  await setupMessagePersistence(
    {
      subscribe: async (type: string, _handler: unknown, opts?: Opts) => {
        options.set(type, opts);
      },
    } as unknown as EventBus,
    { consumerOffsets: { getOffset: async () => 0 } } as unknown as Services,
  );
  return options;
}

describe('message persistence ack wait', () => {
  test('message.received consumer waits 15 minutes before redelivery', async () => {
    const options = await subscribeOptions();
    expect(options.get('message.received')?.concurrency).toBe(4);
    expect(options.get('message.received')?.ackWaitMs).toBe(15 * 60_000);
  });

  test('message.sent consumer waits 15 minutes before redelivery', async () => {
    const options = await subscribeOptions();
    expect(options.get('message.sent')?.concurrency).toBe(4);
    expect(options.get('message.sent')?.ackWaitMs).toBe(15 * 60_000);
  });

  test('persistence consumers pull at most 10 messages so the local queue stays inside ack_wait', async () => {
    const options = await subscribeOptions();
    expect(options.get('message.received')?.batchSize).toBe(10);
    expect(options.get('message.sent')?.batchSize).toBe(10);
  });

  test('other persistence consumers keep the default pull size', async () => {
    const options = await subscribeOptions();
    expect(options.get('message.delivered')?.batchSize).toBeUndefined();
    expect(options.get('message.read')?.batchSize).toBeUndefined();
  });

  test('received and sent messages survive shutdown hand-backs before the dead letter', async () => {
    const options = await subscribeOptions();
    expect(options.get('message.received')?.maxRetries).toBe(9);
    expect(options.get('message.sent')?.maxRetries).toBe(9);
  });

  test('received and sent lanes order by chat of one instance', async () => {
    const options = await subscribeOptions();
    const event = (chatId: string | undefined, instanceId: string, id: string) =>
      ({ id, payload: { chatId }, metadata: { instanceId } }) as unknown as OmniEvent;
    for (const lane of ['message.received', 'message.sent']) {
      const key = options.get(lane)?.orderingKey;
      expect(key).toBeDefined();
      expect(key?.(event('chat-1', 'inst-1', 'e1'))).toBe(key?.(event('chat-1', 'inst-1', 'e2')));
      expect(key?.(event('chat-1', 'inst-1', 'e1'))).not.toBe(key?.(event('chat-1', 'inst-2', 'e1')));
      // Different chats of one instance run in parallel.
      expect(key?.(event('chat-1', 'inst-1', 'e1'))).not.toBe(key?.(event('chat-2', 'inst-1', 'e2')));
      // No chat id: each event is its own key, so it never waits behind another.
      expect(key?.(event(undefined, 'inst-1', 'e1'))).not.toBe(key?.(event(undefined, 'inst-1', 'e2')));
    }
  });
});
