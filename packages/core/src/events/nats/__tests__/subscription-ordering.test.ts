/**
 * Keyed concurrency: events with the same ordering key run one at a time in
 * delivery order; different keys run in parallel up to `concurrency`.
 *
 * No broker: a fake consumer that buffers messages until close() ends it.
 */

import { describe, expect, test } from 'bun:test';
import type { ConsumerMessages } from 'nats';
import type { OmniEvent } from '../../types';
import { createSubscription, keyedQueue } from '../subscription';

type Outcome = 'acked' | 'naked' | 'termed' | null;

function fakeMsg(outcomes: Outcome[], index: number, chatId: string) {
  const event = {
    id: `evt-${index}`,
    type: 'message.received',
    payload: { instanceId: 'inst-1', chatId },
    timestamp: Date.now(),
    metadata: { correlationId: `corr-${index}`, instanceId: 'inst-1' },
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

function bufferedConsumer(messages: unknown[]) {
  let closed = false;
  const waiter: { wake?: () => void } = {};
  return {
    async *[Symbol.asyncIterator]() {
      for (const msg of messages) yield msg;
      while (!closed)
        await new Promise<void>((resolve) => {
          waiter.wake = resolve;
        });
    },
    async close() {
      closed = true;
      waiter.wake?.();
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
const byChat = (event: OmniEvent) => `${event.metadata.instanceId}:${(event.payload as { chatId: string }).chatId}`;

/** Each handler call blocks until released by its event id. */
function gatedHandler() {
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  return {
    started,
    release: (id: string) => gates.get(id)?.(),
    handler: async (event: OmniEvent) => {
      started.push(event.id);
      await new Promise<void>((resolve) => gates.set(event.id, resolve));
    },
  };
}

describe('subscription ordering key', () => {
  test('same chat runs in order, other chats run alongside it', async () => {
    const outcomes: Outcome[] = [];
    const chats = ['a', 'a', 'b', 'c'];
    const consumer = bufferedConsumer(chats.map((chat, i) => fakeMsg(outcomes, i, chat)));
    const h = gatedHandler();

    const sub = createSubscription({
      pattern: 'message.received.>',
      consumer: consumer as unknown as ConsumerMessages,
      concurrency: 4,
      orderingKey: byChat,
      handler: h.handler,
    });
    await tick();
    // evt-1 (chat a) waits for evt-0; b and c start at once.
    expect(h.started).toEqual(['evt-0', 'evt-2', 'evt-3']);

    h.release('evt-0');
    await tick();
    expect(h.started).toEqual(['evt-0', 'evt-2', 'evt-3', 'evt-1']);

    for (const id of ['evt-1', 'evt-2', 'evt-3']) h.release(id);
    await tick();
    expect(outcomes).toEqual(['acked', 'acked', 'acked', 'acked']);
    await sub.unsubscribe();
  });

  test('a message still waiting for its chat at shutdown is handed back, not run', async () => {
    const outcomes: Outcome[] = [];
    const consumer = bufferedConsumer(['a', 'a'].map((chat, i) => fakeMsg(outcomes, i, chat)));
    const h = gatedHandler();

    const sub = createSubscription({
      pattern: 'message.received.>',
      consumer: consumer as unknown as ConsumerMessages,
      concurrency: 4,
      orderingKey: byChat,
      handler: h.handler,
    });
    await tick();
    expect(h.started).toEqual(['evt-0']);

    const stopping = sub.unsubscribe();
    await tick();
    h.release('evt-0');
    await stopping;
    await tick();

    expect(h.started).toEqual(['evt-0']);
    expect(outcomes).toEqual(['acked', 'naked']);
  });
});

describe('keyedQueue', () => {
  test('runs one key in order, survives a failed task, and forgets settled keys', async () => {
    const queue = keyedQueue();
    const order: string[] = [];
    const failed = queue.run('a', async () => {
      await tick();
      order.push('a1');
      throw new Error('boom');
    });
    const second = queue.run('a', async () => {
      order.push('a2');
    });
    const other = queue.run('b', async () => {
      order.push('b1');
    });
    expect(queue.size()).toBe(2);

    await expect(failed).rejects.toThrow('boom');
    await second;
    await other;
    await tick();

    expect(order).toEqual(['b1', 'a1', 'a2']);
    expect(queue.size()).toBe(0);
  });

  test('a key queued after its first task settled still waits for the task running now', async () => {
    const queue = keyedQueue();
    const order: string[] = [];
    const gate: { release?: () => void } = {};
    const first = queue.run('a', async () => {
      order.push('a1');
    });
    const second = queue.run(
      'a',
      () =>
        new Promise<void>((resolve) => {
          order.push('a2-start');
          gate.release = () => {
            order.push('a2-end');
            resolve();
          };
        }),
    );
    await first;
    await tick();
    const third = queue.run('a', async () => {
      order.push('a3');
    });
    await tick();
    gate.release?.();
    await second;
    await third;

    expect(order).toEqual(['a1', 'a2-start', 'a2-end', 'a3']);
  });
});
