/**
 * A handler sees which delivery it is on, and a RetryLaterError takes the normal
 * retry path without an error-level log line.
 *
 * No broker: one message per run, with the delivery count nats.js would parse.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ConsumerMessages } from 'nats';
import { configureLogging, getLogConfig } from '../../../logger';
import type { OmniEvent } from '../../types';
import { RetryLaterError, createSubscription } from '../subscription';

type Outcome = { value: 'acked' | 'naked' | 'termed' | null; attempts: (number | undefined)[]; deadLetters: number };

async function deliver(deliveryCount: number, fail: () => Error | undefined, maxRetries = 9): Promise<Outcome> {
  const outcome: Outcome = { value: null, attempts: [], deadLetters: 0 };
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
    handler: async (received) => {
      outcome.attempts.push(received.metadata.deliveryAttempt);
      const error = fail();
      if (error) throw error;
    },
    onDeadLetter: async () => {
      outcome.deadLetters++;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  return outcome;
}

let stderr: string[] = [];
const realWrite = process.stderr.write.bind(process.stderr);
const savedLevel = getLogConfig().level;

beforeEach(() => {
  stderr = [];
  configureLogging({ level: 'debug' });
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
});

afterEach(() => {
  process.stderr.write = realWrite;
  configureLogging({ level: savedLevel });
});

describe('subscription delivery attempt and RetryLaterError', () => {
  test('the handler sees the delivery count, from 1', async () => {
    expect((await deliver(1, () => undefined)).attempts).toEqual([1]);
    const fourth = await deliver(4, () => undefined);
    expect(fourth.attempts).toEqual([4]);
    expect(fourth.value).toBe('acked');
  });

  test('RetryLaterError is naked like any failure but stays out of the error log', async () => {
    const waiting = await deliver(1, () => new RetryLaterError('target not stored yet'));
    expect(waiting.value).toBe('naked');
    expect(stderr.join('')).not.toContain('Handler error');

    const failing = await deliver(1, () => new Error('boom'));
    expect(failing.value).toBe('naked');
    expect(stderr.join('')).toContain('Handler error');
  });

  test('RetryLaterError still dead-letters at the retry budget, so a handler must stop throwing it', async () => {
    const last = await deliver(10, () => new RetryLaterError('target not stored yet'));
    expect(last.value).toBe('termed');
    expect(last.deadLetters).toBe(1);
  });
});
