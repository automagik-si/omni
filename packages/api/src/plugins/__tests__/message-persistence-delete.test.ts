import { describe, expect, mock, test } from 'bun:test';
import { type EventBus, RetryLaterError, type TypedOmniEvent } from '@omni/core';
import type { Services } from '../../services';
import { MUTATION_TARGET_ATTEMPTS, PERSISTENCE_MAX_RETRIES, setupMessagePersistence } from '../message-persistence';

const EVENT_ID = '3f8b1c2e-5d4a-4b6c-9e7f-0a1b2c3d4e5f';
const EVENT_TIMESTAMP = 1_700_000_001_000;
const PLATFORM_TIMESTAMP = 1_700_000_000_000;
const CHAT_EXTERNAL_ID = 'chat-platform-id';
const TARGET_EXTERNAL_ID = 'message-platform-id';

async function harness(options: { hasTarget?: boolean; hasChat?: boolean } = {}) {
  const chat = { id: 'chat-uuid', canonicalId: null, name: null };
  const target = { id: 'message-uuid', deletedAt: null as Date | null };
  const recordEdit = mock(async () => undefined);
  const slackTargets = mock(async () =>
    options.hasTarget === false ? [] : [target, { id: 'attachment-uuid', deletedAt: null }],
  );
  const findChat = mock(async () => (options.hasChat === false ? null : chat));
  const getTarget = mock(async () => (options.hasTarget === false ? null : target));
  const markDeleted = mock(async (_id: string, _eventId: string | undefined, deletedAt: Date) => {
    target.deletedAt = deletedAt;
    return target;
  });
  const findOrCreateMessage = mock(async () => ({ message: { id: 'synthetic-message' }, created: false }));
  const findOrCreateChat = mock(async () => ({ chat, created: false }));
  const updateOffset = mock(async () => undefined);
  const handlers = new Map<string, (event: TypedOmniEvent<'message.received'>) => Promise<void>>();

  await setupMessagePersistence(
    {
      subscribe: async (type: string, handler: (event: TypedOmniEvent<'message.received'>) => Promise<void>) => {
        handlers.set(type, handler);
      },
    } as unknown as EventBus,
    {
      db: { update: () => ({ set: () => ({ where: async () => [] }) }) },
      chats: {
        findByExternalIdSmart: findChat,
        findOrCreate: findOrCreateChat,
        findOrCreateParticipant: async () => ({ participant: {} }),
        recordParticipantActivity: async () => undefined,
      },
      messages: {
        getSlackMessageParts: slackTargets,
        recordEdit,
        getByExternalId: getTarget,
        markDeleted,
        findOrCreate: findOrCreateMessage,
      },
      instances: { updateLastMessageAt: async () => undefined },
      consumerOffsets: { updateOffset },
    } as unknown as Services,
  );

  const receive = handlers.get('message.received');
  if (!receive) throw new Error('Missing message.received handler');
  return {
    receive,
    slackTargets,
    recordEdit,
    findChat,
    getTarget,
    markDeleted,
    findOrCreateMessage,
    findOrCreateChat,
    updateOffset,
  };
}

function deletionEvent(rawPayload: Record<string, unknown>): TypedOmniEvent<'message.received'> {
  return {
    id: EVENT_ID,
    type: 'message.received',
    timestamp: EVENT_TIMESTAMP,
    payload: {
      externalId: 'delete-event-platform-id',
      chatId: CHAT_EXTERNAL_ID,
      from: CHAT_EXTERNAL_ID,
      content: { type: 'delete' },
      rawPayload,
    },
    metadata: {
      instanceId: 'instance-1',
      channelType: 'discord',
      platformIdentityId: 'identity-uuid',
      streamSequence: 5,
    },
  } as unknown as TypedOmniEvent<'message.received'>;
}

describe('message.received deletion persistence', () => {
  test('marks the original and does not create a chat or phantom message or update recency', async () => {
    const h = await harness();
    await h.receive(deletionEvent({ deletedMessageId: TARGET_EXTERNAL_ID, deletedAt: PLATFORM_TIMESTAMP }));

    expect(h.markDeleted).toHaveBeenCalledWith('message-uuid', EVENT_ID, new Date(PLATFORM_TIMESTAMP));
    expect(h.findChat).toHaveBeenCalledWith('instance-1', CHAT_EXTERNAL_ID);
    expect(h.getTarget).toHaveBeenCalledWith('chat-uuid', TARGET_EXTERNAL_ID);
    expect(h.findOrCreateChat).not.toHaveBeenCalled();
    expect(h.findOrCreateMessage).not.toHaveBeenCalled();
    expect(h.updateOffset).toHaveBeenCalledWith('message-persistence-received', 'MESSAGE', 5, EVENT_ID);
  });

  test('falls back to the event time and leaves a redelivered deletion alone', async () => {
    const h = await harness();
    const event = deletionEvent({ deletedMessageId: TARGET_EXTERNAL_ID });
    await h.receive(event);
    await h.receive(event);

    expect(h.markDeleted).toHaveBeenCalledTimes(1);
    expect(h.markDeleted).toHaveBeenCalledWith('message-uuid', EVENT_ID, new Date(EVENT_TIMESTAMP));
  });

  test('ignores an unknown original without creating a placeholder', async () => {
    const h = await harness({ hasTarget: false });
    await h.receive(deletionEvent({ deletedMessageId: TARGET_EXTERNAL_ID }));

    expect(h.getTarget).toHaveBeenCalledWith('chat-uuid', TARGET_EXTERNAL_ID);
    expect(h.markDeleted).not.toHaveBeenCalled();
    expect(h.findOrCreateMessage).not.toHaveBeenCalled();
  });

  test('ignores a malformed target without querying or creating a chat', async () => {
    const h = await harness();
    await h.receive(deletionEvent({ deletedMessageId: 123 }));

    expect(h.findChat).not.toHaveBeenCalled();
    expect(h.findOrCreateChat).not.toHaveBeenCalled();
    expect(h.markDeleted).not.toHaveBeenCalled();
  });
});

describe('passive Slack mutations', () => {
  const ts = '1700000000.000123';

  test('deletes the stored parts of an upload even without a text row', async () => {
    const h = await harness();
    const event = deletionEvent({ deletedMessageId: ts, noAgentDispatch: true });
    event.metadata.channelType = 'slack';
    await h.receive(event);
    expect(h.slackTargets).toHaveBeenCalledWith('chat-uuid', ts);
    expect(h.markDeleted).toHaveBeenCalledWith('attachment-uuid', EVENT_ID, new Date(EVENT_TIMESTAMP));
    expect(h.findOrCreateMessage).not.toHaveBeenCalled();
  });

  for (const hasTarget of [true, false]) {
    test(`a passive edit only updates existing parts (matched: ${hasTarget})`, async () => {
      const h = await harness({ hasTarget });
      const event = deletionEvent({ editedMessageId: ts, noAgentDispatch: true, editedAt: PLATFORM_TIMESTAMP });
      event.metadata.channelType = 'slack';
      event.payload.content = { type: 'edit', text: 'revised' };
      await h.receive(event);
      expect(h.slackTargets).toHaveBeenCalledWith('chat-uuid', ts);
      expect(h.recordEdit).toHaveBeenCalledTimes(hasTarget ? 2 : 0);
      expect(h.findOrCreateMessage).not.toHaveBeenCalled();
      expect(h.findOrCreateChat).not.toHaveBeenCalled();
    });
  }
});

describe('a deletion of an outbound message that arrives before its target row', () => {
  function attempt(n: number, isFromMe = true) {
    const event = deletionEvent({ deletedMessageId: TARGET_EXTERNAL_ID, deletedAt: PLATFORM_TIMESTAMP, isFromMe });
    event.metadata.deliveryAttempt = n;
    return event;
  }

  test('asks to be retried while the target may still be written, without acking progress', async () => {
    const h = await harness({ hasTarget: false });
    for (let n = 1; n < MUTATION_TARGET_ATTEMPTS; n++) {
      await expect(h.receive(attempt(n))).rejects.toBeInstanceOf(RetryLaterError);
    }
    expect(h.markDeleted).not.toHaveBeenCalled();
    expect(h.updateOffset).not.toHaveBeenCalled();
  });

  test('waits for a chat that does not exist yet too', async () => {
    const h = await harness({ hasChat: false });
    await expect(h.receive(attempt(1))).rejects.toBeInstanceOf(RetryLaterError);
    expect(h.getTarget).not.toHaveBeenCalled();
  });

  test('gives up on the last attempt and acks, so a never-stored target is not dead-lettered', async () => {
    const h = await harness({ hasTarget: false });
    await h.receive(attempt(MUTATION_TARGET_ATTEMPTS));
    expect(h.markDeleted).not.toHaveBeenCalled();
    expect(h.updateOffset).toHaveBeenCalledTimes(1);
  });

  test('applies once the target row exists on a later delivery', async () => {
    let stored = false;
    const h = await harness();
    h.getTarget.mockImplementation(async () => (stored ? { id: 'message-uuid', deletedAt: null } : null));
    await expect(h.receive(attempt(1))).rejects.toBeInstanceOf(RetryLaterError);
    stored = true;
    await h.receive(attempt(2));
    expect(h.markDeleted).toHaveBeenCalledWith('message-uuid', EVENT_ID, new Date(PLATFORM_TIMESTAMP));
  });

  test('a deletion of an inbound message is not retried: a missing target was never stored', async () => {
    // A burst of these (history revoked by a contact) held the lane for minutes when retried.
    const h = await harness({ hasTarget: false });
    await h.receive(attempt(1, false));
    expect(h.markDeleted).not.toHaveBeenCalled();
    expect(h.updateOffset).toHaveBeenCalledTimes(1);

    const unmarked = await harness({ hasChat: false });
    const event = attempt(1);
    event.payload.rawPayload = { deletedMessageId: TARGET_EXTERNAL_ID, deletedAt: PLATFORM_TIMESTAMP };
    await unmarked.receive(event);
    expect(unmarked.updateOffset).toHaveBeenCalledTimes(1);
  });

  test('a passive Slack edit carries no isFromMe, so a missing target is acked at once', async () => {
    const h = await harness({ hasTarget: false });
    const event = attempt(1);
    event.metadata.channelType = 'slack';
    event.payload.rawPayload = { editedMessageId: '1700000000.000123', noAgentDispatch: true };
    event.payload.content = { type: 'edit', text: 'revised' };
    await h.receive(event);
    expect(h.recordEdit).not.toHaveBeenCalled();
    expect(h.updateOffset).toHaveBeenCalledTimes(1);
  });

  test('the last attempt comes before the lane dead-letters', () => {
    expect(MUTATION_TARGET_ATTEMPTS).toBeGreaterThan(1);
    expect(MUTATION_TARGET_ATTEMPTS).toBeLessThanOrEqual(PERSISTENCE_MAX_RETRIES + 1);
  });
});
