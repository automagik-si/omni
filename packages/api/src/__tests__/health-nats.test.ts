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
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { EventBus } from '@omni/core';
import { Hono } from 'hono';
import { connectToNats } from '../nats-bootstrap';
import { clearNatsBootFailed, hasNatsBootFailed } from '../nats-state';
import { getHealth } from '../routes/health';
import type { AppVariables, HealthResponse } from '../types';

afterEach(() => {
  clearNatsBootFailed();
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

  test('connectToNats marks boot failure so createApp /api/v2/health reports 503 degraded and recovers on clean boot (omni-F6)', async () => {
    const { createApp: createRealApp } = await import('../app');

    clearNatsBootFailed();

    const fakeDb = {
      execute: async () => [],
      select: () => {
        throw new Error('instance stats not available in tests');
      },
    } as unknown as AppVariables['db'];

    // Exercise the actual `connectToNats` boot helper used by `packages/api/src/index.ts`
    let connectedBus: unknown = null;
    const failedBus = await connectToNats(fakeDb, {
      connectBus: async () => {
        throw new Error('ECONNREFUSED nats://user:secret@localhost:4222');
      },
      setupListeners: async () => {},
      onConnected: (bus) => {
        connectedBus = bus;
      },
    });
    expect(failedBus).toBeNull();
    expect(connectedBus).toBeNull();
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
      onConnected: (bus) => {
        connectedBus = bus;
      },
    });
    expect(healthyBus).not.toBeNull();
    expect(connectedBus).toBe(healthyBus);
    expect(hasNatsBootFailed()).toBe(false);

    const { app: recoveredApp } = createRealApp(fakeDb, healthyBus, null, null);
    const okRes = await recoveredApp.request('/api/v2/health');
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as HealthResponse;
    expect(okBody.status).toBe('healthy');
    expect(okBody.checks.nats.status).toBe('ok');
  });

  test('server entrypoint wires connectToNats into createApp and only boots on an explicit start', () => {
    const indexSource = readFileSync(resolve(import.meta.dir, '../index.ts'), 'utf8');
    // index.ts must wire connectToNats from ./nats-bootstrap and pass eventBus into createApp
    expect(indexSource).toMatch(/import\s*\{[^}]*\bconnectToNats\b[^}]*\}\s*from\s*['"]\.\/nats-bootstrap['"]/);
    expect(indexSource).toMatch(/const\s+eventBus\s*=\s*await\s+connectToNats\(/);
    expect(indexSource).toMatch(/createApp\(\s*db,\s*eventBus,/);
    // Importing the module must not boot: no top-level `main()` call. The direct
    // entrypoint starts through `import.meta.main`; the packaged CLI wrapper calls
    // `startApiServer()` explicitly (see entrypoint-import.test.ts for runtime proof).
    expect(indexSource).not.toMatch(/\nmain\(\)/);
    expect(indexSource).toMatch(/export function startApiServer\(\): Promise<void>/);
    expect(indexSource).toMatch(/\nif \(import\.meta\.main\) \{\n\s+void startApiServer\(\);\n\}/);
  });
});
