import { describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { errorHandler } from '../../../middleware/error';
import type { AppVariables } from '../../../types';
import { messagesRoutes } from '../messages';

const allowed = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const chatId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const messageId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

// The two ways a key is restricted to instances: the legacy list, and the instance lock.
const legacyKey = { id: 'key', name: 'key', scopes: ['*'], instanceIds: [allowed], profile: null, expiresAt: null };
const allowlistKey = { ...legacyKey, instanceIds: null, instanceAllowlist: [allowed] };

function mount(instanceId: string, apiKey: Record<string, unknown> = legacyKey) {
  const effect = mock(async () => ({ id: messageId, chatId }));
  const app = new Hono<{ Variables: AppVariables }>();
  app.onError(errorHandler);
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey as never);
    c.set('services', {
      chats: { getById: async () => ({ id: chatId, instanceId }) },
      messages: {
        getById: async () => ({ id: messageId, chatId }),
        getByExternalId: async () => ({ id: messageId, chatId }),
        create: effect,
        update: effect,
        markDeleted: effect,
        recordEdit: effect,
        addReaction: effect,
        removeReaction: effect,
        updateDeliveryStatus: effect,
        updateTranscription: effect,
        updateImageDescription: effect,
        updateVideoDescription: effect,
        updateDocumentExtraction: effect,
      },
    } as never);
    await next();
  });
  app.route('/messages', messagesRoutes);
  return { app, effect };
}

const cases = [
  ['GET', `/${messageId}`, undefined],
  ['GET', `/by-external?chatId=${chatId}&externalId=example`, undefined],
  [
    'POST',
    '',
    {
      chatId,
      externalId: 'example',
      source: 'realtime',
      messageType: 'text',
      platformTimestamp: '2026-01-01T00:00:00Z',
    },
  ],
  ['PATCH', `/${messageId}`, { textContent: 'updated' }],
  ['DELETE', `/${messageId}`, undefined],
  ['POST', `/${messageId}/edit`, { newText: 'updated', editedAt: '2026-01-01T00:00:00Z' }],
  ['POST', `/${messageId}/reactions`, { emoji: 'x', platformUserId: 'user' }],
  ['DELETE', `/${messageId}/reactions`, { emoji: 'x', platformUserId: 'user' }],
  ['PATCH', `/${messageId}/delivery-status`, { status: 'delivered' }],
  ['PATCH', `/${messageId}/transcription`, { transcription: 'updated' }],
  ['PATCH', `/${messageId}/image-description`, { description: 'updated' }],
  ['PATCH', `/${messageId}/video-description`, { description: 'updated' }],
  ['PATCH', `/${messageId}/document-extraction`, { extraction: 'updated' }],
] as const;

describe('message record instance access', () => {
  for (const [method, path, body] of cases) {
    test(`${method} ${path} rejects another instance before changing it`, async () => {
      const { app, effect } = mount(other);
      const response = await app.request(`/messages${path}`, {
        method,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      expect(response.status).toBe(403);
      expect(effect).not.toHaveBeenCalled();
    });
  }
});

describe('message record instance access with an instance allowlist key', () => {
  for (const [method, path, body] of cases) {
    test(`${method} ${path} rejects another instance before changing it`, async () => {
      const { app, effect } = mount(other, allowlistKey);
      const response = await app.request(`/messages${path}`, {
        method,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      expect(response.status).toBe(403);
      expect(effect).not.toHaveBeenCalled();
    });
  }

  test('GET a message of an allowed instance passes the check', async () => {
    const { app } = mount(allowed, allowlistKey);
    const response = await app.request(`/messages/${messageId}`);
    expect(response.status).not.toBe(403);
  });
});
