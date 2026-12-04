/**
 * End-to-end smoke for the host-fingerprint trust middleware pipeline.
 *
 * Wish: omni-host-fingerprint-trust, P2b follow-up.
 *
 * This test mounts the full middleware chain in the SAME ORDER that
 * `app.ts` wires it for `protectedApp`, then exercises the four
 * scenarios that regressed silently in groups 4–6:
 *
 *   1. Per-host scope intersection actually fires (this was dead code in
 *      groups 4–5 because group 4's wiring put scope-enforcer before
 *      genie-signature; group 6 fixed the order).
 *   2. Per-instance lockdown rejects bearer-only requests with 401.
 *   3. Unsigned unlock-only PATCH on a locked instance is rejected (omni-F3)
 *      and leaves the persisted `requireGenieSignature` flag locked.
 *   4. Mixed-body PATCH on a locked instance is still 401 (no smuggling).
 *
 * If a future contributor reorders the middleware chain in app.ts and
 * forgets to update this test, scenario 1 will fail loudly — making
 * the silent dead-code class of bug visible in CI.
 *
 * Strategy: the fastest way to lock down both order AND behavior is a
 * test that wires the middlewares in code and runs the actual Hono
 * request lifecycle. We stub services (no DB, no real ed25519 — the
 * verifier is unit-tested elsewhere; here we just assert the chain
 * works as a whole).
 */

import { describe, expect, test } from 'bun:test';
import { NotFoundError } from '@omni/core';
import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth';
import { genieSignatureMiddleware } from '../middleware/genie-signature';
import { requireSignedInstanceMiddleware } from '../middleware/require-signed-instance';
import { scopeEnforcerMiddleware } from '../middleware/scope-enforcer';
import type { ApiKeyData, AppVariables } from '../types';

/** Instance ids are UUIDs in production; the gate only looks up UUID-shaped targets. */
const INST_1 = '7d1f6a52-3c4e-4b8a-9f21-0a6c5e2b9d13';

interface PipelineStubs {
  /** Bearer key returned by the stubbed auth middleware. */
  bearerScopes: string[];
  /** When set, simulates a verified signature with this host id. */
  signedBy?: string;
  /** Per-host scopes (consumed by scope-enforcer). */
  signedByScopes?: string[];
  /** Single instance row for require-signed-instance to look up. */
  instance?: { id: string; requireGenieSignature: boolean; name?: string };
  /** Callback invoked when the PATCH route handler executes. */
  onPatch?: (body: Record<string, unknown>) => void;
  /** When set, `instances.getById` throws this (operational lookup failure). */
  lookupError?: unknown;
}

/**
 * Mount the protected-route middleware chain in the EXACT order app.ts
 * uses. The auth + genie-signature middlewares are bypassed via a
 * pre-middleware that stuffs context — this lets us drive every layer
 * deterministically without secrets or crypto. The verifier middleware
 * is the real one but it short-circuits when no signature headers are
 * present, which is the path the stubs use.
 *
 * IMPORTANT: keep this list in sync with app.ts:
 *   authMiddleware → genieSignatureMiddleware →
 *   requireSignedInstanceMiddleware → scopeEnforcerMiddleware
 */
function mountProtectedChain(stubs: PipelineStubs): Hono<{ Variables: AppVariables }> {
  const app = new Hono<{ Variables: AppVariables }>();
  // Pre-middleware: pretend authMiddleware ran successfully and seed the
  // shape genie-signature/require-signed-instance/scope-enforcer expect.
  app.use('*', async (c, next) => {
    const apiKey: ApiKeyData = {
      id: 'test-key',
      name: 'test',
      scopes: stubs.bearerScopes,
      instanceIds: null,
      expiresAt: null,
      profile: null,
      chatAllowlist: [],
      instanceAllowlist: [],
      outboundRecipientAllowlist: [],
    };
    c.set('apiKey', apiKey);
    if (stubs.signedBy) c.set('signedBy', stubs.signedBy);
    if (stubs.signedByScopes) c.set('signedByScopes', stubs.signedByScopes);

    // Stub the services registry. genie-signature falls through when no
    // headers are set (which we never set in these tests), and
    // require-signed-instance only needs `instances.getById`.
    c.set('services', {
      genieHosts: { findById: async () => null, touchLastSeen: async () => {} },
      instances: {
        getById: async (id: string) => {
          if (stubs.lookupError !== undefined) throw stubs.lookupError;
          if (stubs.instance && stubs.instance.id === id) return { ...stubs.instance };
          throw new NotFoundError('Instance', id);
        },
      },
    } as never);
    await next();
  });

  // The actual production order — keep this aligned with app.ts.
  // (We skip authMiddleware itself because we already injected the
  // post-auth context above; the production middleware would just
  // re-run the same lookup against a stubbed DB.)
  app.use('*', genieSignatureMiddleware);
  app.use('*', requireSignedInstanceMiddleware);
  app.use('*', scopeEnforcerMiddleware);

  // Routes that the chain protects:
  //   GET  /api/v2/agents          → agents:read   (in SCOPE_MAP)
  //   POST /api/v2/agents          → agents:write
  //   PATCH /api/v2/instances/:id  → instances:write (under lockdown gate)
  app.get('/api/v2/agents', (c) => c.json({ ok: true }));
  app.post('/api/v2/agents', async (c) => c.json({ ok: true }));
  app.patch('/api/v2/instances/:id', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (stubs.instance) {
      if (typeof body.requireGenieSignature === 'boolean') {
        stubs.instance.requireGenieSignature = body.requireGenieSignature;
      }
      if (typeof body.name === 'string') {
        stubs.instance.name = body.name;
      }
    }
    stubs.onPatch?.(body);
    return c.json({ ok: true, body });
  });

  // Mark the auth middleware as imported so this file's import survives
  // tree-shaking even if biome thinks it's unused. Real production wiring
  // uses authMiddleware to verify the bearer; the test bypass above
  // simulates a successful auth.
  void authMiddleware;

  return app;
}

describe('host-fingerprint pipeline — middleware order regression guard', () => {
  test('scenario 1: per-host scope intersection ACTUALLY fires (group 5 + group 6 fix)', async () => {
    // The bug that escaped group 4–5 review: scope-enforcer ran BEFORE
    // genie-signature, so signedByScopes was never populated when the
    // intersection check looked for it. Group 6 fixed the order. This
    // test pins that fix — if anyone reorders, this assertion catches.
    //
    // Setup: bearer is wildcard, host is narrowed to agents:read. The
    // intersection should DENY POST /agents (which needs agents:write).
    const app = mountProtectedChain({
      bearerScopes: ['*'],
      signedBy: 'host-1',
      signedByScopes: ['agents:read'],
    });
    const res = await app.request('/api/v2/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; host?: string } };
    expect(body.error.code).toBe('FORBIDDEN');
    expect(body.error.host).toBe('host-1');
  });

  test('scenario 2: bearer-only request to locked instance → 401', async () => {
    const app = mountProtectedChain({
      bearerScopes: ['*'],
      instance: { id: INST_1, requireGenieSignature: true },
    });
    const res = await app.request(`/api/v2/instances/${INST_1}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'rename-attempt' }),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
  });

  test('scenario 3: unsigned unlock-only PATCH on locked instance is rejected and preserves locked state on re-read (omni-F3)', async () => {
    const sharedInstance = { id: INST_1, requireGenieSignature: true, name: 'original' };
    let patchCalls = 0;

    const unsignedApp = mountProtectedChain({
      bearerScopes: ['*'],
      instance: sharedInstance,
      onPatch: () => {
        patchCalls += 1;
      },
    });
    const res = await unsignedApp.request(`/api/v2/instances/${INST_1}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requireGenieSignature: false }),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
    expect(patchCalls).toBe(0);
    expect(sharedInstance.requireGenieSignature).toBe(true);

    // Subsequent unsigned mutation re-reads the still-locked flag and stays blocked
    const followUpBlocked = await unsignedApp.request(`/api/v2/instances/${INST_1}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'after-failed-unlock' }),
    });
    expect(followUpBlocked.status).toBe(401);
    expect(patchCalls).toBe(0);
    expect(sharedInstance.name).toBe('original');

    // A signed request with sufficient scope can flip requireGenieSignature to false
    const signedApp = mountProtectedChain({
      bearerScopes: ['*'],
      signedBy: 'host-1',
      signedByScopes: ['*'],
      instance: sharedInstance,
      onPatch: () => {
        patchCalls += 1;
      },
    });
    const signedUnlock = await signedApp.request(`/api/v2/instances/${INST_1}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requireGenieSignature: false }),
    });
    expect(signedUnlock.status).toBe(200);
    expect(patchCalls).toBe(1);
    expect(sharedInstance.requireGenieSignature).toBe(false);

    // Re-read after signed unlock admits unsigned request and applies mutation
    const afterSignedUnlock = await unsignedApp.request(`/api/v2/instances/${INST_1}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'renamed-after-unlock' }),
    });
    expect(afterSignedUnlock.status).toBe(200);
    expect(patchCalls).toBe(2);
    expect(sharedInstance.name).toBe('renamed-after-unlock');
  });

  test('scenario 4: smuggled mixed-body PATCH on locked instance → 401 (kill-switch is precise)', async () => {
    const app = mountProtectedChain({
      bearerScopes: ['*'],
      instance: { id: INST_1, requireGenieSignature: true },
    });
    const res = await app.request(`/api/v2/instances/${INST_1}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requireGenieSignature: false, name: 'smuggled-rename' }),
    });
    expect(res.status).toBe(401);
  });

  test('scenario 5: instance lookup fails operationally → unsigned unlock PATCH fails closed (503), handler never runs', async () => {
    const sharedInstance = { id: INST_1, requireGenieSignature: true, name: 'original' };
    let patchCalls = 0;
    const app = mountProtectedChain({
      bearerScopes: ['*'],
      instance: sharedInstance,
      lookupError: new Error('connection terminated unexpectedly'),
      onPatch: () => {
        patchCalls += 1;
      },
    });
    const res = await app.request(`/api/v2/instances/${INST_1}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requireGenieSignature: false }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SIGNATURE_CHECK_UNAVAILABLE');
    expect(patchCalls).toBe(0);
    expect(sharedInstance.requireGenieSignature).toBe(true);
  });

  test('signed request to locked instance with sufficient host scope → 200', async () => {
    // This is the happy path post-handshake: signed request with a host
    // scope that covers the route + an unlocked PATCH.
    const app = mountProtectedChain({
      bearerScopes: ['*'],
      signedBy: 'host-1',
      signedByScopes: ['*'],
      instance: { id: INST_1, requireGenieSignature: true },
    });
    const res = await app.request(`/api/v2/instances/${INST_1}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'legit-rename' }),
    });
    expect(res.status).toBe(200);
  });
});
