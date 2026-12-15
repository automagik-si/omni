import { describe, expect, mock, test } from 'bun:test';
import type { EventBus } from '@omni/core';
import type { Services } from '../../services';
import { setupMessagePersistence } from '../message-persistence';

type Handler = (event: unknown) => Promise<void>;

async function harness(stored: Record<string, unknown> | null) {
  const handlers = new Map<string, Handler>();
  const findStored = mock(async () => stored);
  const findOrCreateIdentity = mock(async () => ({
    identity: { id: 'identity-uuid' },
    person: { id: 'person-uuid' },
    isNew: false,
  }));
  const findOrCreateChat = mock(async () => ({
    chat: { id: 'chat-uuid', canonicalId: null, name: 'x' },
    created: false,
  }));
  const findOrCreateMessage = mock(async () => ({ message: { id: 'message-uuid' }, created: false }));
  const updateOffset = mock(async () => undefined);
  const setJournalLink = mock((_values: unknown) => ({ where: async () => [] }));

  await setupMessagePersistence(
    {
      subscribe: async (type: string, handler: Handler) => {
        handlers.set(type, handler);
      },
    } as unknown as EventBus,
    {
      db: { update: () => ({ set: setJournalLink }) },
      chats: {
        findByExternalIdSmart: async () => null,
        findOrCreate: findOrCreateChat,
        update: async () => undefined,
        upsertLidMapping: async () => undefined,
        findOrCreateParticipant: async () => ({ participant: { displayName: null } }),
        recordParticipantActivity: async () => undefined,
      },
      messages: {
        findStoredInInstanceChat: findStored,
        findOrCreate: findOrCreateMessage,
        getByExternalId: async () => null,
        recordEdit: async () => undefined,
      },
      persons: { findOrCreateIdentity, updateIdentityProfile: async () => undefined },
      instances: { updateLastMessageAt: async () => undefined, getLastMessageAt: async () => null },
      consumerOffsets: { updateOffset },
    } as unknown as Services,
  );

  const handler = (type: string): Handler => {
    const h = handlers.get(type);
    if (!h) throw new Error(`no handler for ${type}`);
    return h;
  };
  return {
    handler,
    findStored,
    findOrCreateIdentity,
    findOrCreateChat,
    findOrCreateMessage,
    updateOffset,
    setJournalLink,
  };
}

function received(content: Record<string, unknown>, metadata: Record<string, unknown> = {}, raw = {}) {
  return {
    id: 'event-1',
    timestamp: 1_700_000_000_000,
    payload: { externalId: 'wamid-1', chatId: '5511999999999', from: '5511999999999', content, rawPayload: raw },
    metadata: { instanceId: 'instance-1', channelType: 'gupshup', streamSequence: 7, ...metadata },
  };
}

function sent(content: Record<string, unknown>) {
  return {
    id: 'event-2',
    timestamp: 1_700_000_000_000,
    payload: { externalId: 'wamid-2', chatId: '5511999999999', content },
    metadata: { instanceId: 'instance-1', channelType: 'gupshup', streamSequence: 8 },
  };
}

describe('message persistence skips a redelivered copy already stored', () => {
  test('received copy costs one lookup and resolves no identity, chat or message', async () => {
    const h = await harness({ id: 'message-uuid', mediaUrl: null, mediaMimeType: null, mediaLocalPath: null });
    await h.handler('message.received')(received({ type: 'text', text: 'oi' }));

    expect(h.findStored).toHaveBeenCalledWith('instance-1', '5511999999999', 'wamid-1');
    expect(h.findOrCreateIdentity).not.toHaveBeenCalled();
    expect(h.findOrCreateChat).not.toHaveBeenCalled();
    expect(h.findOrCreateMessage).not.toHaveBeenCalled();
    expect(h.updateOffset).not.toHaveBeenCalled();
  });

  test('redelivery repairs the journal link if interrupted after message commit', async () => {
    const link = { chatUuid: 'chat-uuid', canonicalChatId: 'canonical-chat' };
    const h = await harness({ id: 'message-uuid', ...link, personId: 'person-uuid' });
    const event = received({ type: 'text', text: 'oi' }, { deliveryAttempt: 2 });
    event.id = '3f8b1c2e-5d4a-4b6c-9e7f-0a1b2c3d4e5f';
    await h.handler('message.received')(event);

    expect(h.setJournalLink).toHaveBeenCalledTimes(1);
    expect(h.setJournalLink.mock.calls[0]?.[0]).toMatchObject(link);
    expect(h.findOrCreateIdentity).not.toHaveBeenCalled();
    expect(h.findOrCreateChat).not.toHaveBeenCalled();
    expect(h.findOrCreateMessage).not.toHaveBeenCalled();
    expect(h.updateOffset).not.toHaveBeenCalled();
  });

  test('received message not stored yet runs the full path', async () => {
    const h = await harness(null);
    await h.handler('message.received')(received({ type: 'text', text: 'oi' }));

    expect(h.findStored).toHaveBeenCalledTimes(1);
    expect(h.findOrCreateIdentity).toHaveBeenCalledTimes(1);
    expect(h.findOrCreateMessage).toHaveBeenCalledTimes(1);
  });

  test('received copy carrying media the stored row lacks still runs the full path', async () => {
    const h = await harness({ id: 'message-uuid', mediaUrl: null, mediaMimeType: null, mediaLocalPath: null });
    await h.handler('message.received')(
      received({ type: 'image', mediaUrl: 'https://media/x.jpg', mimeType: 'image/jpeg' }),
    );

    expect(h.findOrCreateMessage).toHaveBeenCalledTimes(1);
  });

  test('history-sync and edits never take the shortcut', async () => {
    const stored = { id: 'message-uuid', mediaUrl: null, mediaMimeType: null, mediaLocalPath: null };

    const sync = await harness(stored);
    await sync.handler('message.received')(received({ type: 'text', text: 'oi' }, { ingestMode: 'history-sync' }));
    expect(sync.findStored).not.toHaveBeenCalled();

    const telegramEdit = await harness(stored);
    await telegramEdit.handler('message.received')(received({ type: 'text', text: 'oi' }, {}, { isEdited: true }));
    expect(telegramEdit.findStored).not.toHaveBeenCalled();

    const edit = await harness(stored);
    await edit.handler('message.received')(received({ type: 'edit', text: 'oi' }, {}, { editedMessageId: 'wamid-0' }));
    expect(edit.findStored).not.toHaveBeenCalled();
  });

  test('sent copy costs one lookup and touches no chat or message', async () => {
    const h = await harness({ id: 'message-uuid', mediaUrl: null, mediaMimeType: null, mediaLocalPath: null });
    await h.handler('message.sent')(sent({ type: 'text', text: 'oi' }));

    expect(h.findStored).toHaveBeenCalledWith('instance-1', '5511999999999', 'wamid-2');
    expect(h.findOrCreateChat).not.toHaveBeenCalled();
    expect(h.findOrCreateMessage).not.toHaveBeenCalled();
  });

  test('sent message not stored yet runs the full path', async () => {
    const h = await harness(null);
    await h.handler('message.sent')(sent({ type: 'text', text: 'oi' }));

    expect(h.findOrCreateChat).toHaveBeenCalledTimes(1);
    expect(h.findOrCreateMessage).toHaveBeenCalledTimes(1);
  });
});

describe('an edit event does not move the chat summary', () => {
  test('a received edit is stored with isEdit, an ordinary message without', async () => {
    const edit = await harness(null);
    await edit.handler('message.received')(received({ type: 'edit', text: 'oi' }, {}, { editedMessageId: 'wamid-0' }));
    expect(edit.findOrCreateMessage.mock.calls[0]?.at(2)).toMatchObject({ isEdit: true });

    const text = await harness(null);
    await text.handler('message.received')(received({ type: 'text', text: 'oi' }));
    expect(text.findOrCreateMessage.mock.calls[0]?.at(2)).toMatchObject({ isEdit: false });
  });

  test('a received edit flagged only by rawPayload.isEdited is stored with isEdit', async () => {
    // Telegram marks an edit this way. With the original row missing it is created.
    const edit = await harness(null);
    await edit.handler('message.received')(received({ type: 'text', text: 'oi' }, {}, { isEdited: true }));
    expect(edit.findOrCreateMessage.mock.calls[0]?.at(2)).toMatchObject({ isEdit: true });
  });

  test('a sent edit is stored with isEdit, an ordinary message without', async () => {
    const edit = await harness(null);
    await edit.handler('message.sent')(sent({ type: 'edit', text: 'oi' }));
    expect(edit.findOrCreateMessage.mock.calls[0]?.at(2)).toMatchObject({ isEdit: true });

    const text = await harness(null);
    await text.handler('message.sent')(sent({ type: 'text', text: 'oi' }));
    expect(text.findOrCreateMessage.mock.calls[0]?.at(2)).toMatchObject({ isEdit: false });
  });
});
