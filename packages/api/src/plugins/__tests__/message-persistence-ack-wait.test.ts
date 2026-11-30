import { describe, expect, test } from 'bun:test';
import type { EventBus } from '@omni/core';
import type { Services } from '../../services';
import { setupMessagePersistence } from '../message-persistence';

async function subscribeOptions() {
  const options = new Map<string, { ackWaitMs?: number; concurrency?: number } | undefined>();
  await setupMessagePersistence(
    {
      subscribe: async (type: string, _handler: unknown, opts?: { ackWaitMs?: number; concurrency?: number }) => {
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
});
