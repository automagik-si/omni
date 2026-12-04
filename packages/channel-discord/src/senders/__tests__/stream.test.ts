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

test('asks for the fallback when only a thinking placeholder was shown and its delete fails', async () => {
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
  expect(channel.send).toHaveBeenCalledTimes(1);

  const retained = await sender.onError({ phase: 'error', error: 'timeout' });

  expect(retained).toBe(false);
});
