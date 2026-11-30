/**
 * Tests for the /health NATS check.
 *
 * Regression coverage for the 2026-07-06 prod incident: /health hardcoded
 * `nats: { status: 'ok', details: { connected: true } }` while the event-bus
 * publisher's NATS connection was permanently dead after a server restart —
 * every publish threw "Not connected to NATS" behind a green health check.
 * The check must reflect the publisher's real connection state
 * (EventBus.isConnected(), the same state the publish path gates on).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import type { EventBus } from '@omni/core';
import { Hono } from 'hono';
import { getHealth } from '../routes/health';
import type { AppVariables, HealthResponse } from '../types';

let clearNatsBootFailedHook: (() => void) | undefined;

afterEach(() => {
  clearNatsBootFailedHook?.();
});

function fakeEventBus(connected: boolean): EventBus {
  return { isConnected: () => connected } as unknown as EventBus;
}

function createApp(eventBus: EventBus | null) {
  const app = new Hono<{ Variables: AppVariables }>();

  // Minimal db fake: SELECT 1 succeeds, instance stats are unavailable
  // (getHealth swallows instance-stats errors).
  const fakeDb = {
    execute: async () => [],
    select: () => {
      throw new Error('instance stats not available in tests');
    },
  } as unknown as AppVariables['db'];

  app.use('*', async (c, next) => {
    c.set('db', fakeDb);
    c.set('eventBus', eventBus);
    c.set('channelRegistry', null);
    await next();
  });
  app.get('/health', getHealth);

  return app;
}

describe('GET /health NATS check', () => {
  test('reports ok when the publisher connection is up', async () => {
    const app = createApp(fakeEventBus(true));
    const res = await app.request('/health');

    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthResponse;
    expect(body.status).toBe('healthy');
    expect(body.checks.nats.status).toBe('ok');
    expect(body.checks.nats.details).toEqual({ connected: true });
  });

  test('reports error + degraded when the publisher connection is dead', async () => {
    const app = createApp(fakeEventBus(false));
    const res = await app.request('/health');

    expect(res.status).toBe(503);
    const body = (await res.json()) as HealthResponse;
    expect(body.status).toBe('degraded');
    expect(body.checks.nats.status).toBe('error');
    expect(body.checks.nats.details).toEqual({ connected: false });
    expect(body.checks.nats.error).toBeTruthy();
  });

  test('reports ok with connected=false when no event bus is configured', async () => {
    const app = createApp(null);
    const res = await app.request('/health');

    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthResponse;
    expect(body.checks.nats.status).toBe('ok');
    expect(body.checks.nats.details).toEqual({ connected: false, reason: 'Not configured' });
  });

  test('connectToNats in index.ts marks boot failure so createApp /api/v2/health reports 503 degraded and recovers on clean boot (omni-F6)', async () => {
    const { clearNatsBootFailed, hasNatsBootFailed } = await import('../nats-state');
    const { connectToNats } = await import('../index');
    const { createApp: createRealApp } = await import('../app');

    clearNatsBootFailedHook = clearNatsBootFailed;
    clearNatsBootFailed();

    const fakeDb = {
      execute: async () => [],
      select: () => {
        throw new Error('instance stats not available in tests');
      },
    } as unknown as AppVariables['db'];

    // Exercise the actual `connectToNats` boot wiring in `packages/api/src/index.ts`
    const failedBus = await connectToNats(fakeDb, {
      connectBus: async () => {
        throw new Error('ECONNREFUSED nats://user:secret@localhost:4222');
      },
      setupListeners: async () => {},
    });
    expect(failedBus).toBeNull();
    expect(hasNatsBootFailed()).toBe(true);

    // Mount through the real `createApp` health route wiring
    const { app: failedApp } = createRealApp(fakeDb, failedBus, null, null);
    const failedRes = await failedApp.request('/api/v2/health');
    expect(failedRes.status).toBe(503);
    const failedBody = (await failedRes.json()) as HealthResponse;
    expect(failedBody.status).toBe('degraded');
    expect(failedBody.checks.nats.status).toBe('error');
    expect(failedBody.checks.nats.details).toEqual({ connected: false, reason: 'Boot connection failed' });
    expect(failedBody.checks.nats.error).toBe('NATS failed to connect at startup');
    expect(JSON.stringify(failedBody)).not.toContain('secret');

    // Clean subsequent boot via `connectToNats` clears boot-failure flag and restores 200 healthy
    const healthyBus = await connectToNats(fakeDb, {
      connectBus: async () => fakeEventBus(true) as never,
      setupListeners: async () => {},
    });
    expect(healthyBus).not.toBeNull();
    expect(hasNatsBootFailed()).toBe(false);

    const { app: recoveredApp } = createRealApp(fakeDb, healthyBus, null, null);
    const okRes = await recoveredApp.request('/api/v2/health');
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as HealthResponse;
    expect(okBody.status).toBe('healthy');
    expect(okBody.checks.nats.status).toBe('ok');
  });
});
