/**
 * POST /messages/send/close-contact — farewell text is optional.
 *
 * A system-initiated close (no reply for a long time, a closed sale) may need
 * to classify the conversation without sending anything to the contact. The
 * route must then still emit the native close event where the channel can
 * carry it without text, never push an empty text to channels that cannot,
 * and keep every channel-agnostic side effect (audit row, chat state,
 * follow-up disarm, chat.closed).
 */

import { describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import type { AppVariables } from '../../../types';
import { messagesRoutes } from '../messages';

const INSTANCE_ID = '44444444-4444-4444-8444-444444444444';
const CHAT_ID = '55555555-5555-4555-8555-555555555555';

interface MountOptions {
  capabilities?: Record<string, boolean>;
  /** instances.close_contact_config on the fake instance row. */
  closeContactConfig?: Record<string, unknown> | null;
  /** instances.message_format_mode on the fake instance row. */
  messageFormatMode?: string | null;
  /** Closes with the same outcome already inside the escalation window. */
  recentCloseCount?: number;
  sendFailure?: 'result' | 'throw';
}

function mountCloseContactRoute(options: MountOptions = {}) {
  const sendMessage = mock(async (_instanceId: string, _message: unknown) => {
    if (options.sendFailure === 'throw') throw new Error('provider unreachable');
    if (options.sendFailure === 'result') return { success: false, error: 'outside the messaging window' };
    return { success: true, messageId: 'CLOSE-MSG-ID', timestamp: 123 };
  });
  const auditValues: Record<string, unknown>[] = [];
  const chatUpdates: Record<string, unknown>[] = [];
  const chatUpdateOptions: Array<{ mergeSettings?: boolean } | undefined> = [];
  const getChatById = mock(async () => ({ id: CHAT_ID, settings: { keep: true } }));
  const disarm = mock(async (_input: unknown) => undefined);
  const publish = mock(async (_type: string, _payload: unknown, _metadata: unknown) => undefined);

  const escalationUpdates: Record<string, unknown>[] = [];
  const db = {
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        auditValues.push(values);
        return { returning: async () => [{ id: 'audit-row-1' }] };
      },
    }),
    select: () => ({
      from: () => ({
        where: async () => [{ count: options.recentCloseCount ?? 0 }],
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        escalationUpdates.push(values);
        return { where: async () => undefined };
      },
    }),
  };

  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', async (c, next) => {
    c.set('services', {
      instances: {
        getById: mock(async (id: string) => ({
          id,
          channel: 'gupshup',
          agentId: null,
          closeContactConfig: options.closeContactConfig ?? null,
          ...(options.messageFormatMode !== undefined ? { messageFormatMode: options.messageFormatMode } : {}),
        })),
      },
      persons: {
        getIdentityForChannel: mock(async () => null),
      },
      chats: {
        getById: getChatById,
        update: mock(async (_id: string, patch: Record<string, unknown>, opts?: { mergeSettings?: boolean }) => {
          chatUpdates.push(patch);
          chatUpdateOptions.push(opts);
        }),
      },
      followUpLifecycle: { disarm },
      eventBus: { publish },
    } as never);
    c.set('db', db as never);
    c.set('channelRegistry', {
      get: mock(() => ({
        capabilities: options.capabilities ?? { canCloseContact: true, canCloseContactWithoutText: true },
        sendMessage,
      })),
    } as never);
    c.set('apiKey', {
      id: 'test',
      name: 'test',
      scopes: ['*'],
      instanceIds: null,
      expiresAt: null,
    } as never);
    await next();
  });
  app.route('/messages', messagesRoutes);
  return {
    app,
    sendMessage,
    auditValues,
    chatUpdates,
    chatUpdateOptions,
    getChatById,
    disarm,
    publish,
    escalationUpdates,
  };
}

async function postCloseContact(app: Hono<{ Variables: AppVariables }>, body: Record<string, unknown>) {
  return app.request('/messages/send/close-contact', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ instanceId: INSTANCE_ID, chatId: CHAT_ID, to: '15550001111', outcome: 'won', ...body }),
  });
}

type SentMessage = { content: { text?: string }; metadata?: Record<string, unknown> };

describe('POST /messages/send/close-contact — farewell text', () => {
  test('with text: sends the native close with the farewell and close metadata', async () => {
    const { app, sendMessage, auditValues } = mountCloseContactRoute();

    const res = await postCloseContact(app, {
      text: 'Goodbye',
      reason: 'sale completed',
      closeFields: { plan: 'basic' },
    });

    expect(res.status).toBe(201);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [, message] = sendMessage.mock.calls[0] as [string, SentMessage];
    expect(message.content.text).toBe('Goodbye');
    expect(message.metadata).toMatchObject({
      isCloseContact: true,
      closeReason: 'sale completed',
      closeOutcome: 'won',
      closeFields: { plan: 'basic' },
    });
    expect(auditValues[0]?.text).toBe('Goodbye');
  });

  test('without text: sends the native close with empty text and keeps every side effect', async () => {
    const { app, sendMessage, auditValues, chatUpdates, chatUpdateOptions, getChatById, disarm, publish } =
      mountCloseContactRoute();

    const res = await postCloseContact(app, { reason: 'sale completed' });

    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.status).toBe('closed');
    expect(json.data.terminal).toBe(true);
    expect(json.data.messageId).toBe('CLOSE-MSG-ID');

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [, message] = sendMessage.mock.calls[0] as [string, SentMessage];
    expect(message.content.text).toBe('');
    expect(message.metadata?.isCloseContact).toBe(true);

    expect(auditValues[0]?.text).toBe('');
    expect(auditValues[0]?.metadata).toMatchObject({ channelCloseSent: true, withoutFarewell: true });
    expect(getChatById).not.toHaveBeenCalled();
    expect(chatUpdates[0]?.settings).toEqual({ closed: true, closeUntil: null, closeOutcome: 'won' });
    expect(chatUpdateOptions[0]).toEqual({ mergeSettings: true });
    expect(disarm).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls.map((call) => call[0])).toContain('chat.closed');
  });

  test('empty or whitespace-only text is treated as no farewell', async () => {
    for (const text of ['', '   ']) {
      const { app, sendMessage, auditValues } = mountCloseContactRoute();

      const res = await postCloseContact(app, { text });

      expect(res.status).toBe(201);
      const [, message] = sendMessage.mock.calls[0] as [string, SentMessage];
      expect(message.content.text).toBe('');
      expect(auditValues[0]?.text).toBe('');
    }
  });

  test('without text on a channel that cannot close without text: skips the channel send only', async () => {
    const { app, sendMessage, auditValues, disarm, publish } = mountCloseContactRoute({
      capabilities: { canCloseContact: true },
    });

    const res = await postCloseContact(app, {});

    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.messageId).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(auditValues[0]?.text).toBe('');
    expect(auditValues[0]?.metadata).toMatchObject({ channelCloseSupported: true, channelCloseSent: false });
    expect(disarm).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls.map((call) => call[0])).toContain('chat.closed');
  });

  test('with text on a channel that cannot close without text: still sends as before', async () => {
    const { app, sendMessage } = mountCloseContactRoute({ capabilities: { canCloseContact: true } });

    const res = await postCloseContact(app, { text: 'Goodbye' });

    expect(res.status).toBe(201);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('POST /messages/send/close-contact — lost on a channel without native close', () => {
  const withoutNativeClose = { capabilities: { canCloseContact: false } };

  test('sends the farewell as a plain text message, because the paused agent reply is never delivered', async () => {
    const { app, sendMessage, auditValues, chatUpdates } = mountCloseContactRoute(withoutNativeClose);

    const res = await postCloseContact(app, { outcome: 'lost', text: 'Goodbye', reason: 'asked to stop' });

    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.messageId).toBe('CLOSE-MSG-ID');
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [, message] = sendMessage.mock.calls[0] as [string, SentMessage & { to: string; content: { type?: string } }];
    expect(message.to).toBe('15550001111');
    expect(message.content).toEqual({ type: 'text', text: 'Goodbye' });
    expect(message.metadata?.isCloseContact).toBeUndefined();
    expect(auditValues[0]?.externalMessageId).toBe('CLOSE-MSG-ID');
    expect(auditValues[0]?.metadata).toMatchObject({
      channelCloseSupported: false,
      channelCloseSent: false,
      farewellSentAsText: true,
    });
    expect(chatUpdates[0]?.settings).toMatchObject({ agentPaused: true, closed: true, closeOutcome: 'lost' });
  });

  test('a farewell that fails to send does not undo the close', async () => {
    for (const sendFailure of ['result', 'throw'] as const) {
      const { app, sendMessage, auditValues, chatUpdates, disarm, publish } = mountCloseContactRoute({
        ...withoutNativeClose,
        sendFailure,
      });

      const res = await postCloseContact(app, { outcome: 'lost', text: 'Goodbye' });

      expect(res.status).toBe(201);
      const json = (await res.json()) as { data: Record<string, unknown> };
      expect(json.data.messageId).toBeNull();
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(auditValues[0]?.externalMessageId).toBeNull();
      expect(auditValues[0]?.metadata).toMatchObject({ farewellSentAsText: false });
      expect(chatUpdates[0]?.settings).toMatchObject({ agentPaused: true, closed: true });
      expect(disarm).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls.map((call) => call[0])).toContain('chat.closed');
    }
  });

  test('without text there is nothing to send', async () => {
    const { app, sendMessage, auditValues } = mountCloseContactRoute(withoutNativeClose);

    const res = await postCloseContact(app, { outcome: 'lost', text: '  ' });

    expect(res.status).toBe(201);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(auditValues[0]?.metadata).toMatchObject({ withoutFarewell: true, farewellSentAsText: false });
  });

  test('outcomes that keep the agent unpaused leave the farewell to the agent reply', async () => {
    for (const outcome of ['won', 'redirected_sac', 'unqualified', 'no_response', 'other']) {
      const { app, sendMessage, auditValues, chatUpdates } = mountCloseContactRoute(withoutNativeClose);

      const res = await postCloseContact(app, { outcome, text: 'Goodbye' });

      expect(res.status).toBe(201);
      const json = (await res.json()) as { data: Record<string, unknown> };
      expect(json.data.messageId).toBeNull();
      expect(sendMessage).not.toHaveBeenCalled();
      expect(auditValues[0]?.metadata).toMatchObject({ farewellSentAsText: false });
      expect(chatUpdates[0]?.settings).not.toHaveProperty('agentPaused');
    }
  });

  test('a channel with native close still gets only the native close on lost', async () => {
    const { app, sendMessage, auditValues } = mountCloseContactRoute();

    const res = await postCloseContact(app, { outcome: 'lost', text: 'Goodbye' });

    expect(res.status).toBe(201);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [, message] = sendMessage.mock.calls[0] as [string, SentMessage];
    expect(message.metadata).toMatchObject({ isCloseContact: true, closeOutcome: 'lost' });
    expect(auditValues[0]?.metadata).toMatchObject({ channelCloseSent: true, farewellSentAsText: false });
  });
});

describe('POST /messages/send/close-contact — per-instance closeContactConfig', () => {
  test('without override: repeated no_response closes escalate to terminal (defaults)', async () => {
    const { app, chatUpdates, escalationUpdates } = mountCloseContactRoute({ recentCloseCount: 3 });

    const res = await postCloseContact(app, { outcome: 'no_response' });

    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.terminal).toBe(true);
    expect(json.data.escalated).toBe(true);
    expect(json.data.closeUntil).toBeNull();
    expect(chatUpdates[0]?.settings).toMatchObject({ closed: true });
    expect(escalationUpdates).toEqual([{ escalated: true }]);
  });

  test('without override: below the threshold stays a soft close with the default cooldown', async () => {
    const { app } = mountCloseContactRoute({ recentCloseCount: 1 });
    const before = Date.now();

    const res = await postCloseContact(app, { outcome: 'no_response' });

    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.terminal).toBe(false);
    const closeUntil = Date.parse(String(json.data.closeUntil));
    expect(closeUntil - before).toBeGreaterThanOrEqual(48 * 60 * 60 * 1000 - 1000);
    expect(closeUntil - before).toBeLessThanOrEqual(48 * 60 * 60 * 1000 + 5000);
  });

  test('override escalationThreshold: null never promotes to terminal', async () => {
    const { app, chatUpdates, escalationUpdates } = mountCloseContactRoute({
      recentCloseCount: 50,
      closeContactConfig: { no_response: { escalationThreshold: null } },
    });

    const res = await postCloseContact(app, { outcome: 'no_response' });

    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.terminal).toBe(false);
    expect(json.data.escalated).toBe(false);
    expect(json.data.closeUntil).not.toBeNull();
    expect(chatUpdates[0]?.settings).toMatchObject({ closed: false });
    expect(escalationUpdates).toHaveLength(0);
  });

  test('override applies per key: a custom cooldown keeps the default escalation', async () => {
    const { app } = mountCloseContactRoute({
      recentCloseCount: 1,
      closeContactConfig: { no_response: { cooldownMs: 60_000 } },
    });
    const before = Date.now();

    const res = await postCloseContact(app, { outcome: 'no_response' });

    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.terminal).toBe(false);
    const closeUntil = Date.parse(String(json.data.closeUntil));
    expect(closeUntil - before).toBeGreaterThanOrEqual(59_000);
    expect(closeUntil - before).toBeLessThanOrEqual(65_000);
  });
});

describe('POST /messages/send/close-contact — keepReachable', () => {
  test('lost without keepReachable still closes and pauses the chat', async () => {
    const { app, chatUpdates, chatUpdateOptions, getChatById } = mountCloseContactRoute();

    const res = await postCloseContact(app, { outcome: 'lost' });

    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.terminal).toBe(true);
    expect(getChatById).not.toHaveBeenCalled();
    expect(chatUpdates[0]?.settings).toEqual({
      closed: true,
      agentPaused: true,
      closeUntil: null,
      closeOutcome: 'lost',
    });
    expect(chatUpdateOptions[0]).toEqual({ mergeSettings: true });
  });

  test('lost with keepReachable writes neither closed nor agentPaused and keeps every other side effect', async () => {
    const { app, sendMessage, auditValues, chatUpdates, chatUpdateOptions, getChatById, disarm, publish } =
      mountCloseContactRoute();

    const res = await postCloseContact(app, { outcome: 'lost', text: 'Goodbye', keepReachable: true });

    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.status).toBe('closed');
    expect(json.data.terminal).toBe(false);
    expect(json.data.closeUntil).toBeNull();
    expect(json.data.outcome).toBe('lost');

    expect(getChatById).not.toHaveBeenCalled();
    const settings = chatUpdates[0]?.settings as Record<string, unknown>;
    expect(settings).toEqual({ closeUntil: null, closeOutcome: 'lost' });
    expect('closed' in settings).toBe(false);
    expect('agentPaused' in settings).toBe(false);
    expect(chatUpdateOptions[0]).toEqual({ mergeSettings: true });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(auditValues[0]).toMatchObject({ outcome: 'lost', text: 'Goodbye' });
    expect(disarm).toHaveBeenCalledWith({ chatId: CHAT_ID, instanceId: INSTANCE_ID, reason: 'contact_closed' });
    expect(publish.mock.calls.map((call) => call[0])).toContain('chat.closed');
  });

  test('won with keepReachable takes closeUntil from the instance cooldown for the outcome', async () => {
    const { app, chatUpdates } = mountCloseContactRoute({ closeContactConfig: { won: { cooldownMs: 60_000 } } });
    const before = Date.now();

    const res = await postCloseContact(app, { outcome: 'won', keepReachable: true });

    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.terminal).toBe(false);
    const closeUntil = Date.parse(String(json.data.closeUntil));
    expect(closeUntil - before).toBeGreaterThanOrEqual(59_000);
    expect(closeUntil - before).toBeLessThanOrEqual(65_000);
    expect(chatUpdates[0]?.settings).toMatchObject({ closeUntil: json.data.closeUntil, closeOutcome: 'won' });
    expect('closed' in (chatUpdates[0]?.settings as Record<string, unknown>)).toBe(false);
  });

  test('an escalated soft close with keepReachable stays reachable for the outcome cooldown', async () => {
    const { app, chatUpdates, escalationUpdates } = mountCloseContactRoute({ recentCloseCount: 3 });
    const before = Date.now();

    const res = await postCloseContact(app, { outcome: 'no_response', keepReachable: true });

    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.terminal).toBe(false);
    expect(json.data.escalated).toBe(true);
    expect(escalationUpdates).toEqual([{ escalated: true }]);
    const closeUntil = Date.parse(String(json.data.closeUntil));
    expect(closeUntil - before).toBeGreaterThanOrEqual(48 * 60 * 60 * 1000 - 1000);
    expect(closeUntil - before).toBeLessThanOrEqual(48 * 60 * 60 * 1000 + 5000);
    expect('closed' in (chatUpdates[0]?.settings as Record<string, unknown>)).toBe(false);
  });

  test('keepReachable must be a boolean', async () => {
    const { app, chatUpdates } = mountCloseContactRoute();

    const res = await postCloseContact(app, { outcome: 'lost', keepReachable: 'yes' });

    expect(res.status).toBe(400);
    expect(chatUpdates).toHaveLength(0);
  });

  test('lost with keepReachable on a channel without native close does not send plain-text farewell fallback or pause agent', async () => {
    const { app, sendMessage, auditValues, chatUpdates, chatUpdateOptions, disarm, publish } = mountCloseContactRoute({
      capabilities: { canCloseContact: false },
    });

    const res = await postCloseContact(app, {
      outcome: 'lost',
      text: 'Goodbye',
      keepReachable: true,
    });

    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.status).toBe('closed');
    expect(json.data.terminal).toBe(false);
    expect(json.data.messageId).toBeNull();
    expect(json.data.outcome).toBe('lost');

    expect(sendMessage).not.toHaveBeenCalled();
    expect(auditValues[0]?.externalMessageId).toBeNull();
    expect(auditValues[0]?.metadata).toMatchObject({
      channelCloseSupported: false,
      channelCloseSent: false,
      farewellSentAsText: false,
    });
    const settings = chatUpdates[0]?.settings as Record<string, unknown>;
    expect(settings).toEqual({ closeUntil: null, closeOutcome: 'lost' });
    expect('closed' in settings).toBe(false);
    expect('agentPaused' in settings).toBe(false);
    expect(chatUpdateOptions[0]).toEqual({ mergeSettings: true });
    expect(disarm).toHaveBeenCalledWith({ chatId: CHAT_ID, instanceId: INSTANCE_ID, reason: 'contact_closed' });
    expect(publish.mock.calls.map((call) => call[0])).toContain('chat.closed');
  });

  test('fallback farewell sanitizes internal directives and forwards messageFormatMode', async () => {
    const { app, sendMessage } = mountCloseContactRoute({
      capabilities: { canCloseContact: false },
      messageFormatMode: 'passthrough',
    });

    const res = await postCloseContact(app, {
      outcome: 'lost',
      text: '⚡ REPLY NOW\n**Goodbye**',
    });

    expect(res.status).toBe(201);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const sent = sendMessage.mock.calls[0]?.[1] as { content: { text: string }; metadata?: Record<string, unknown> };
    expect(sent.content.text).not.toContain('REPLY NOW');
    expect(sent.content.text).toContain('**Goodbye**');
    expect(sent.metadata).toEqual({ messageFormatMode: 'passthrough' });
  });

  test('fallback farewell is skipped when sanitization strips all text', async () => {
    const { app, sendMessage, auditValues } = mountCloseContactRoute({
      capabilities: { canCloseContact: false },
    });

    const res = await postCloseContact(app, {
      outcome: 'lost',
      text: '⚡ REPLY NOW',
    });

    expect(res.status).toBe(201);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(auditValues[0]?.metadata).toMatchObject({ farewellSentAsText: false });
  });
});
