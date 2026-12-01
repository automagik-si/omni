/**
 * Webhook Authentication Middleware Tests
 *
 * Tests X-Telegram-Bot-Api-Secret-Token header verification:
 * - Valid token passes through
 * - Invalid token returns 401
 * - Missing token when secret is configured returns 401
 * - No secret configured passes through (backward compatible)
 * - No body leak on auth failures
 */

import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createWebhookAuthMiddleware } from '../middleware/webhook-auth';

function createTestApp(webhookSecret?: string) {
  const app = new Hono();
  const middleware = createWebhookAuthMiddleware({ webhookSecret });

  app.use('/webhook', middleware);
  app.post('/webhook', (c) => c.json({ ok: true }));

  return app;
}

describe('Webhook Auth Middleware', () => {
  test('request with valid secret token passes through to handler', async () => {
    const app = createTestApp('my-secret-token');
    const res = await app.request('/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'my-secret-token' },
      body: JSON.stringify({ update_id: 1 }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
  });

  test('request with invalid token returns 401 Unauthorized', async () => {
    const app = createTestApp('my-secret-token');
    const res = await app.request('/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'wrong-token' },
      body: JSON.stringify({ update_id: 1 }),
    });

    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(body.error.message).toBe('Invalid webhook secret token');
    // Verify no extra data leaks
    expect(Object.keys(body)).toEqual(['error']);
  });

  test('request with missing token when secret is configured returns 401', async () => {
    const app = createTestApp('my-secret-token');
    const res = await app.request('/webhook', {
      method: 'POST',
      body: JSON.stringify({ update_id: 1 }),
    });

    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(body.error.message).toBe('Missing webhook secret token');
    // Verify no extra data leaks
    expect(Object.keys(body)).toEqual(['error']);
  });

  test('request when no secret is configured fails closed with 401 (omni-F8)', async () => {
    const app = createTestApp(undefined);
    const res = await app.request('/webhook', {
      method: 'POST',
      body: JSON.stringify({ update_id: 1 }),
    });

    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(Object.keys(body)).toEqual(['error']);
  });

  test('request when secret is empty string fails closed with 401 (omni-F8)', async () => {
    const app = createTestApp('');
    const res = await app.request('/webhook', {
      method: 'POST',
      body: JSON.stringify({ update_id: 1 }),
    });

    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(Object.keys(body)).toEqual(['error']);
  });

  test('rejects same-length 1-char mismatch and prefix mismatch tokens (omni-F8)', async () => {
    const app = createTestApp('my-secret-token');

    const rSameLen = await app.request('/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'my-secret-tokeX' },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(rSameLen.status).toBe(401);

    const rPrefix = await app.request('/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'my-secret' },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(rPrefix.status).toBe(401);
  });

  test('createApp POST /api/v2/instances/:id/telegram/webhook fails closed when getWebhookSecret returns undefined (omni-F8)', async () => {
    const { createApp } = await import('../app');
    let botCalled = false;
    const telegramPlugin = {
      id: 'telegram',
      getWebhookSecret: () => undefined,
      getGrammyBot: () => ({
        handleUpdate: async () => {
          botCalled = true;
        },
      }),
    };
    const registry = {
      get: (id: string) => (id === 'telegram' ? telegramPlugin : undefined),
      getAll: () => [telegramPlugin],
    };
    const { app } = createApp({} as never, null, registry as never, null);

    const res = await app.request('/api/v2/instances/inst-tg-1/telegram/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(res.status).toBe(401);
    expect(botCalled).toBe(false);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  test('auth failure response has no body leak (only error field)', async () => {
    const app = createTestApp('secret');
    const res = await app.request('/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'bad' },
      body: JSON.stringify({ sensitive: 'data' }),
    });

    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string; message: string } };
    // Only error field, no leaking of request data
    expect(Object.keys(body)).toEqual(['error']);
    expect(body.error).toBeDefined();
    expect(body.error.code).toBe('UNAUTHORIZED');
  });
});
