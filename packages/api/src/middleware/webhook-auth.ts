/**
 * Webhook signature verification middleware
 *
 * Verifies the X-Telegram-Bot-Api-Secret-Token header on incoming
 * Telegram webhook requests. When a webhookSecret is configured,
 * requests without a valid token are rejected with 401.
 */

import { createLogger, timingSafeEqualStrings } from '@omni/core';
import { createMiddleware } from 'hono/factory';

const log = createLogger('api:webhook-auth');

export interface WebhookAuthConfig {
  /** The expected secret token value (from Telegram setWebhook secret_token param) */
  webhookSecret?: string;
}

/**
 * Create webhook authentication middleware for Telegram.
 *
 * Verifies the `X-Telegram-Bot-Api-Secret-Token` header matches the configured secret
 * using constant-time comparison. Fails closed with 401 when no secret is configured.
 */
export function createWebhookAuthMiddleware(config: WebhookAuthConfig) {
  return createMiddleware(async (c, next) => {
    const { webhookSecret } = config;

    // Fail closed when no secret is configured
    if (!webhookSecret) {
      const ip = c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || 'unknown';
      log.warn('Webhook request rejected: no webhook secret configured', { ip });
      return c.json({ error: { code: 'UNAUTHORIZED', message: 'Webhook secret token not configured' } }, 401);
    }

    const token = c.req.header('x-telegram-bot-api-secret-token');

    if (!token) {
      const ip = c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || 'unknown';
      log.warn('Webhook request missing secret token', { ip });
      return c.json({ error: { code: 'UNAUTHORIZED', message: 'Missing webhook secret token' } }, 401);
    }

    if (!timingSafeEqualStrings(token, webhookSecret)) {
      const ip = c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || 'unknown';
      log.warn('Webhook request with invalid secret token', { ip });
      return c.json({ error: { code: 'UNAUTHORIZED', message: 'Invalid webhook secret token' } }, 401);
    }

    return next();
  });
}
