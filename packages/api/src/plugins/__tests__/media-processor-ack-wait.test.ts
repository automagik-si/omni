/**
 * The media consumer must not be redelivered while a delivery is still running.
 * One delivery can wait up to a minute for its message row before any download or
 * transcription starts, so its ack wait has to be longer than that wait.
 */
import { describe, expect, it, mock } from 'bun:test';
import { DEFAULT_CONSUMER_CONFIG } from '@omni/core';
import { __test__, setupMediaProcessor } from '../media-processor';

describe('media-processor consumer ack wait', () => {
  it('outlasts the wait for the persisted row of one delivery', async () => {
    const options: Record<string, { ackWaitMs?: number }> = {};
    const eventBus = {
      subscribe: mock(async (type: string, _handler: unknown, opts: { ackWaitMs?: number }) => {
        options[type] = opts;
        return { unsubscribe: mock(() => {}) };
      }),
      subscribePattern: mock(async () => ({ unsubscribe: mock(() => {}) })),
      publish: mock(async () => {}),
      publishGeneric: mock(async () => {}),
    };

    const services = { settings: { getSecret: mock(async () => undefined), getString: mock(async () => undefined) } };
    await setupMediaProcessor(eventBus as never, {} as never, services as never);

    const ackWaitMs = options['message.received']?.ackWaitMs ?? DEFAULT_CONSUMER_CONFIG.ackWaitMs;
    const rowWaitMs = __test__.persistedRowWait?.maxWaitMs ?? 60_000;
    expect(ackWaitMs).toBeGreaterThan(rowWaitMs);
  });
});
