import { describe, expect, it, mock } from 'bun:test';
import { EventEmitter } from 'node:events';
import { createInboundDedupeCache } from '@omni/channel-sdk';
import { setupMessageHandlers } from '../handlers/messages';
import { WhatsAppPlugin } from '../plugin';

describe('inbound message publish failures', () => {
  it('processes the rest of a batch and accepts redelivery after a publish failure', async () => {
    const ev = new EventEmitter();
    const sock = { ev, presenceSubscribe: mock(async () => {}) } as unknown as Parameters<
      typeof setupMessageHandlers
    >[0];
    const plugin = new WhatsAppPlugin();
    plugin.getApiBaseUrl = () => '';
    let firstAttempts = 0;
    const received = mock(async (_instanceId: string, id: string) => {
      if (id === 'FIRST' && ++firstAttempts === 1) {
        throw new Error('publish failed');
      }
    });
    plugin.handleMessageReceived = received as typeof plugin.handleMessageReceived;
    const cache = createInboundDedupeCache();
    setupMessageHandlers(sock, plugin, 'retry-test', undefined, cache);
    const upsert = ev.listeners('messages.upsert')[0] as (event: unknown) => Promise<void>;
    const message = (id: string) => ({
      key: { id, remoteJid: '12345@g.us', fromMe: false },
      message: { conversation: 'hello' },
    });
    try {
      await upsert({ type: 'notify', messages: [message('FIRST'), message('SECOND')] });
      await upsert({ type: 'notify', messages: [message('FIRST')] });
      expect(received.mock.calls.map((call) => call[1])).toEqual(['FIRST', 'SECOND', 'FIRST']);
    } finally {
      cache.dispose();
    }
  });
});
