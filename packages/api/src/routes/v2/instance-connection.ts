import { createLogger } from '@omni/core';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { type ConnectionConfig, hostConnection, legacyOnly } from '../../instance-connection/config';
import { exchange, listInstances } from '../../instance-connection/store';
import { type VerifiedGrant, tokenVerifier } from '../../instance-connection/token';
import { authRateLimitMiddleware } from '../../middleware/rate-limit';
import { ApiKeyService } from '../../services/api-keys';
import type { AppVariables } from '../../types';

const log = createLogger('instance-connection');
const selection = z.object({ instanceId: z.string().uuid().toLowerCase() }).strict();

// Mounted separately from API-key auth. Each terminal handler authenticates
// its own bearer. Hono also routes HEAD through GET, so check the wire verb.
export function connectionRoutes(config = hostConnection(), verify = config && tokenVerifier(config)) {
  const routes = new Hono<{ Variables: AppVariables }>();
  for (const [method, path] of [
    ['GET', '/connection-instances'],
    ['POST', '/exchange-id-token'],
  ] as const) {
    routes.on(
      method,
      path,
      async (c, next) => {
        c.header('Cache-Control', 'no-store');
        if (
          !config ||
          !legacyOnly() ||
          c.req.method !== method ||
          new URL(c.req.url).pathname !== `/api/v2/auth${path}`
        ) {
          return c.json({ error: { code: 'NOT_FOUND' } }, 404);
        }
        return next();
      },
      authRateLimitMiddleware,
      async (c) => {
        const grant = await verify?.(c.req.header('authorization'));
        if (!config || !grant || c.req.header('x-api-key') !== undefined || c.req.query('api_key') !== undefined) {
          return c.json({ error: { code: 'UNAUTHORIZED' } }, 401);
        }
        const db = c.get('db');
        try {
          if (method === 'GET') return c.json({ items: await listInstances(db, config) });
          return await redeem(c, config, grant);
        } catch {
          return c.json({ error: { code: 'UNAVAILABLE' } }, 503);
        }
      },
    );
  }
  return routes;
}

async function redeem(c: Context<{ Variables: AppVariables }>, config: ConnectionConfig, grant: VerifiedGrant) {
  const json = /^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '');
  const parsed = selection.safeParse(json ? await c.req.json().catch(() => null) : null);
  if (!parsed.success) return c.json({ error: { code: 'INVALID_REQUEST' } }, 400);
  const bus = c.get('eventBus');
  if (!bus || !c.get('services').automations.connectionReady()) return c.json({ error: { code: 'UNAVAILABLE' } }, 503);
  const result = await exchange(c.get('db'), config, grant, parsed.data.instanceId, (tx) => new ApiKeyService(tx));
  if (result === 'expired') return c.json({ error: { code: 'UNAUTHORIZED' } }, 401);
  if (result === 'denied') return c.json({ error: { code: 'FORBIDDEN' } }, 403);
  if (result === 'replay') return c.json({ error: { code: 'ALREADY_EXCHANGED' } }, 409);
  // The transaction committed. A notification failure must not lose
  // the sole copy of the credentials or roll back a successful response.
  try {
    await bus.publish('access.instance_connected', result.event, { instanceId: result.event.instanceId });
  } catch {
    log.warn('Connection event unavailable', { subscriptionId: result.event.subscriptionId });
  }
  return c.json({ data: result.data }, 201);
}
