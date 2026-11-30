/**
 * Contract tests for the per-instance signature requirement gate.
 *
 * Wish: omni-host-fingerprint-trust, Group 6.
 *
 * Strategy: mount only the require-signed-instance middleware in front of
 * a pass-through route, stub `services.instances.getById`, and assert the
 * status code + error envelope across the matrix:
 *
 *   instance.requireGenieSignature × signedBy × routeHasInstanceTarget
 *
 * Default state (requireGenieSignature=false everywhere) must be a no-op
 * for the rollout to stay additive. Opt-in instances reject bearer-only
 * requests with 401 + GENIE_SIGNATURE_REQUIRED.
 */

import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type { AppVariables } from '../../types';
import { requireSignedInstanceMiddleware } from '../require-signed-instance';

interface FakeInstance {
  id: string;
  requireGenieSignature: boolean;
}

function mountWithStub(opts: {
  instance?: FakeInstance | null;
  signedBy?: string;
  /** Dynamic per-request signedBy resolver (overrides static signedBy when provided). */
  getSignedBy?: (req: Request) => string | undefined;
  /** Throw on getById to simulate "instance not found". */
  notFound?: boolean;
  /** Optional callback invoked when the downstream PATCH handler actually executes. */
  onPatch?: (body: Record<string, unknown>) => void;
}): Hono<{ Variables: AppVariables }> {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', async (c, next) => {
    c.set('services', {
      instances: {
        getById: async (id: string) => {
          if (opts.notFound) throw new Error('not found');
          if (opts.instance && opts.instance.id === id) return { ...opts.instance };
          throw new Error('not found');
        },
      },
    } as never);
    const resolvedSignedBy = opts.getSignedBy ? opts.getSignedBy(c.req.raw) : opts.signedBy;
    if (resolvedSignedBy) c.set('signedBy', resolvedSignedBy);
    c.set('apiKey', {
      id: 'k1',
      name: 'test',
      scopes: ['*'],
      instanceIds: null,
      expiresAt: null,
    } as never);
    await next();
  });
  app.use('*', requireSignedInstanceMiddleware);
  app.get('/api/v2/instances/:id', (c) =>
    c.json({ ok: true, requireGenieSignature: opts.instance?.requireGenieSignature }),
  );
  app.patch('/api/v2/instances/:id', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (opts.instance && typeof body.requireGenieSignature === 'boolean') {
      opts.instance.requireGenieSignature = body.requireGenieSignature;
    }
    opts.onPatch?.(body);
    return c.json({ ok: true, patched: body, requireGenieSignature: opts.instance?.requireGenieSignature });
  });
  app.post('/api/v2/messages/send', async (c) => c.json({ ok: true }));
  app.get('/api/v2/agents', (c) => c.json({ ok: true }));
  return app;
}

async function patchJson(app: Hono<{ Variables: AppVariables }>, path: string, body: unknown) {
  return app.request(path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('require-signed-instance — default behavior (rollout additive)', () => {
  test('instance.requireGenieSignature=false → bearer-only request passes', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: false },
    });
    const res = await app.request('/api/v2/instances/i1');
    expect(res.status).toBe(200);
  });

  test('route without instance target (no path param, no body) → bypassed', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
    });
    const res = await app.request('/api/v2/agents');
    expect(res.status).toBe(200);
  });

  test('unknown instance id → 404 deferred to route handler (no 401 leak)', async () => {
    // The middleware MUST NOT 401 on unknown ids — that would let attackers
    // probe the instance namespace. Instead it falls through to the route,
    // which handles the 404.
    const app = mountWithStub({ notFound: true });
    const res = await app.request('/api/v2/instances/probe-attempt');
    // Our test app's GET /instances/:id returns 200; in production it would
    // 404. The point is the middleware doesn't shortcut — it lets the
    // request through.
    expect(res.status).toBe(200);
  });

  test('signed request → always passes regardless of instance setting', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
      signedBy: 'host-uuid',
    });
    const res = await app.request('/api/v2/instances/i1');
    expect(res.status).toBe(200);
  });
});

describe('require-signed-instance — opt-in enforcement', () => {
  test('require=true + bearer-only path-param request → 401 GENIE_SIGNATURE_REQUIRED', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
    });
    const res = await app.request('/api/v2/instances/i1');
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string; instance: string; message: string } };
    expect(body.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
    expect(body.error.instance).toBe('i1');
    // Error message points operators at handshake + per-request signing or DB recovery (never bearer unlock).
    expect(body.error.message).toContain('omni trust handshake');
    expect(body.error.message).not.toContain('always allowed via bearer');
    expect(body.error.message).not.toContain('"requireGenieSignature": false');
  });

  test('require=true + bearer-only body-instance request → 401', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
    });
    const res = await app.request('/api/v2/messages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instanceId: 'i1', to: 'x', text: 'y' }),
    });
    expect(res.status).toBe(401);
  });

  test('require=true + signedBy set → 200', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
      signedBy: 'host-uuid',
    });
    const res = await app.request('/api/v2/messages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instanceId: 'i1', to: 'x', text: 'y' }),
    });
    expect(res.status).toBe(200);
  });
});

describe('require-signed-instance — defensive fallbacks', () => {
  test('services registry missing → middleware falls through (no false 401)', async () => {
    // If the service registry isn't wired (boot order glitch or healthcheck
    // path), don't fail closed — that would brick the API for an internal
    // config issue. Bearer auth or downstream still gates.
    const app = new Hono<{ Variables: AppVariables }>();
    app.use('*', async (c, next) => {
      c.set('services', undefined as never);
      await next();
    });
    app.use('*', requireSignedInstanceMiddleware);
    app.get('/api/v2/instances/i1', (c) => c.json({ ok: true }));
    const res = await app.request('/api/v2/instances/i1');
    expect(res.status).toBe(200);
  });
});

describe('require-signed-instance — unsigned PATCH unlock matrix rejected (omni-F3)', () => {
  test('unsigned PATCH { requireGenieSignature: false } on locked instance leaves flag locked on re-read until signed PATCH unlocks it', async () => {
    const instanceState: FakeInstance = { id: 'i1', requireGenieSignature: true };
    let patchHandlerCalls = 0;
    const lockedApp = mountWithStub({
      instance: instanceState,
      getSignedBy: (req) => req.headers.get('x-test-signed-by') ?? undefined,
      onPatch: () => {
        patchHandlerCalls += 1;
      },
    });
    const res = await patchJson(lockedApp, '/api/v2/instances/i1', { requireGenieSignature: false });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string; instance: string; message: string } };
    expect(body.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
    expect(body.error.instance).toBe('i1');
    expect(body.error.message).toContain('omni trust handshake');
    expect(body.error.message).not.toContain('always allowed via bearer');

    // Downstream handler MUST NOT have run and stored flag MUST still be true on re-read
    expect(patchHandlerCalls).toBe(0);
    expect(instanceState.requireGenieSignature).toBe(true);
    const followUpGet = await lockedApp.request('/api/v2/instances/i1');
    expect(followUpGet.status).toBe(401);

    for (const payload of [
      { requireGenieSignature: false, name: 'sneaky' },
      { requireGenieSignature: true },
      { requireGenieSignature: 'false' },
      { requireGenieSignature: 0 },
      { requireGenieSignature: null },
      { name: 'foo' },
      {},
      [{ requireGenieSignature: false }],
    ]) {
      const matrixRes = await patchJson(lockedApp, '/api/v2/instances/i1', payload);
      expect(matrixRes.status).toBe(401);
      const matrixBody = (await matrixRes.json()) as { error: { code: string; instance: string } };
      expect(matrixBody.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
      expect(matrixBody.error.instance).toBe('i1');
    }
    const mergeRes = await lockedApp.request('/api/v2/instances/i1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ requireGenieSignature: false }),
    });
    expect(mergeRes.status).toBe(401);
    const mergeBody = (await mergeRes.json()) as { error: { code: string } };
    expect(mergeBody.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
    const rootRes = await patchJson(lockedApp, '/api/v2/instances/i1', { requireGenieSignature: false });
    expect(rootRes.status).toBe(401);
    const rootBody = (await rootRes.json()) as { error: { code: string; message: string } };
    expect(rootBody.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
    expect(rootBody.error.message).not.toContain('"requireGenieSignature": false');
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(mergeRes.headers.get('content-type')).toContain('application/json');
    expect(rootRes.headers.get('content-type')).toContain('application/json');
    expect(patchHandlerCalls).toBe(0);
    expect(instanceState.requireGenieSignature).toBe(true);

    // Non-object JSON payloads must also be rejected when unsigned (no unlock exemption)
    for (const rawBody of ['null', '"string"', '42', '[{"requireGenieSignature":false}]']) {
      const nonObjectRes = await lockedApp.request('/api/v2/instances/i1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });
      expect(nonObjectRes.status).toBe(401);
      const nonObjectBody = (await nonObjectRes.json()) as { error: { code: string; instance: string } };
      expect(nonObjectBody.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
      expect(nonObjectBody.error.instance).toBe('i1');
    }
    // Only a signed PATCH can actually unlock the instance and update persisted state
    const signedUnlock = await lockedApp.request('/api/v2/instances/i1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-signed-by': 'host-uuid' },
      body: JSON.stringify({ requireGenieSignature: false }),
    });
    expect(signedUnlock.status).toBe(200);
    expect(patchHandlerCalls).toBe(1);
    expect(instanceState.requireGenieSignature).toBe(false);
    // Re-read after signed unlock now admits bearer-only request
    const unlockedGet = await lockedApp.request('/api/v2/instances/i1');
    expect(unlockedGet.status).toBe(200);
    expect(unlockedGet.headers.get('content-type')).toContain('application/json');
    expect(await unlockedGet.json()).toEqual({ ok: true, requireGenieSignature: false });
  });

  test('unsigned PATCH with application/merge-patch+json unlock body → 401', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
    });
    const res = await app.request('/api/v2/instances/i1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ requireGenieSignature: false }),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
  });

  test('unsigned PATCH mixed body (unlock + other field) on locked instance → 401', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
    });
    const res = await patchJson(app, '/api/v2/instances/i1', {
      requireGenieSignature: false,
      name: 'rename-attempt',
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
  });

  test('unsigned PATCH lock body (true) on already-locked instance → 401', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
    });
    const res = await patchJson(app, '/api/v2/instances/i1', { requireGenieSignature: true });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
  });

  test('unsigned PATCH with string/number/null requireGenieSignature values → 401', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
    });
    for (const val of ['false', 0, null]) {
      const res = await patchJson(app, '/api/v2/instances/i1', { requireGenieSignature: val });
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
    }
  });

  test('unsigned PATCH with empty or unrelated body on locked instance → 401', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
    });
    for (const payload of [{ name: 'rename' }, {}]) {
      const res = await patchJson(app, '/api/v2/instances/i1', payload);
      expect(res.status).toBe(401);
    }
  });
});

describe('require-signed-instance — unlocked & signed PATCH recovery paths preserved', () => {
  test('PATCH unlock body on UNLOCKED instance → 200', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: false },
    });
    const res = await patchJson(app, '/api/v2/instances/i1', { requireGenieSignature: false });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  test('signed PATCH unlock-only body on locked instance → 200', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
      signedBy: 'host-uuid',
    });
    const res = await patchJson(app, '/api/v2/instances/i1', { requireGenieSignature: false });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; patched: { requireGenieSignature: boolean } };
    expect(body.ok).toBe(true);
    expect(body.patched.requireGenieSignature).toBe(false);
  });

  test('signed PATCH with mixed body on locked instance → 200', async () => {
    const app = mountWithStub({
      instance: { id: 'i1', requireGenieSignature: true },
      signedBy: 'host-uuid',
    });
    const res = await patchJson(app, '/api/v2/instances/i1', {
      requireGenieSignature: false,
      name: 'rename',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; patched: { name: string } };
    expect(body.ok).toBe(true);
    expect(body.patched.name).toBe('rename');
  });
});

describe('require-signed-instance — reads every body the route validator reads', () => {
  for (const contentType of ['application/json', 'application/merge-patch+json']) {
    test(`an unsigned ${contentType} send to a signature-required instance is refused`, async () => {
      const app = mountWithStub({ instance: { id: 'i1', requireGenieSignature: true } });
      const res = await app.request('/api/v2/messages/send', {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: JSON.stringify({ instanceId: 'i1', to: 'jid', text: 'hi' }),
      });
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('GENIE_SIGNATURE_REQUIRED');
    });
  }
});
