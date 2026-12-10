/**
 * Install pairing admin routes tests (RFC-0008, issue #1916 part B).
 *
 * Covers:
 * - Admin gate: refuses unauthenticated callers, keys without settings:write,
 *   locked keys (instanceIds, instanceAllowlist, chatAllowlist,
 *   outboundRecipientAllowlist, lock-requiring profiles), and tenant-scoped callers.
 * - Cache-Control: no-store on every response including refusals.
 * - Start, poll, status, and unpair against a stubbed PairingService.
 * - Zod validation of POST bodies (empty or {} allowed; malformed JSON or extra keys 400).
 * - Secret hygiene: no response ever carries accessToken, refreshToken, idToken, or deviceCode.
 * - Error mapping: PairingServiceError returns its own secret-free message;
 *   any other error returns a fixed message and never leaks raw error text.
 * - Route ownership: all four endpoints declared platform-admin and unaddressable by tenants.
 */

import { describe, expect, mock, test } from 'bun:test';
import { OpenAPIRegistry, OpenApiGeneratorV3 } from '@asteasolutions/zod-to-openapi';
import { Hono } from 'hono';
import { scopeEnforcerMiddleware } from '../../../middleware/scope-enforcer';
import { registerPairingSchemas } from '../../../schemas/openapi/pairing';
import {
  type PairingPollResult,
  PairingServiceError,
  type PairingStartResult,
  type PairingStatus,
  type PairingUnpairResult,
} from '../../../services/pairing';
import { isTenantAddressableRoute, resolveRouteOwnership } from '../../../tenancy/route-ownership';
import type { ApiKeyData, AppVariables } from '../../../types';
import { pairingRoutes } from '../pairing';

const SECRET_ACCESS = 'eyJ_SECRET_ACCESS_TOKEN_DO_NOT_LEAK';
const SECRET_REFRESH = 'rt_SECRET_REFRESH_TOKEN_DO_NOT_LEAK';
const SECRET_DEVICE = 'dc_SECRET_DEVICE_CODE_DO_NOT_LEAK';
const SECRET_RAW_ERR = 'pg-password=SUPER_SECRET_RAW_ERROR';

interface StubPairingService {
  start: () => Promise<PairingStartResult>;
  poll: () => Promise<PairingPollResult>;
  status: () => Promise<PairingStatus>;
  unpair: () => Promise<PairingUnpairResult>;
}

const DEFAULT_START: PairingStartResult = {
  userCode: 'ABCD-EFGH',
  verificationUri: 'https://id.example.com/device',
  verificationUriComplete: 'https://id.example.com/device?user_code=ABCD-EFGH',
  expiresAt: '2026-12-10T01:00:00.000Z',
  expiresIn: 600,
  interval: 5,
};

const DEFAULT_STATUS_PAIRED: PairingStatus = {
  status: 'paired',
  issuerUrl: 'https://id.example.com/api/auth',
  clientId: 'omni-device',
  resource: 'https://models.example.com',
  accountName: 'Install Owner',
  grantId: 'grant-001',
  pairedAt: '2026-12-10T00:00:00.000Z',
  lastRefreshAt: '2026-12-10T00:10:00.000Z',
  accessTokenExpiresAt: '2026-12-10T00:15:00.000Z',
  pending: null,
};

function makeStub(overrides: Partial<StubPairingService> = {}): StubPairingService {
  return {
    start: mock(async () => DEFAULT_START),
    poll: mock(async () => ({ status: 'pending' as const, interval: 5 })),
    status: mock(async () => DEFAULT_STATUS_PAIRED),
    unpair: mock(async () => ({ unpaired: true, revoked: true })),
    ...overrides,
  };
}

function makeApp(
  options: {
    key?: Partial<ApiKeyData> | null;
    tenant?: boolean;
    pairing?: StubPairingService;
  } = {},
) {
  const pairing = options.pairing ?? makeStub();
  const key: ApiKeyData | null =
    options.key === null
      ? null
      : {
          id: 'key-admin',
          name: 'global-admin',
          scopes: ['settings:write'],
          instanceIds: null,
          expiresAt: null,
          ...options.key,
        };

  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', async (c, next) => {
    if (key) c.set('apiKey', key);
    c.set('services', { pairing } as never);
    if (options.tenant) {
      c.set('authContext', { credentialClass: 'tenant', tenantId: 'tenant-a' } as never);
    }
    await next();
  });
  app.use('*', scopeEnforcerMiddleware);
  app.route('/api/v2/pairing', pairingRoutes);
  return { app, pairing };
}

function makePairingServiceError(message: string): Error {
  return new PairingServiceError(message);
}

const ALL_ENDPOINTS = [
  ['GET', '/api/v2/pairing'],
  ['POST', '/api/v2/pairing/start'],
  ['POST', '/api/v2/pairing/poll'],
  ['DELETE', '/api/v2/pairing'],
] as const;

describe('install pairing admin gate', () => {
  for (const [method, path] of ALL_ENDPOINTS) {
    test(`${method} ${path} refuses unauthenticated requests with 401 and no-store`, async () => {
      const bare = new Hono<{ Variables: AppVariables }>();
      bare.route('/api/v2/pairing', pairingRoutes);
      const res = await bare.request(path, { method });
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toBe('no-store');
    });

    for (const [label, key, tenant] of [
      ['read-only scope (settings:read)', { scopes: ['settings:read'] }, false],
      ['unrelated scope (instances:write)', { scopes: ['instances:write'] }, false],
      ['tenant-scoped caller', {}, true],
      ['instanceIds restriction', { instanceIds: ['instance-a'] }, false],
      ['empty instanceIds restriction', { instanceIds: [] }, false],
      ['instanceAllowlist lock', { instanceAllowlist: ['instance-a'] }, false],
      ['chatAllowlist lock', { chatAllowlist: ['chat-a'] }, false],
      ['outboundRecipientAllowlist lock', { outboundRecipientAllowlist: ['recipient-a'] }, false],
      ['profile requiring lock with empty list', { profile: 'personal' }, false],
    ] as const) {
      test(`${method} ${path} refuses ${label} with 403`, async () => {
        const stub = makeStub();
        const { app } = makeApp({ key: key as Partial<ApiKeyData>, tenant, pairing: stub });
        const res = await app.request(path, { method });
        expect(res.status).toBe(403);
        expect(stub.start).not.toHaveBeenCalled();
        expect(stub.poll).not.toHaveBeenCalled();
        expect(stub.status).not.toHaveBeenCalled();
        expect(stub.unpair).not.toHaveBeenCalled();
      });
    }
  }

  for (const scopes of [['settings:write'], ['settings:*'], ['*']]) {
    test(`unlocked global admin with scopes ${JSON.stringify(scopes)} is allowed on all pairing routes`, async () => {
      const { app } = makeApp({ key: { scopes } });
      for (const [method, path] of ALL_ENDPOINTS) {
        const res = await app.request(path, { method });
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
      }
    });
  }

  test('all four routes are declared platform-admin and not tenant-addressable', () => {
    for (const [method, path] of ALL_ENDPOINTS) {
      const routeKey = `${method} ${path}`;
      expect(resolveRouteOwnership(routeKey)).toBe('platform-admin');
      expect(isTenantAddressableRoute(routeKey)).toBe(false);
    }
  });
});

describe('install pairing endpoints', () => {
  test('POST /api/v2/pairing/start returns snake_case device prompt fields only', async () => {
    const stub = makeStub({
      start: mock(
        async () =>
          ({
            ...DEFAULT_START,
            device_code: SECRET_DEVICE,
            deviceCode: SECRET_DEVICE,
            accessToken: SECRET_ACCESS,
            refreshToken: SECRET_REFRESH,
          }) as unknown as PairingStartResult,
      ),
    });
    const { app } = makeApp({ pairing: stub });

    const res = await app.request('/api/v2/pairing/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(SECRET_DEVICE);
    expect(text).not.toContain(SECRET_ACCESS);
    expect(text).not.toContain(SECRET_REFRESH);
    expect(JSON.parse(text)).toEqual({
      data: {
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://id.example.com/device',
        verification_uri_complete: 'https://id.example.com/device?user_code=ABCD-EFGH',
        expires_in: 600,
        interval: 5,
      },
    });
  });

  test('POST /api/v2/pairing/start and /poll reject invalid JSON and unexpected fields with 400', async () => {
    const { app } = makeApp();
    for (const path of ['/api/v2/pairing/start', '/api/v2/pairing/poll']) {
      const badJson = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-json',
      });
      expect(badJson.status).toBe(400);

      const extraField = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unexpected: true }),
      });
      expect(extraField.status).toBe(400);
    }
  });

  test('POST /api/v2/pairing/poll passes through PairingPollResult states without leaking secrets', async () => {
    const cases: PairingPollResult[] = [
      { status: 'unpaired' },
      { status: 'pending', interval: 5, retryAfterMs: 1200 },
      { status: 'slow_down', interval: 10 },
      { status: 'denied' },
      { status: 'expired' },
      {
        status: 'paired',
        accountName: 'Install Owner',
        grantId: 'grant-001',
        pairedAt: '2026-12-10T00:05:00.000Z',
      },
    ];

    for (const expected of cases) {
      const stub = makeStub({
        poll: mock(
          async () =>
            ({
              ...expected,
              accessToken: SECRET_ACCESS,
              refreshToken: SECRET_REFRESH,
              deviceCode: SECRET_DEVICE,
            }) as unknown as PairingPollResult,
        ),
      });
      const { app } = makeApp({ pairing: stub });
      const res = await app.request('/api/v2/pairing/poll', { method: 'POST' });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const text = await res.text();
      expect(text).not.toContain(SECRET_ACCESS);
      expect(text).not.toContain(SECRET_REFRESH);
      expect(text).not.toContain(SECRET_DEVICE);
      expect(JSON.parse(text)).toEqual({ data: expected });
    }
  });

  test('GET /api/v2/pairing passes through unpaired, pending, and paired PairingStatus without secrets', async () => {
    const statuses: PairingStatus[] = [
      {
        status: 'unpaired',
        issuerUrl: null,
        clientId: null,
        resource: null,
        accountName: null,
        grantId: null,
        pairedAt: null,
        lastRefreshAt: null,
        accessTokenExpiresAt: null,
        pending: null,
      },
      {
        status: 'pending',
        issuerUrl: 'https://id.example.com/api/auth',
        clientId: 'omni-device',
        resource: 'https://models.example.com',
        accountName: null,
        grantId: null,
        pairedAt: null,
        lastRefreshAt: null,
        accessTokenExpiresAt: null,
        pending: {
          userCode: 'WXYZ-1234',
          verificationUri: 'https://id.example.com/device',
          verificationUriComplete: 'https://id.example.com/device?user_code=WXYZ-1234',
          expiresAt: '2026-12-10T01:00:00.000Z',
          interval: 5,
        },
      },
      DEFAULT_STATUS_PAIRED,
    ];

    for (const expected of statuses) {
      const stub = makeStub({
        status: mock(
          async () =>
            ({
              ...expected,
              accessToken: SECRET_ACCESS,
              refreshToken: SECRET_REFRESH,
              deviceCode: SECRET_DEVICE,
            }) as unknown as PairingStatus,
        ),
      });
      const { app } = makeApp({ pairing: stub });
      const res = await app.request('/api/v2/pairing', { method: 'GET' });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const text = await res.text();
      expect(text).not.toContain(SECRET_ACCESS);
      expect(text).not.toContain(SECRET_REFRESH);
      expect(text).not.toContain(SECRET_DEVICE);
      expect(JSON.parse(text)).toEqual({ data: expected });
    }
  });

  test('DELETE /api/v2/pairing unpairs and returns { unpaired, revoked } without secrets', async () => {
    const stub = makeStub({
      unpair: mock(
        async () =>
          ({
            unpaired: true,
            revoked: false,
            refreshToken: SECRET_REFRESH,
          }) as unknown as PairingUnpairResult,
      ),
    });
    const { app } = makeApp({ pairing: stub });
    const res = await app.request('/api/v2/pairing', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(SECRET_REFRESH);
    expect(JSON.parse(text)).toEqual({ data: { unpaired: true, revoked: false } });
  });
});

describe('install pairing error handling', () => {
  test('PairingServiceError exposes its own secret-free message', async () => {
    const stub = makeStub({
      start: mock(async () => {
        throw makePairingServiceError(
          'Pairing issuer URL is not configured (set pairing.issuer_url or OMNI_PAIRING_ISSUER_URL)',
        );
      }),
      poll: mock(async () => {
        throw makePairingServiceError('Pairing device poll timed out');
      }),
      status: mock(async () => {
        throw makePairingServiceError('Pairing state update failed');
      }),
      unpair: mock(async () => {
        throw makePairingServiceError('OIDC discovery failed with HTTP 503');
      }),
    });
    const { app } = makeApp({ pairing: stub });

    const startRes = await app.request('/api/v2/pairing/start', { method: 'POST' });
    expect(startRes.status).toBe(400);
    expect(await startRes.json()).toEqual({
      error: {
        code: 'PAIRING_ERROR',
        message: 'Pairing issuer URL is not configured (set pairing.issuer_url or OMNI_PAIRING_ISSUER_URL)',
      },
    });

    const pollRes = await app.request('/api/v2/pairing/poll', { method: 'POST' });
    expect(pollRes.status).toBe(504);
    expect(await pollRes.json()).toEqual({
      error: { code: 'PAIRING_ERROR', message: 'Pairing device poll timed out' },
    });

    const statusRes = await app.request('/api/v2/pairing', { method: 'GET' });
    expect(statusRes.status).toBe(502);
    expect(await statusRes.json()).toEqual({
      error: { code: 'PAIRING_ERROR', message: 'Pairing state update failed' },
    });

    const unpairRes = await app.request('/api/v2/pairing', { method: 'DELETE' });
    expect(unpairRes.status).toBe(502);
    expect(await unpairRes.json()).toEqual({
      error: { code: 'PAIRING_ERROR', message: 'OIDC discovery failed with HTTP 503' },
    });
  });

  test('non-PairingServiceError maps to a fixed message and never leaks the raw error', async () => {
    const stub = makeStub({
      start: mock(async () => {
        throw new Error(SECRET_RAW_ERR);
      }),
      poll: mock(async () => {
        throw new Error(SECRET_RAW_ERR);
      }),
      status: mock(async () => {
        throw new Error(SECRET_RAW_ERR);
      }),
      unpair: mock(async () => {
        throw new Error(SECRET_RAW_ERR);
      }),
    });
    const { app } = makeApp({ pairing: stub });

    for (const [method, path] of ALL_ENDPOINTS) {
      const res = await app.request(path, { method });
      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const text = await res.text();
      expect(text).not.toContain(SECRET_RAW_ERR);
      expect(JSON.parse(text)).toEqual({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Install pairing operation failed',
        },
      });
    }
  });

  test('A1: exports PairingServiceError and uses instanceof rather than error.name matching', async () => {
    expect(PairingServiceError).toBeDefined();

    // A spoofed plain Error whose name is set to PairingServiceError must NOT be trusted.
    const spoofed = new Error(SECRET_RAW_ERR);
    spoofed.name = 'PairingServiceError';
    const stub = makeStub({
      status: mock(async () => {
        throw spoofed;
      }),
      start: mock(async () => {
        throw new PairingServiceError(
          'Pairing issuer URL is not configured (set pairing.issuer_url or OMNI_PAIRING_ISSUER_URL)',
        );
      }),
    });
    const { app } = makeApp({ pairing: stub });

    const spoofRes = await app.request('/api/v2/pairing', { method: 'GET' });
    expect(spoofRes.status).toBe(500);
    const spoofText = await spoofRes.text();
    expect(spoofText).not.toContain(SECRET_RAW_ERR);
    expect(JSON.parse(spoofText)).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Install pairing operation failed',
      },
    });

    const realRes = await app.request('/api/v2/pairing/start', { method: 'POST' });
    expect(realRes.status).toBe(400);
    expect(await realRes.json()).toEqual({
      error: {
        code: 'PAIRING_ERROR',
        message: 'Pairing issuer URL is not configured (set pairing.issuer_url or OMNI_PAIRING_ISSUER_URL)',
      },
    });
  });

  test('A2: OpenAPI pairing schema lists 500 INTERNAL_ERROR on all four routes and 400 PAIRING_ERROR on GET and DELETE /pairing', () => {
    const registry = new OpenAPIRegistry();
    registerPairingSchemas(registry);
    const generator = new OpenApiGeneratorV3(registry.definitions);
    const doc = generator.generateDocument({
      openapi: '3.0.0',
      info: { title: 'Test', version: '1.0.0' },
    });

    const getPairing = doc.paths['/pairing']?.get?.responses;
    const deletePairing = doc.paths['/pairing']?.delete?.responses;
    const postStart = doc.paths['/pairing/start']?.post?.responses;
    const postPoll = doc.paths['/pairing/poll']?.post?.responses;

    expect(getPairing?.['500']).toBeDefined();
    expect(deletePairing?.['500']).toBeDefined();
    expect(postStart?.['500']).toBeDefined();
    expect(postPoll?.['500']).toBeDefined();

    expect(getPairing?.['400']).toBeDefined();
    expect(deletePairing?.['400']).toBeDefined();
  });
});
