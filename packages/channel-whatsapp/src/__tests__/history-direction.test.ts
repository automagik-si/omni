/** #1901: a message the account sent keeps its direction and its sender when it arrives through history sync. */
import { expect, test } from 'bun:test';
import type { HistorySyncMessage } from '@omni/channel-sdk';
import type { WAMessage } from 'baileys';
import { WhatsAppPlugin } from '../plugin';

const OWNER = '5511900000000:7@s.whatsapp.net';
const CONTACT = '5511900001234@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';

async function fixture() {
  const plugin = new WhatsAppPlugin();
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  const emitted: { from: string; isHistorySync?: boolean; rawPayload: Record<string, unknown> }[] = [];
  await plugin.initialize({
    eventBus: { publish: async () => ({ id: 'event' }), publishGeneric: async () => ({ id: 'event' }) },
    logger: { ...logger, child: () => logger },
    storage: {},
    config: {},
    db: {},
  } as never);
  const internals = plugin as unknown as {
    sockets: Map<string, unknown>;
    emitMessageReceived: (message: (typeof emitted)[number]) => Promise<void>;
    processHistoryMessage: (instanceId: string, message: WAMessage, state?: unknown) => Promise<void>;
  };
  internals.sockets.set('line', { user: { id: OWNER, lid: '178590000000000:7@lid' } });
  internals.emitMessageReceived = async (message) => {
    emitted.push(message);
  };
  return { internals, emitted };
}

const message = (key: WAMessage['key']): WAMessage => ({
  key: { id: 'history-1', ...key },
  messageTimestamp: 1_700_000_000,
  message: { conversation: 'history text' },
});

for (const chat of [CONTACT, GROUP]) {
  test(`a sent message in ${chat} is from me, and the account is its sender`, async () => {
    const f = await fixture();
    await f.internals.processHistoryMessage('line', message({ remoteJid: chat, fromMe: true }));
    expect(f.emitted).toHaveLength(1);
    expect(f.emitted[0]).toMatchObject({
      from: '5511900000000:7',
      isHistorySync: true,
      rawPayload: { isFromMe: true, isHistorySync: true, noAgentDispatch: true },
    });
  });
}

test('what the owner wrote to their own chat, or received, may still reach an agent', async () => {
  const f = await fixture();
  await f.internals.processHistoryMessage('line', message({ remoteJid: '5511900000000@s.whatsapp.net', fromMe: true }));
  await f.internals.processHistoryMessage('line', message({ remoteJid: '178590000000000@lid', fromMe: true }));
  await f.internals.processHistoryMessage('line', message({ remoteJid: CONTACT, fromMe: false }));
  expect(f.emitted.map((m) => m.rawPayload.noAgentDispatch)).toEqual([false, false, false]);
});

test('a received message keeps its sender and is not from me', async () => {
  const f = await fixture();
  await f.internals.processHistoryMessage('line', message({ remoteJid: CONTACT, fromMe: false }));
  await f.internals.processHistoryMessage('line', message({ remoteJid: GROUP, participant: CONTACT }));
  expect(f.emitted.map((m) => [m.from, m.rawPayload.isFromMe])).toEqual([
    ['5511900001234', false],
    ['5511900001234', false],
  ]);
});

test('a sync job gets the account as the sender of a sent message', async () => {
  const f = await fixture();
  const received: HistorySyncMessage[] = [];
  await f.internals.processHistoryMessage('line', message({ remoteJid: CONTACT, fromMe: true }), {
    totalFetched: 0,
    onMessage: async (m: HistorySyncMessage) => {
      received.push(m);
    },
  });
  expect(received.map((m) => [m.from, m.isFromMe])).toEqual([['5511900000000:7', true]]);
});
