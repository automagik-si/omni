import { expect, mock, test } from 'bun:test';
import type { Client } from 'discord.js';
import { DiscordStreamSender } from '../stream';

test('requests fallback when an error removes a partial reply', async () => {
  const message = { delete: mock(async () => {}), edit: mock(async () => {}) };
  const channel = { isTextBased: () => true, send: mock(async () => message) };
  const client = {
    channels: { cache: { get: () => channel }, fetch: async () => channel },
  } as unknown as Client;
  const sender = new DiscordStreamSender(client, 'channel-1');
  await sender.onContentDelta({ phase: 'content', content: 'Partial reply' });
  expect(channel.send).toHaveBeenCalledTimes(1);

  const retained = await sender.onError({ phase: 'error', error: 'timeout' });

  expect(message.delete).toHaveBeenCalledTimes(1);
  expect(retained).toBe(false);
});

test('keeps the partial reply as the answer when its delete fails', async () => {
  const message = {
    delete: mock(async () => {
      throw new Error('missing permissions');
    }),
    edit: mock(async () => {}),
  };
  const channel = { isTextBased: () => true, send: mock(async () => message) };
  const client = {
    channels: { cache: { get: () => channel }, fetch: async () => channel },
  } as unknown as Client;
  const sender = new DiscordStreamSender(client, 'channel-1');
  await sender.onContentDelta({ phase: 'content', content: 'Partial reply' });

  const retained = await sender.onError({ phase: 'error', error: 'timeout' });

  expect(message.delete).toHaveBeenCalledTimes(1);
  expect(retained).toBe(true);
});

test.each([false, true])(
  'requests fallback for an undeleted thinking placeholder (queued content: %s)',
  async (queued) => {
    const message = {
      delete: mock(async () => {
        throw new Error('missing permissions');
      }),
      edit: mock(async () => {}),
    };
    const channel = { isTextBased: () => true, send: mock(async () => message) };
    const client = {
      channels: { cache: { get: () => channel }, fetch: async () => channel },
    } as unknown as Client;
    const sender = new DiscordStreamSender(client, 'channel-1');
    await sender.onThinkingDelta({ phase: 'thinking', thinking: 'Looking', thinkingElapsedMs: 0 });
    (sender as unknown as { thinkingStartMs: number }).thinkingStartMs = Date.now() - 60_000;
    await sender.onThinkingDelta({ phase: 'thinking', thinking: 'Looking up', thinkingElapsedMs: 60_000 });
    if (queued) await sender.onContentDelta({ phase: 'content', content: 'Pending' });
    expect(channel.send).toHaveBeenCalledTimes(1);

    const retained = await sender.onError({ phase: 'error', error: 'timeout' });

    expect(retained).toBe(false);
  },
);

test('waits for an in-flight placeholder before deciding whether to fall back', async () => {
  const message = {
    delete: mock(async () => {
      throw new Error('missing permissions');
    }),
  };
  let release = () => {};
  const pending = new Promise<typeof message>((resolve) => {
    release = () => resolve(message);
  });
  const channel = { send: mock(() => pending) };
  const client = { channels: { fetch: async () => channel } } as unknown as Client;
  const sender = new DiscordStreamSender(client, 'channel-1');
  const sending = sender.onContentDelta({ phase: 'content', content: 'Partial' });
  await Bun.sleep(0);
  expect(channel.send).toHaveBeenCalledTimes(1);
  const retained = sender.onError({ phase: 'error', error: 'timeout' });
  release();
  await sending;
  expect(await retained).toBe(true);
  expect(message.delete).toHaveBeenCalledTimes(1);
});
