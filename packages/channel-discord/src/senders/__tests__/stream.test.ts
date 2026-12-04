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
