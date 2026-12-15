/**
 * #1891: a streamed reply bypasses sendMessage(), so createStreamSender must
 * journal message.sent itself — once per bubble — while keeping the #1248 echo guard.
 */
import { describe, expect, mock, test } from 'bun:test';
import type { WASocket } from 'baileys';
import { WhatsAppPlugin } from '../plugin';

const ID = '00000000-0000-4000-8000-000000000001';
const CHAT = '5511999990000@s.whatsapp.net';

function fixture() {
  const plugin = new WhatsAppPlugin();
  let nextId = 1;
  const sock = {
    user: { id: '5511999998888@s.whatsapp.net' },
    sendMessage: mock(async () => ({ key: { id: `out-${nextId++}` } })),
  };
  const sent: Record<string, unknown>[] = [];
  const fields = plugin as unknown as {
    sockets: Map<string, WASocket>;
    emitMessageSent(value: Record<string, unknown>): Promise<void>;
  };
  fields.sockets.set(ID, sock as unknown as WASocket);
  fields.emitMessageSent = async (value) => {
    sent.push(value);
  };
  return { plugin, sent };
}

describe('createStreamSender message.sent (#1891)', () => {
  test('emits one message.sent per streamed bubble and still tracks the echo', async () => {
    const { plugin, sent } = fixture();
    const sender = plugin.createStreamSender(ID, CHAT, 'trigger-1', 'dm', { formatMode: 'passthrough' });

    await sender.onContentDelta({ phase: 'content', content: 'First.' });
    await sender.onFinal({ phase: 'final', content: 'First.\n\nSecond.' });

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      instanceId: ID,
      externalId: 'out-1',
      chatId: CHAT,
      to: CHAT,
      content: { type: 'text', text: 'First.' },
      replyToId: 'trigger-1',
      rawPayload: { externalId: 'out-1', isFromMe: true, to: CHAT },
    });
    expect(sent[1]).toMatchObject({ externalId: 'out-2', content: { text: 'Second.' }, replyToId: undefined });
    expect(plugin.isBotSentMessage(ID, 'out-1')).toBe(true);
    expect(plugin.isBotSentMessage(ID, 'out-2')).toBe(true);
  });
});
