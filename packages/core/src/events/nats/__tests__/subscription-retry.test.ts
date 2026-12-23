/**
 * Retry budget: nats.js numbers deliveries from 1. With maxRetries N, a message
 * that always fails is retried on deliveries 1..N and dead-lettered once on
 * delivery N + 1, which is the consumer's max_deliver.
 *
 * No broker: one message per run, with the delivery count nats.js would parse.
 */

import { describe, expect, test } from 'bun:test';
import type { ConsumerMessages } from 'nats';
import type { OmniEvent } from '../../types';
import { createSubscription } from '../subscription';

type Outcome = 'acked' | 'naked' | 'termed' | null;

async function failOnDelivery(deliveryCount: number, maxRetries: number) {
  const outcome: { value: Outcome; deadLetters: number[] } = { value: null, deadLetters: [] };
  const event = {
    id: 'evt-1',
    type: 'message.received',
    payload: { instanceId: 'inst-1', chatId: 'chat-1' },
    timestamp: Date.now(),
    metadata: { correlationId: 'corr-1' },
  } as OmniEvent;
  const msg = {
    data: new TextEncoder().encode(JSON.stringify(event)),
    headers: undefined,
    info: { streamSequence: 1, deliveryCount, redeliveryCount: deliveryCount },
    ack: () => {
      outcome.value = 'acked';
    },
    nak: () => {
      outcome.value = 'naked';
    },
    term: () => {
      outcome.value = 'termed';
    },
  };
  const consumer = {
    async *[Symbol.asyncIterator]() {
      yield msg;
    },
    close: async () => undefined,
  };
  createSubscription({
    pattern: 'message.received.>',
    consumer: consumer as unknown as ConsumerMessages,
    maxRetries,
    retryDelayMs: 1,
    handler: async () => {
      throw new Error('boom');
    },
    onDeadLetter: async (_event, _error, retryCount) => {
      outcome.deadLetters.push(retryCount);
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  return outcome;
}

describe('subscription retry budget', () => {
  test('retries on every delivery up to maxRetries, then dead-letters on the last one', async () => {
    for (let delivery = 1; delivery <= 9; delivery++) {
      const outcome = await failOnDelivery(delivery, 9);
      expect(outcome.value).toBe('naked');
      expect(outcome.deadLetters).toEqual([]);
    }
    const last = await failOnDelivery(10, 9);
    expect(last.value).toBe('termed');
    expect(last.deadLetters).toEqual([9]);
  });
});
