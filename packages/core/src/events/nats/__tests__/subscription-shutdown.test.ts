/**
 * Shutdown of a pull subscription: stop pulling, hand back what was pulled but
 * not started, and let the running handler ack before unsubscribe resolves.
 * Without this, a deploy during a backlog left pulled messages ack-pending until
 * ack_wait (15 min) and cut running handlers off when the DB pool closed.
 *
 * No broker: a fake consumer that buffers messages until close() ends it.
 */

import { describe, expect, test } from 'bun:test';
import type { ConsumerMessages } from 'nats';
import type { OmniEvent } from '../../types';
import { createSubscription } from '../subscription';

type Outcome = 'acked' | 'naked' | 'termed' | null;

function fakeMsg(outcomes: Outcome[], index: number) {
  const event = {
    id: crypto.randomUUID(),
    type: 'message.received',
    payload: { instanceId: 'inst-1', chatId: `chat-${index}` },
    timestamp: Date.now(),
    metadata: { correlationId: `corr-${index}` },
  } as OmniEvent;
  outcomes[index] = null;
  return {
    data: new TextEncoder().encode(JSON.stringify(event)),
    headers: undefined,
    info: { streamSequence: index + 1, deliveryCount: 1, redeliveryCount: 1 },
    ack: () => {
      outcomes[index] = 'acked';
    },
    nak: () => {
      outcomes[index] = 'naked';
    },
    term: () => {
      outcomes[index] = 'termed';
    },
  };
}

/**
 * Yields the buffered messages; after close() it yields what is left, then ends.
 * Like nats.js, close() settles only when the consuming loop has asked for the
 * next message and the iterator has finished, so a loop parked elsewhere keeps
 * close() pending.
 */
function bufferedConsumer(messages: unknown[]) {
  let closed = false;
  const waiter: { wake?: () => void } = {};
  const ended: { resolve?: () => void } = {};
  const done = new Promise<void>((resolve) => {
    ended.resolve = resolve;
  });
  return {
    closeCalls: 0,
    async *[Symbol.asyncIterator]() {
      try {
        for (const msg of messages) yield msg;
        while (!closed)
          await new Promise<void>((resolve) => {
            waiter.wake = resolve;
          });
      } finally {
        ended.resolve?.();
      }
    },
    close() {
      this.closeCalls++;
      closed = true;
      waiter.wake?.();
      return done;
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('subscription shutdown', () => {
  test('waits for the running handler, then hands back pulled messages that never started', async () => {
    const outcomes: Outcome[] = [];
    const consumer = bufferedConsumer([0, 1, 2].map((i) => fakeMsg(outcomes, i)));
    const gate: { release?: () => void } = {};
    const handled: string[] = [];

    const sub = createSubscription({
      pattern: 'message.received.>',
      consumer: consumer as unknown as ConsumerMessages,
      concurrency: 1,
      handler: async (event) => {
        handled.push((event.payload as { chatId: string }).chatId);
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      },
    });
    await tick();
    expect(handled).toEqual(['chat-0']);

    let unsubscribed = false;
    const stopping = sub.unsubscribe().then(() => {
      unsubscribed = true;
    });
    await tick();
    // The handler is still running, so unsubscribe has not returned.
    expect(unsubscribed).toBe(false);
    expect(consumer.closeCalls).toBe(1);

    gate.release?.();
    await stopping;
    await tick();

    expect(handled).toEqual(['chat-0']);
    expect(outcomes).toEqual(['acked', 'naked', 'naked']);
    expect(sub.isAlive?.()).toBe(false);
  });

  test('a stuck handler cannot hold shutdown past the grace period', async () => {
    const outcomes: Outcome[] = [];
    const consumer = bufferedConsumer([0, 1, 2].map((i) => fakeMsg(outcomes, i)));
    const sub = createSubscription({
      pattern: 'message.received.>',
      consumer: consumer as unknown as ConsumerMessages,
      concurrency: 1,
      shutdownGraceMs: 50,
      handler: () => new Promise<void>(() => {}),
    });
    await tick();

    const started = Date.now();
    await sub.unsubscribe();
    expect(Date.now() - started).toBeLessThan(1_000);
    await tick();

    // The stuck message is left to ack_wait; the one waiting for a slot went back.
    expect(outcomes[0]).toBeNull();
    expect(outcomes[1]).toBe('naked');
  });

  test('a second unsubscribe waits for the same shutdown instead of starting another', async () => {
    const outcomes: Outcome[] = [];
    const consumer = bufferedConsumer([0, 1].map((i) => fakeMsg(outcomes, i)));
    const gate: { release?: () => void } = {};
    const sub = createSubscription({
      pattern: 'message.received.>',
      consumer: consumer as unknown as ConsumerMessages,
      concurrency: 1,
      handler: () =>
        new Promise<void>((resolve) => {
          gate.release = resolve;
        }),
    });
    await tick();

    // A plugin stops its subscription early; the bus stops it again on close.
    const first = sub.unsubscribe();
    const second = sub.unsubscribe();
    expect(second).toBe(first);
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
    expect(consumer.closeCalls).toBe(1);

    gate.release?.();
    await second;
    await sub.unsubscribe();
    expect(consumer.closeCalls).toBe(1);
    expect(outcomes).toEqual(['acked', 'naked']);
  });

  test('returns at once when nothing is running', async () => {
    const outcomes: Outcome[] = [];
    const consumer = bufferedConsumer([]);
    const sub = createSubscription({
      pattern: 'message.received.>',
      consumer: consumer as unknown as ConsumerMessages,
      handler: async () => {},
    });
    const started = Date.now();
    await sub.unsubscribe();
    expect(Date.now() - started).toBeLessThan(500);
    expect(outcomes).toEqual([]);
  });
});
