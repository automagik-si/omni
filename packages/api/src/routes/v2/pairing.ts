/**
 * Install pairing admin routes (RFC-0008, issue #1916 part B).
 *
 * Exposes the install-wide OAuth device-code pairing service to unlocked
 * global settings administrators only. No response or error ever carries an
 * access token, refresh token, ID token, or device code.
 */

import { ValidationError, createLogger } from '@omni/core';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { requireAnyScope } from '../../middleware/auth';
import { isLockActive } from '../../middleware/scope-enforcer';
import {
  PairingPollResponseSchema,
  PairingStartResponseSchema,
  PairingStatusSchema,
  PairingUnpairResponseSchema,
} from '../../schemas/openapi/pairing';
import type { PairingPollResult, PairingStartResult, PairingStatus, PairingUnpairResult } from '../../services/pairing';
import type { AppVariables } from '../../types';
import { parseJsonObjectBody } from '../../utils/json-body';

const log = createLogger('routes:pairing');

type Env = { Variables: AppVariables };

const EmptyBodySchema = z.object({}).strict();

const FIXED_INTERNAL_ERROR_MESSAGE = 'Install pairing operation failed';

function isPairingServiceError(error: unknown): error is Error {
  return error instanceof Error && error.name === 'PairingServiceError';
}

function mapPairingError(c: Context<Env>, error: unknown): Response {
  if (isPairingServiceError(error)) {
    const message = error.message;
    const status: 400 | 502 | 504 =
      message.includes('is not configured') || message.startsWith('Invalid ')
        ? 400
        : message.toLowerCase().includes('timed out')
          ? 504
          : 502;
    return c.json({ error: { code: 'PAIRING_ERROR', message } }, status);
  }
  const errorName = error instanceof Error && error.name ? error.name : 'UnknownError';
  log.error('Unexpected install pairing route failure', { errorName });
  return c.json({ error: { code: 'INTERNAL_ERROR', message: FIXED_INTERNAL_ERROR_MESSAGE } }, 500);
}

/**
 * Same install-wide admin gate as `GET /channels/whatsapp-business/webhook-setup`:
 * requires `settings:write` and refuses tenant-scoped credentials and any active
 * resource lock (`instanceIds`, allowlists, or lock-requiring profiles).
 */
const requireUnlockedGlobalSettingsAdmin = createMiddleware<Env>(async (c, next) => {
  const key = c.get('apiKey');
  if (
    !key ||
    c.get('authContext') ||
    key.instanceIds !== null ||
    (['instanceAllowlist', 'chatAllowlist', 'outboundRecipientAllowlist'] as const).some((lock) =>
      isLockActive(key.profile, lock, key[lock] ?? []),
    )
  ) {
    return c.json(
      { error: { code: 'FORBIDDEN', message: 'An unlocked global settings administrator is required' } },
      403,
    );
  }
  await next();
});

async function validateEmptyBody(c: Context<Env>): Promise<Response | null> {
  const rawBody = await c.req.text();
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObjectBody(rawBody.trim());
  } catch (error) {
    const message = error instanceof ValidationError ? error.message : 'Request body must be a JSON object';
    return c.json({ error: { code: 'VALIDATION_ERROR', message } }, 400);
  }
  const validated = EmptyBodySchema.safeParse(parsed);
  if (!validated.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Request body must be an empty JSON object' } }, 400);
  }
  return null;
}

function serializeStart(result: PairingStartResult) {
  return PairingStartResponseSchema.parse({
    user_code: result.userCode,
    verification_uri: result.verificationUri,
    verification_uri_complete: result.verificationUriComplete,
    expires_in: result.expiresIn,
    interval: result.interval,
  });
}

function serializePoll(result: PairingPollResult) {
  return PairingPollResponseSchema.parse(result);
}

function serializeStatus(status: PairingStatus) {
  return PairingStatusSchema.parse(status);
}

function serializeUnpair(result: PairingUnpairResult) {
  return PairingUnpairResponseSchema.parse(result);
}

const pairingRoutes = new Hono<Env>();

// Also set before auth in app.ts so refusals cannot be cached either.
pairingRoutes.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
});

pairingRoutes.use('*', requireAnyScope(['settings:write']), requireUnlockedGlobalSettingsAdmin);

/** GET /pairing - Read install pairing status */
pairingRoutes.get('/', async (c) => {
  try {
    const status = await c.get('services').pairing.status();
    return c.json({ data: serializeStatus(status) });
  } catch (error) {
    return mapPairingError(c, error);
  }
});

/** POST /pairing/start - Start install device-code pairing */
pairingRoutes.post('/start', async (c) => {
  const invalid = await validateEmptyBody(c);
  if (invalid) return invalid;
  try {
    const started = await c.get('services').pairing.start();
    return c.json({ data: serializeStart(started) });
  } catch (error) {
    return mapPairingError(c, error);
  }
});

/** POST /pairing/poll - Poll an in-progress install pairing */
pairingRoutes.post('/poll', async (c) => {
  const invalid = await validateEmptyBody(c);
  if (invalid) return invalid;
  try {
    const result = await c.get('services').pairing.poll();
    return c.json({ data: serializePoll(result) });
  } catch (error) {
    return mapPairingError(c, error);
  }
});

/** DELETE /pairing - Unpair this install */
pairingRoutes.delete('/', async (c) => {
  try {
    const result = await c.get('services').pairing.unpair();
    return c.json({ data: serializeUnpair(result) });
  } catch (error) {
    return mapPairingError(c, error);
  }
});

export { pairingRoutes };
