/** #1901: a message the account sent keeps its direction and its sender when it arrives through history sync. */
import { expect, test } from 'bun:test';
import type { HistorySyncMessage } from '@omni/channel-sdk';
import type { WAMessage } from 'baileys';
import { WhatsAppPlugin } from '../plugin';

const OWNER = '5511900000000:7@s.whatsapp.net';
const CONTACT = '5511900001234@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';

async function fixture(user: { id: string; lid?: string } = { id: OWNER, lid: '178590000000000:7@lid' }) {
  const plugin = new WhatsAppPlugin();
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  const emitted: {
    from: string;
    chatId?: string;
    senderInstanceId?: string;
    isHistorySync?: boolean;
    rawPayload: Record<string, unknown>;
  }[] = [];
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
  internals.sockets.set('line', { user });
  internals.emitMessageReceived = async (message) => {
    emitted.push(message);
  };
  return { plugin, internals, emitted };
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

/** Before the socket knows its own LID, only WhatsApp's history says that a `@lid` chat is the account's own. */
const OWN_LID = '178590000000000@lid';
const OTHER_LID = '178590000000001@lid';

test("the owner's own chat is known by the LID that Baileys keeps from the history", async () => {
  const f = await fixture({ id: OWNER });
  const phones: Record<string, string> = { [OWN_LID]: '5511900000000:0@s.whatsapp.net', [OTHER_LID]: CONTACT };
  const lookUp = async (lids: string[]) => lids.flatMap((lid) => (phones[lid] ? [{ lid, pn: phones[lid] }] : []));
  Object.assign(f.internals.sockets.get('line') as object, {
    signalRepository: { lidMapping: { getPNsForLIDs: lookUp } },
  });
  const chats = [OWN_LID, OTHER_LID, '178590000000002@lid'];
  await f.plugin.handleHistorySync('line', {
    chats: [],
    contacts: [],
    messages: chats.map((remoteJid) => message({ remoteJid, fromMe: true })),
  });
  expect(f.emitted.map((m) => [m.chatId, m.rawPayload.noAgentDispatch]).sort()).toEqual([
    [OWN_LID, false],
    [OTHER_LID, true],
    ['178590000000002@lid', true],
  ]);
});

test('messages of one second keep their order, and a failed look-up of the LID stops nothing', async () => {
  const f = await fixture({ id: OWNER });
  const lookUp = async () => {
    await Bun.sleep(5);
    throw new Error('no answer');
  };
  Object.assign(f.internals.sockets.get('line') as object, {
    signalRepository: { lidMapping: { getPNsForLIDs: lookUp } },
  });
  // WhatsApp hands over the newest first: the answer, then the question.
  await f.plugin.handleHistorySync('line', {
    chats: [],
    contacts: [],
    messages: [message({ remoteJid: OTHER_LID, fromMe: true }), message({ remoteJid: OTHER_LID, fromMe: false })],
  });
  expect(f.emitted.map((m) => m.rawPayload.isFromMe)).toEqual([true, false]);
});

test('a reply that waits for the name of who it quotes keeps its place in the chat', async () => {
  const f = await fixture({ id: OWNER });
  const question = message({ remoteJid: CONTACT, fromMe: true });
  const reply = message({ remoteJid: CONTACT, fromMe: false });
  reply.message = {
    extendedTextMessage: {
      text: 'Closed',
      contextInfo: { stanzaId: question.key.id, participant: OWNER, quotedMessage: { conversation: 'Open?' } },
    },
  };
  // The newest first, as WhatsApp hands them over: the reply is the last message of the chat.
  await f.plugin.handleHistorySync('line', { chats: [], contacts: [], messages: [reply, question] });
  expect(f.emitted.map((m) => m.rawPayload.isFromMe)).toEqual([false, true]);
});

test("a contact's LID with the digits of the owner's phone number is not the owner's chat", async () => {
  const f = await fixture({ id: OWNER });
  await f.internals.processHistoryMessage('line', message({ remoteJid: '5511900000000@lid', fromMe: true }));
  await f.internals.processHistoryMessage('line', message({ remoteJid: '5511900000000@lid', fromMe: false }));
  expect(f.emitted.map((m) => m.rawPayload.noAgentDispatch)).toEqual([true, false]);
  // The mark that keeps automations from answering the account itself.
  expect(f.emitted.map((m) => m.senderInstanceId)).toEqual(['line', undefined]);
});

test("the owner's own chat is known by the phone number that comes with the message", async () => {
  const f = await fixture({ id: OWNER });
  const own = { remoteJid: OWN_LID, remoteJidAlt: '5511900000000@s.whatsapp.net', fromMe: true };
  await f.internals.processHistoryMessage('line', message(own));
  await f.internals.processHistoryMessage('line', message({ ...own, remoteJid: OTHER_LID, remoteJidAlt: CONTACT }));
  expect(f.emitted.map((m) => m.rawPayload.noAgentDispatch)).toEqual([false, true]);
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
