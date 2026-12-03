import { describe, expect, test } from 'bun:test';
import type { EventBus } from '@omni/core';
import type { Services } from '../../services';
import { setupMessagePersistence } from '../message-persistence';

async function subscribeOptions() {
  const options = new Map<
    string,
    { ackWaitMs?: number; concurrency?: number; batchSize?: number; maxRetries?: number } | undefined
  >();
  await setupMessagePersistence(
    {
      subscribe: async (
        type: string,
        _handler: unknown,
        opts?: { ackWaitMs?: number; concurrency?: number; batchSize?: number; maxRetries?: number },
      ) => {
        options.set(type, opts);
      },
    } as unknown as EventBus,
    { consumerOffsets: { getOffset: async () => 0 } } as unknown as Services,
  );
  return options;
}

describe('message persistence ack wait', () => {
  test('serial message.received consumer waits 15 minutes before redelivery', async () => {
    const options = await subscribeOptions();
    expect(options.get('message.received')?.concurrency).toBe(1);
    expect(options.get('message.received')?.ackWaitMs).toBe(15 * 60_000);
  });

  test('serial message.sent consumer waits 15 minutes before redelivery', async () => {
    const options = await subscribeOptions();
    expect(options.get('message.sent')?.concurrency).toBe(1);
    expect(options.get('message.sent')?.ackWaitMs).toBe(15 * 60_000);
  });

  test('serial persistence consumers pull at most 10 messages so the local queue stays inside ack_wait', async () => {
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
});
