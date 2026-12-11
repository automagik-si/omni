import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureLogging, getLogBuffer, getLogConfig } from '@omni/core';
import type { Database } from '@omni/db';
import { installPairing, settingChangeHistory } from '@omni/db';
import { createMediaProcessingService } from '@omni/media-processing';
import { Param, type SQL } from 'drizzle-orm';
import { PairingService, PairingServiceError, resolveOpenAICompatibleMediaConfig } from '../pairing';
import { SettingsService } from '../settings';

const PAIRING_ENV_KEYS = [
  'OMNI_PAIRING_ISSUER_URL',
  'OMNI_PAIRING_CLIENT_ID',
  'OMNI_PAIRING_RESOURCE',
  'OPENAI_COMPATIBLE_BASE_URL',
  'OPENAI_COMPATIBLE_API_KEY',
  'OPENAI_COMPATIBLE_STT_MODEL',
  'OPENAI_COMPATIBLE_VISION_MODEL',
] as const;

let previousFetch: typeof globalThis.fetch | undefined;
let savedPairingEnv: Partial<Record<(typeof PAIRING_ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  // Guard against sibling suites that overwrite globalThis.fetch without restoring it.
  previousFetch = globalThis.fetch;
  globalThis.fetch = Bun.fetch;
  savedPairingEnv = {};
  for (const key of PAIRING_ENV_KEYS) {
    savedPairingEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  if (previousFetch) {
    globalThis.fetch = previousFetch;
    previousFetch = undefined;
  }
  for (const key of PAIRING_ENV_KEYS) {
    const prev = savedPairingEnv[key];
    if (prev === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prev;
    }
  }
  savedPairingEnv = {};
});

function boundStrings(condition: unknown): string[] {
  if (condition instanceof Param) return typeof condition.value === 'string' ? [condition.value] : [];
  if (Array.isArray(condition)) return condition.flatMap(boundStrings);
  const chunks = (condition as SQL | undefined)?.queryChunks;
  return Array.isArray(chunks) ? chunks.flatMap(boundStrings) : [];
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.fake-signature`;
}

type SettingsRow = Record<string, unknown> & { key: string };
type PairingRow = Record<string, unknown> & { id: string };

/**
 * In-memory fake DB supporting both `global_settings` and singleton `install_pairing`
 * with serialized `transaction()` execution and advisory-lock tracking.
 */
function makePairingTestDb(options?: {
  onPairingWrite?: (op: 'insert' | 'update', values: Record<string, unknown>) => void;
}) {
  const settingsRows: SettingsRow[] = [];
  let pairingRow: PairingRow | null = null;
  let nextSettingId = 1;
  let lockCount = 0;
  let txChain = Promise.resolve();

  const settingsByKey = (condition: unknown): SettingsRow[] =>
    settingsRows.filter((row) => boundStrings(condition).includes(row.key));

  const makeHandle = (): Record<string, unknown> => ({
    execute: async (query: unknown) => {
      const text = JSON.stringify(query);
      if (text.includes('pg_advisory_xact_lock')) {
        lockCount += 1;
      }
      return [];
    },
    transaction: async <T>(fn: (sp: unknown) => Promise<T>): Promise<T> => {
      const spSnapshot = pairingRow ? structuredClone(pairingRow) : null;
      try {
        return await fn(makeHandle());
      } catch (err) {
        // Simulate Postgres ROLLBACK TO SAVEPOINT without aborting the outer transaction
        pairingRow = spSnapshot;
        throw err;
      }
    },
    insert: (table: unknown) => ({
      values: (v: Record<string, unknown>) => {
        if (table === settingChangeHistory) return {};
        if (table === installPairing) {
          const insertRow = (): PairingRow => {
            const now = new Date();
            pairingRow = {
              id: 'default',
              status: 'unpaired',
              issuerUrl: null,
              clientId: null,
              resource: null,
              deviceAuthorizationEndpoint: null,
              tokenEndpoint: null,
              revocationEndpoint: null,
              deviceCode: null,
              userCode: null,
              verificationUri: null,
              verificationUriComplete: null,
              deviceExpiresAt: null,
              pollIntervalSeconds: null,
              lastPollAt: null,
              grantId: null,
              accountName: null,
              accessToken: null,
              accessTokenExpiresAt: null,
              refreshToken: null,
              pairedAt: null,
              lastRefreshAt: null,
              createdAt: now,
              updatedAt: now,
              ...v,
            };
            return pairingRow;
          };
          return {
            onConflictDoUpdate: (opts: { set: Record<string, unknown> }) => {
              options?.onPairingWrite?.('insert', opts.set);
              if (pairingRow) {
                const defined = Object.fromEntries(Object.entries(opts.set).filter(([, val]) => val !== undefined));
                Object.assign(pairingRow, defined);
              } else {
                insertRow();
              }
              return { returning: async () => (pairingRow ? [structuredClone(pairingRow)] : []) };
            },
            returning: async () => {
              options?.onPairingWrite?.('insert', v);
              return [structuredClone(insertRow())];
            },
          };
        }
        const row: SettingsRow = {
          id: `set-${nextSettingId++}`,
          isSecret: false,
          category: null,
          updatedAt: new Date(0),
          ...(v as SettingsRow),
        };
        settingsRows.push(row);
        return { returning: async () => [row] };
      },
    }),
    update: (table: unknown) => ({
      set: (v: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          if (table === installPairing) {
            options?.onPairingWrite?.('update', v);
            if (!pairingRow) return { returning: async () => [] };
            const defined = Object.fromEntries(Object.entries(v).filter(([, val]) => val !== undefined));
            Object.assign(pairingRow, defined);
            return { returning: async () => [structuredClone(pairingRow)] };
          }
          const changed = settingsByKey(condition);
          const defined = Object.fromEntries(Object.entries(v).filter(([, val]) => val !== undefined));
          for (const row of changed) Object.assign(row, defined);
          return { returning: async () => changed };
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (condition: unknown) => {
        if (table === installPairing) {
          const deleted = pairingRow ? [structuredClone(pairingRow)] : [];
          pairingRow = null;
          return { returning: async () => deleted };
        }
        const toDelete = settingsByKey(condition);
        for (const row of toDelete) {
          const idx = settingsRows.indexOf(row);
          if (idx >= 0) settingsRows.splice(idx, 1);
        }
        return { returning: async () => toDelete };
      },
    }),
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          if (table === installPairing) {
            const matching = pairingRow ? [structuredClone(pairingRow)] : [];
            return Object.assign(Promise.resolve(matching), { limit: async () => matching.slice(0, 1) });
          }
          const matching = settingsByKey(condition);
          return Object.assign(Promise.resolve(matching), { limit: async () => matching.slice(0, 1) });
        },
        $dynamic: () => ({
          where: (condition: unknown) => ({
            orderBy: async () =>
              settingsRows.filter((row) => boundStrings(condition).some((value) => row.category === value)),
          }),
          orderBy: async () => settingsRows,
        }),
      }),
    }),
  });

  const db = {
    ...makeHandle(),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      let release!: () => void;
      const prev = txChain;
      txChain = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      const snapshot = pairingRow ? structuredClone(pairingRow) : null;
      try {
        return await fn(makeHandle());
      } catch (err) {
        // Simulate Postgres ROLLBACK on thrown error
        pairingRow = snapshot;
        throw err;
      } finally {
        release();
      }
    },
  };

  return {
    db: db as unknown as Database,
    settingsRows,
    getPairingRow: () => (pairingRow ? structuredClone(pairingRow) : null),
    setPairingRow: (row: PairingRow | null) => {
      pairingRow = row ? structuredClone(row) : null;
    },
    getLockCount: () => lockCount,
    resetLockCount: () => {
      lockCount = 0;
    },
  };
}

interface MockAuthServerOptions {
  issuerPath?: string;
  discoveryIssuerOverride?: string;
  deviceEndpointOverride?: string;
  tokenEndpointOverride?: string;
  revocationEndpointOverride?: string;
  initialPollQueue?: Array<'authorization_pending' | 'slow_down' | 'access_denied' | 'expired_token' | 'approve'>;
  tokenExpiresIn?: number;
  refreshExpiresIn?: number;
  accountName?: string | null;
  refreshMode?: 'ok' | 'invalid_grant' | 'server_error' | 'timeout' | 'delay';
  refreshDelayMs?: number;
  revocationStatus?: number;
  refreshResponseOverride?: (ctx: {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    resource: string;
  }) => Record<string, unknown>;
}

function startMockAuthServer(initial: MockAuthServerOptions = {}) {
  const state = {
    issuerPath: initial.issuerPath ?? '/api/auth',
    discoveryIssuerOverride: initial.discoveryIssuerOverride,
    deviceEndpointOverride: initial.deviceEndpointOverride,
    tokenEndpointOverride: initial.tokenEndpointOverride,
    revocationEndpointOverride: initial.revocationEndpointOverride,
    pollQueue: [...(initial.initialPollQueue ?? ['approve'])],
    tokenExpiresIn: initial.tokenExpiresIn ?? 180,
    refreshExpiresIn: initial.refreshExpiresIn ?? 240,
    accountName: initial.accountName === undefined ? 'Demo Workspace' : initial.accountName,
    refreshMode: initial.refreshMode ?? 'ok',
    refreshDelayMs: initial.refreshDelayMs ?? 0,
    revocationStatus: initial.revocationStatus ?? 200,
    refreshResponseOverride: initial.refreshResponseOverride,
    activeRefreshToken: null as string | null,
    usedRefreshTokens: new Set<string>(),
    revokedGrant: false,
    tokenCounter: 0,
    requests: {
      discovery: 0,
      device: [] as Array<{ contentType: string | null; params: URLSearchParams; raw: string }>,
      poll: [] as Array<{ contentType: string | null; params: URLSearchParams; raw: string }>,
      refresh: [] as Array<{ contentType: string | null; params: URLSearchParams; raw: string }>,
      revoke: [] as Array<{ contentType: string | null; params: URLSearchParams; raw: string }>,
    },
  };

  function handleDevicePoll(params: URLSearchParams, contentType: string | null, raw: string): Response {
    state.requests.poll.push({ contentType, params, raw });
    const next = state.pollQueue.shift() ?? 'authorization_pending';
    if (next !== 'approve') {
      return Response.json({ error: next }, { status: 400 });
    }
    state.tokenCounter += 1;
    const accessToken = `at-initial-${state.tokenCounter}`;
    const refreshToken = `rt-${state.tokenCounter}`;
    state.activeRefreshToken = refreshToken;
    state.revokedGrant = false;
    return Response.json({
      access_token: accessToken,
      refresh_token: refreshToken,
      id_token: state.accountName
        ? makeFakeJwt({ sub: 'user-1', name: state.accountName })
        : makeFakeJwt({ sub: 'user-1' }),
      expires_in: state.tokenExpiresIn,
      grant_id: 'grant-001',
    });
  }

  async function handleRefreshToken(
    params: URLSearchParams,
    contentType: string | null,
    raw: string,
  ): Promise<Response> {
    state.requests.refresh.push({ contentType, params, raw });

    // RFC 8707: sending resource more than once is invalid_target
    const resources = params.getAll('resource');
    if (resources.length !== 1 || !resources[0]) {
      return Response.json({ error: 'invalid_target' }, { status: 400 });
    }
    if (state.refreshMode === 'timeout') {
      await Bun.sleep(500);
      return Response.json({ error: 'too_slow' }, { status: 504 });
    }
    if (state.refreshMode === 'server_error') return Response.json({ error: 'server_error' }, { status: 503 });
    if (state.refreshMode === 'invalid_grant') return Response.json({ error: 'invalid_grant' }, { status: 400 });
    if (state.refreshDelayMs > 0) await Bun.sleep(state.refreshDelayMs);

    const incomingRt = params.get('refresh_token') ?? '';
    // Zero reuse grace: sending an already-used token revokes the entire grant
    if (state.usedRefreshTokens.has(incomingRt) || state.revokedGrant || incomingRt !== state.activeRefreshToken) {
      state.revokedGrant = true;
      state.activeRefreshToken = null;
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }

    state.usedRefreshTokens.add(incomingRt);
    state.tokenCounter += 1;
    const nextAccess = `at-refreshed-${state.tokenCounter}`;
    const nextRefresh = `rt-${state.tokenCounter}`;
    state.activeRefreshToken = nextRefresh;

    if (state.refreshResponseOverride) {
      return Response.json(
        state.refreshResponseOverride({
          accessToken: nextAccess,
          refreshToken: nextRefresh,
          expiresIn: state.refreshExpiresIn,
          resource: resources[0],
        }),
      );
    }

    return Response.json({
      access_token: nextAccess,
      refresh_token: nextRefresh,
      expires_in: state.refreshExpiresIn,
      grant_id: 'grant-001',
    });
  }

  async function handleTokenEndpoint(req: Request): Promise<Response> {
    const raw = await req.text();
    const params = new URLSearchParams(raw);
    const contentType = req.headers.get('content-type');
    const grantType = params.get('grant_type');
    if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
      return handleDevicePoll(params, contentType, raw);
    }
    if (grantType === 'refresh_token') {
      return handleRefreshToken(params, contentType, raw);
    }
    return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
  }

  async function handleRevoke(req: Request): Promise<Response> {
    const raw = await req.text();
    const params = new URLSearchParams(raw);
    state.requests.revoke.push({ contentType: req.headers.get('content-type'), params, raw });
    if (state.revocationStatus >= 400) {
      return Response.json({ error: 'server_error' }, { status: state.revocationStatus });
    }
    state.revokedGrant = true;
    state.activeRefreshToken = null;
    return new Response(null, { status: 200 });
  }

  const server = Bun.serve({
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      const baseIssuer = `${url.origin}${state.issuerPath}`;

      if (req.method === 'GET' && url.pathname === `${state.issuerPath}/.well-known/openid-configuration`) {
        state.requests.discovery += 1;
        return Response.json({
          issuer: state.discoveryIssuerOverride ?? baseIssuer,
          device_authorization_endpoint: state.deviceEndpointOverride ?? `${baseIssuer}/oauth2/device/code`,
          token_endpoint: state.tokenEndpointOverride ?? `${baseIssuer}/oauth2/token`,
          revocation_endpoint: state.revocationEndpointOverride ?? `${baseIssuer}/oauth2/revoke`,
        });
      }

      if (req.method === 'POST' && url.pathname === `${state.issuerPath}/oauth2/device/code`) {
        const raw = await req.text();
        state.requests.device.push({
          contentType: req.headers.get('content-type'),
          params: new URLSearchParams(raw),
          raw,
        });
        return Response.json({
          device_code: 'dev-secret-code-123',
          user_code: 'ABCD-EFGH',
          verification_uri: `${baseIssuer}/device`,
          verification_uri_complete: `${baseIssuer}/device?user_code=ABCD-EFGH`,
          expires_in: 600,
          interval: 5,
        });
      }

      if (req.method === 'POST' && url.pathname === `${state.issuerPath}/oauth2/token`) {
        return handleTokenEndpoint(req);
      }

      if (req.method === 'POST' && url.pathname === `${state.issuerPath}/oauth2/revoke`) {
        return handleRevoke(req);
      }

      return new Response('Not found', { status: 404 });
    },
  });

  return {
    server,
    state,
    issuerUrl: `${server.url.origin}${state.issuerPath}`,
    stop: () => server.stop(true),
  };
}

describe('Pairing settings registration', () => {
  test('seeds pairing.issuer_url, pairing.client_id, and pairing.resource with env fallbacks', async () => {
    const { db, settingsRows } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();

    for (const key of ['pairing.issuer_url', 'pairing.client_id', 'pairing.resource']) {
      const row = settingsRows.find((r) => r.key === key);
      expect(row).toBeDefined();
      expect(row?.isSecret).toBe(false);
      expect(row?.valueType).toBe('string');
      expect(row?.value).toBeNull();
    }

    // Default client id when both DB and env are unset
    expect(await settings.getString('pairing.client_id', 'OMNI_PAIRING_CLIENT_ID', 'omni-device')).toBe('omni-device');

    // Env fallbacks remain reachable
    process.env.OMNI_PAIRING_ISSUER_URL = 'https://id.example.com/api/auth';
    process.env.OMNI_PAIRING_CLIENT_ID = 'custom-device';
    process.env.OMNI_PAIRING_RESOURCE = 'https://gateway.example.com';

    expect(await settings.getString('pairing.issuer_url', 'OMNI_PAIRING_ISSUER_URL')).toBe(
      'https://id.example.com/api/auth',
    );
    expect(await settings.getString('pairing.client_id', 'OMNI_PAIRING_CLIENT_ID', 'omni-device')).toBe(
      'custom-device',
    );
    expect(await settings.getString('pairing.resource', 'OMNI_PAIRING_RESOURCE')).toBe('https://gateway.example.com');
  });
});

describe('PairingService', () => {
  test('discovers OIDC metadata for an issuer carrying a path and refuses issuer or origin mismatches', async () => {
    const auth = startMockAuthServer({ issuerPath: '/api/auth' });
    const { db } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    const service = new PairingService(db, settings);

    try {
      const metadata = await service.discover();
      expect(metadata.issuer).toBe(auth.issuerUrl);
      expect(metadata.deviceAuthorizationEndpoint).toBe(`${auth.issuerUrl}/oauth2/device/code`);
      expect(metadata.tokenEndpoint).toBe(`${auth.issuerUrl}/oauth2/token`);
      expect(metadata.revocationEndpoint).toBe(`${auth.issuerUrl}/oauth2/revoke`);

      // Refuses when discovery issuer differs from setting
      auth.state.discoveryIssuerOverride = `${auth.server.url.origin}/other/path`;
      await expect(service.discover()).rejects.toThrow(/issuer/i);

      // Refuses when an endpoint is on a different origin
      auth.state.discoveryIssuerOverride = undefined;
      auth.state.tokenEndpointOverride = 'https://evil.example.com/oauth2/token';
      await expect(service.discover()).rejects.toThrow(/origin/i);
    } finally {
      auth.stop();
    }
  });

  test('starts device pairing using origin of openai_compatible.base_url when pairing.resource is unset', async () => {
    const auth = startMockAuthServer();
    const { db } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('openai_compatible.base_url', 'https://gateway.example.com/v1/media');
    const service = new PairingService(db, settings);

    try {
      const started = await service.start();
      expect(started.userCode).toBe('ABCD-EFGH');
      expect(started.verificationUri).toBe(`${auth.issuerUrl}/device`);
      expect(started.verificationUriComplete).toBe(`${auth.issuerUrl}/device?user_code=ABCD-EFGH`);
      expect(started.interval).toBe(5);
      expect(started.expiresIn).toBe(600);
      expect((started as unknown as Record<string, unknown>).deviceCode).toBeUndefined();

      expect(auth.state.requests.device).toHaveLength(1);
      const req = auth.state.requests.device[0];
      expect(req?.contentType).toContain('application/x-www-form-urlencoded');
      expect(req?.params.get('client_id')).toBe('omni-device');
      expect(req?.params.get('scope')).toBe('openid profile offline_access');
      expect(req?.params.get('resource')).toBe('https://gateway.example.com');

      const status = await service.status();
      expect(status.status).toBe('pending');
      expect(status.pending?.userCode).toBe('ABCD-EFGH');
      expect(JSON.stringify(status)).not.toContain('dev-secret-code-123');
    } finally {
      auth.stop();
    }
  });

  test('handles authorization_pending, interval throttle, slow_down (+5s), and approval with id_token name', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['authorization_pending', 'slow_down', 'approve'],
      tokenExpiresIn: 120,
      accountName: 'Acme Support',
    });
    const { db, getPairingRow } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('pairing.resource', 'https://gateway.example.com');

    let nowMs = 1_700_000_000_000;
    const service = new PairingService(db, settings, { now: () => nowMs });

    try {
      await service.start();

      // 1. authorization_pending
      const r1 = await service.poll();
      expect(r1.status).toBe('pending');
      expect(auth.state.requests.poll).toHaveLength(1);
      // Poll must NOT send `resource`
      expect(auth.state.requests.poll[0]?.params.get('resource')).toBeNull();
      expect(auth.state.requests.poll[0]?.params.get('grant_type')).toBe(
        'urn:ietf:params:oauth:grant-type:device_code',
      );
      expect(auth.state.requests.poll[0]?.params.get('client_id')).toBe('omni-device');

      // Polling again before interval elapses must NOT hit the server
      nowMs += 2_000;
      const throttled = await service.poll();
      expect(throttled.status).toBe('pending');
      expect(auth.state.requests.poll).toHaveLength(1);

      // 2. slow_down adds 5s to interval (5 -> 10)
      nowMs += 4_000; // total 6s > 5s
      const r2 = await service.poll();
      expect(r2.status).toBe('slow_down');
      expect(r2.interval).toBe(10);
      expect(auth.state.requests.poll).toHaveLength(2);

      // 7s later is still inside the new 10s interval -> throttled
      nowMs += 7_000;
      const throttledAfterSlowDown = await service.poll();
      expect(throttledAfterSlowDown.status).toBe('pending');
      expect(auth.state.requests.poll).toHaveLength(2);

      // 3. approve
      nowMs += 4_000; // total 11s > 10s
      const r3 = await service.poll();
      expect(r3.status).toBe('paired');
      expect(r3.accountName).toBe('Acme Support');
      expect(r3.grantId).toBe('grant-001');
      expect(auth.state.requests.poll).toHaveLength(3);

      // Expiry comes from expires_in (120s), not a hardcoded 300s
      const row = getPairingRow();
      expect(row?.status).toBe('paired');
      expect((row?.accessTokenExpiresAt as Date).getTime()).toBe(nowMs + 120_000);

      // Status reports paired with display name and zero secrets
      const status = await service.status();
      expect(status.status).toBe('paired');
      expect(status.accountName).toBe('Acme Support');
      expect(status.grantId).toBe('grant-001');
      expect(JSON.stringify(status)).not.toContain('at-initial-');
      expect(JSON.stringify(status)).not.toContain('rt-1');
    } finally {
      auth.stop();
    }
  });

  test('handles access_denied and expired_token by clearing pending state to unpaired', async () => {
    for (const outcome of ['access_denied', 'expired_token'] as const) {
      const auth = startMockAuthServer({ initialPollQueue: [outcome] });
      const { db } = makePairingTestDb();
      const settings = new SettingsService(db);
      await settings.seedDefaults();
      await settings.setValue('pairing.issuer_url', auth.issuerUrl);
      await settings.setValue('pairing.resource', 'https://gateway.example.com');
      const service = new PairingService(db, settings);

      try {
        await service.start();
        const res = await service.poll();
        expect(res.status).toBe(outcome === 'access_denied' ? 'denied' : 'expired');
        const status = await service.status();
        expect(status.status).toBe('unpaired');
      } finally {
        auth.stop();
      }
    }
  });

  test('serves valid cached token without lock, rotates refresh token without reuse, and sends resource once', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 100,
      refreshExpiresIn: 90,
    });
    const { db, getLockCount, resetLockCount } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('pairing.resource', 'https://gateway.example.com');

    let nowMs = 1_700_000_000_000;
    const service = new PairingService(db, settings, { now: () => nowMs });

    try {
      await service.start();
      await service.poll();

      // Within process, token with >30s left is served from memory without DB lock
      resetLockCount();
      const t1 = await service.getAccessToken();
      expect(t1).toBe('at-initial-1');
      expect(getLockCount()).toBe(0);
      expect(auth.state.requests.refresh).toHaveLength(0);

      // Advance to 25s before expiry (<=30s leeway) -> triggers refresh rotation
      nowMs += 75_000;
      const t2 = await service.getAccessToken();
      expect(t2).toBe('at-refreshed-2');
      expect(auth.state.requests.refresh).toHaveLength(1);
      expect(auth.state.requests.refresh[0]?.params.getAll('resource')).toEqual(['https://gateway.example.com']);
      expect(auth.state.requests.refresh[0]?.params.get('refresh_token')).toBe('rt-1');

      // Advance to 25s before second token's expiry (90s lifetime -> +65s) -> sends rt-2, never rt-1 again
      nowMs += 65_000;
      const t3 = await service.getAccessToken();
      expect(t3).toBe('at-refreshed-3');
      expect(auth.state.requests.refresh).toHaveLength(2);
      expect(auth.state.requests.refresh[1]?.params.get('refresh_token')).toBe('rt-2');
      expect(auth.state.revokedGrant).toBe(false);
    } finally {
      auth.stop();
    }
  });

  test('marks unpaired only on invalid_grant; keeps pairing on timeout, 5xx, and network errors', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 60,
    });
    const { db } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('pairing.resource', 'https://gateway.example.com');

    let nowMs = 1_700_000_000_000;
    const service = new PairingService(db, settings, { now: () => nowMs, requestTimeoutMs: 120 });

    try {
      await service.start();
      await service.poll();

      // Expire the access token so refresh is needed
      nowMs += 40_000;

      // 1. 5xx keeps pairing intact and fails only the call
      auth.state.refreshMode = 'server_error';
      await expect(service.getAccessToken()).rejects.toThrow(/503/);
      expect((await service.status()).status).toBe('paired');

      // 2. Timeout keeps pairing intact and fails only the call
      auth.state.refreshMode = 'timeout';
      await expect(service.getAccessToken()).rejects.toThrow(/timed out|abort|timeout/i);
      expect((await service.status()).status).toBe('paired');

      // 3. invalid_grant marks pairing unpaired and returns null
      auth.state.refreshMode = 'invalid_grant';
      const tokenAfterRevoke = await service.getAccessToken();
      expect(tokenAfterRevoke).toBeNull();
      expect((await service.status()).status).toBe('unpaired');
    } finally {
      auth.stop();
    }

    // 4. Network error (unreachable server) keeps pairing intact
    const authNet = startMockAuthServer({ initialPollQueue: ['approve'], tokenExpiresIn: 60 });
    const netDb = makePairingTestDb();
    const netSettings = new SettingsService(netDb.db);
    await netSettings.seedDefaults();
    await netSettings.setValue('pairing.issuer_url', authNet.issuerUrl);
    await netSettings.setValue('pairing.resource', 'https://gateway.example.com');
    let netNow = 1_700_000_000_000;
    const netService = new PairingService(netDb.db, netSettings, { now: () => netNow, requestTimeoutMs: 500 });
    await netService.start();
    await netService.poll();
    authNet.stop();
    netNow += 40_000;
    await expect(netService.getAccessToken()).rejects.toThrow(/network error/i);
    expect((await netService.status()).status).toBe('paired');
  });

  test('deduplicates concurrent in-process callers into a single refresh call', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 60,
      refreshDelayMs: 60,
    });
    const { db } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('pairing.resource', 'https://gateway.example.com');

    let nowMs = 1_700_000_000_000;
    const service = new PairingService(db, settings, { now: () => nowMs });

    try {
      await service.start();
      await service.poll();
      nowMs += 45_000;

      const results = await Promise.all([
        service.getAccessToken(),
        service.getAccessToken(),
        service.getAccessToken(),
        service.getAccessToken(),
      ]);

      expect(results).toEqual(['at-refreshed-2', 'at-refreshed-2', 'at-refreshed-2', 'at-refreshed-2']);
      expect(auth.state.requests.refresh).toHaveLength(1);
      expect(auth.state.revokedGrant).toBe(false);
    } finally {
      auth.stop();
    }
  });

  test('unpair clears state and revokes once best-effort, even when revocation fails', async () => {
    // 1. Revocation succeeds
    {
      const auth = startMockAuthServer({ initialPollQueue: ['approve'], revocationStatus: 200 });
      const { db, getPairingRow } = makePairingTestDb();
      const settings = new SettingsService(db);
      await settings.seedDefaults();
      await settings.setValue('pairing.issuer_url', auth.issuerUrl);
      await settings.setValue('pairing.resource', 'https://gateway.example.com');
      const service = new PairingService(db, settings);

      try {
        await service.start();
        await service.poll();
        expect(await service.getAccessToken()).toBe('at-initial-1');

        const result = await service.unpair();
        expect(result.unpaired).toBe(true);
        expect(result.revoked).toBe(true);
        expect(getPairingRow()).toBeNull();
        expect((await service.status()).status).toBe('unpaired');
        expect(await service.getAccessToken()).toBeNull();

        expect(auth.state.requests.revoke).toHaveLength(1);
        expect(auth.state.requests.revoke[0]?.params.get('token')).toBe('rt-1');
        expect(auth.state.requests.revoke[0]?.params.get('client_id')).toBe('omni-device');
      } finally {
        auth.stop();
      }
    }

    // 2. Revocation fails (500) — still unpairs locally
    {
      const auth = startMockAuthServer({ initialPollQueue: ['approve'], revocationStatus: 500 });
      const { db, getPairingRow } = makePairingTestDb();
      const settings = new SettingsService(db);
      await settings.seedDefaults();
      await settings.setValue('pairing.issuer_url', auth.issuerUrl);
      await settings.setValue('pairing.resource', 'https://gateway.example.com');
      const service = new PairingService(db, settings);

      try {
        await service.start();
        await service.poll();

        const result = await service.unpair();
        expect(result.unpaired).toBe(true);
        expect(result.revoked).toBe(false);
        expect(getPairingRow()).toBeNull();
        expect((await service.status()).status).toBe('unpaired');
        expect(await service.getAccessToken()).toBeNull();
        expect(auth.state.requests.revoke).toHaveLength(1);
      } finally {
        auth.stop();
      }
    }
  });

  test('resolveOpenAICompatibleMediaConfig prefers static key over pairing bearer and falls back to pairing when unset', async () => {
    const auth = startMockAuthServer({ initialPollQueue: ['approve'] });
    const { db } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('openai_compatible.base_url', 'https://gateway.example.com/v1');
    await settings.setValue('stt.openai_compatible.model', 'stt-1');
    await settings.setValue('media.openai_compatible.vision_model', 'vision-1');
    const pairing = new PairingService(db, settings);

    try {
      // Unpaired, no static key -> undefined apiKey
      const unpairedCfg = await resolveOpenAICompatibleMediaConfig(settings, pairing, 'audio');
      expect(unpairedCfg.apiKey).toBeUndefined();
      expect(unpairedCfg.baseUrl).toBe('https://gateway.example.com/v1');

      // Pair the install -> bearer returned
      await pairing.start();
      await pairing.poll();
      const pairedCfg = await resolveOpenAICompatibleMediaConfig(settings, pairing, 'audio');
      expect(pairedCfg.apiKey).toBe('at-initial-1');

      // Static key wins over pairing
      await settings.setValue('openai_compatible.api_key', 'static-admin-key');
      const staticCfg = await resolveOpenAICompatibleMediaConfig(settings, pairing, 'image');
      expect(staticCfg.apiKey).toBe('static-admin-key');

      // Clearing static key returns to pairing bearer
      await settings.setValue('openai_compatible.api_key', '');
      const backToPaired = await resolveOpenAICompatibleMediaConfig(settings, pairing, 'image');
      expect(backToPaired.apiKey).toBe('at-initial-1');

      // Unpairing returns apiKey to undefined immediately
      await pairing.unpair();
      const afterUnpair = await resolveOpenAICompatibleMediaConfig(settings, pairing, 'image');
      expect(afterUnpair.apiKey).toBeUndefined();
    } finally {
      auth.stop();
    }
  });

  test('sanitizes database write errors so tokens never appear in thrown errors, logs, or media failure results', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 60,
      refreshExpiresIn: 120,
    });
    let failNextUpdate = false;
    const { db } = makePairingTestDb({
      onPairingWrite: (op, values) => {
        if (op === 'update' && failNextUpdate) {
          const cause = Object.assign(new Error('value too long for type character varying(255)'), {
            code: '22001',
          });
          const err = new Error(
            `Failed query: update "install_pairing" set "access_token" = $1, "refresh_token" = $2\nparams: ${String(values.accessToken)},${String(values.refreshToken)}`,
            { cause },
          );
          err.name = 'DrizzleQueryError';
          throw err;
        }
      },
    });
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('openai_compatible.base_url', 'https://gateway.example.com/v1');
    await settings.setValue('stt.openai_compatible.model', 'stt-1');

    let nowMs = 1_700_000_000_000;
    const pairing = new PairingService(db, settings, { now: () => nowMs });
    const dir = await mkdtemp(join(tmpdir(), 'omni-pairing-f1-'));
    const audioPath = join(dir, 'voice.mp3');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));

    const capturedOutput: string[] = [];
    const capturedEntries: string[] = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    const prevLogLevel = getLogConfig().level;
    const captureWrite = (chunk: string | Uint8Array): boolean => {
      capturedOutput.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    };
    const unsubscribeLogs = getLogBuffer().subscribe((entry) => {
      capturedEntries.push(JSON.stringify(entry));
    });

    try {
      await pairing.start();
      await pairing.poll();

      // Advance past leeway so the next getAccessToken() triggers a refresh + DB update
      nowMs += 45_000;
      failNextUpdate = true;

      configureLogging({ level: 'info' });
      process.stdout.write = captureWrite as typeof process.stdout.write;
      process.stderr.write = captureWrite as typeof process.stderr.write;

      let thrownError: unknown;
      try {
        await pairing.getAccessToken();
      } catch (err) {
        thrownError = err;
      }

      expect(thrownError).toBeInstanceOf(Error);
      const thrownMsg = (thrownError as Error).message;
      expect(thrownMsg).toBe('Pairing state update failed');
      expect(thrownMsg).not.toContain('at-refreshed-');
      expect(thrownMsg).not.toContain('rt-2');

      // Also verify the media processing error path never leaks tokens into ProcessingResult.errorMessage
      // Reset mock auth state so the second refresh attempt issues fresh tokens and hits the failing DB update
      auth.state.activeRefreshToken = 'rt-1';
      auth.state.usedRefreshTokens.clear();
      auth.state.revokedGrant = false;

      const mediaService = createMediaProcessingService({
        defaultLanguage: 'en',
        resolveAudioProvider: async () => 'openai-compatible',
        resolveOpenAICompatible: (capability) => resolveOpenAICompatibleMediaConfig(settings, pairing, capability),
      });

      const mediaResult = await mediaService.process(audioPath, 'audio/mpeg');
      expect(mediaResult.success).toBe(false);
      expect(mediaResult.errorMessage).toBe('Pairing state update failed');
      expect(mediaResult.errorMessage).not.toContain('at-refreshed-');
      expect(mediaResult.errorMessage).not.toContain('rt-3');

      const combinedLogs = [...capturedOutput, ...capturedEntries].join('\n');
      expect(combinedLogs).not.toContain('at-refreshed-');
      expect(combinedLogs).not.toContain('rt-2');
      expect(combinedLogs).not.toContain('rt-3');
      expect(combinedLogs).toContain('DrizzleQueryError');
      expect(combinedLogs).toContain('22001');
    } finally {
      unsubscribeLogs();
      configureLogging({ level: prevLogLevel });
      process.stdout.write = origStdoutWrite;
      process.stderr.write = origStderrWrite;
      auth.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('persists rotated refresh tokens when optional refresh fields are null, absent, or malformed, and accepts numeric-string expires_in', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 60,
      refreshExpiresIn: 120,
      accountName: 'Acme Support',
      refreshResponseOverride: ({ accessToken, refreshToken }) => ({
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: '120',
        grant_id: null,
        // id_token intentionally omitted
      }),
    });
    const { db, getPairingRow } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('pairing.resource', 'https://gateway.example.com');

    let nowMs = 1_700_000_000_000;
    const service = new PairingService(db, settings, { now: () => nowMs });

    try {
      await service.start();
      await service.poll();
      expect(getPairingRow()?.grantId).toBe('grant-001');
      expect(getPairingRow()?.accountName).toBe('Acme Support');

      // First refresh returns grant_id: null, no id_token, expires_in: "120"
      nowMs += 45_000;
      const t1 = await service.getAccessToken();
      expect(t1).toBe('at-refreshed-2');

      const rowAfterFirst = getPairingRow();
      expect(rowAfterFirst?.refreshToken).toBe('rt-2');
      expect(rowAfterFirst?.grantId).toBe('grant-001');
      expect(rowAfterFirst?.accountName).toBe('Acme Support');
      expect((rowAfterFirst?.accessTokenExpiresAt as Date).getTime()).toBe(nowMs + 120_000);

      // Second refresh returns malformed non-string optional fields; must send rt-2 (the rotated token)
      auth.state.refreshResponseOverride = ({ accessToken, refreshToken }) => ({
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: 90,
        grant_id: 99999,
        id_token: { malformed: true },
      });

      nowMs += 100_000;
      const t2 = await service.getAccessToken();
      expect(t2).toBe('at-refreshed-3');
      expect(auth.state.requests.refresh).toHaveLength(2);
      expect(auth.state.requests.refresh[1]?.params.get('refresh_token')).toBe('rt-2');
      expect(auth.state.revokedGrant).toBe(false);
      expect(getPairingRow()?.refreshToken).toBe('rt-3');
      expect(getPairingRow()?.grantId).toBe('grant-001');
    } finally {
      auth.stop();
    }
  });

  test('retries a failed refresh UPDATE inside the locked transaction and never replays the used refresh token', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 60,
      refreshExpiresIn: 120,
    });
    let failUpdatesRemaining = 0;
    const { db, getPairingRow, getLockCount, resetLockCount } = makePairingTestDb({
      onPairingWrite: (op) => {
        if (op === 'update' && failUpdatesRemaining > 0) {
          failUpdatesRemaining -= 1;
          const err = Object.assign(new Error('transient serialization failure'), { code: '40001' });
          err.name = 'PostgresError';
          throw err;
        }
      },
    });
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('pairing.resource', 'https://gateway.example.com');

    let nowMs = 1_700_000_000_000;
    const service = new PairingService(db, settings, { now: () => nowMs });

    try {
      await service.start();
      await service.poll();

      nowMs += 45_000;
      resetLockCount();
      failUpdatesRemaining = 1;

      const t1 = await service.getAccessToken();
      expect(t1).toBe('at-refreshed-2');
      expect(failUpdatesRemaining).toBe(0);
      expect(getLockCount()).toBe(1);
      expect(getPairingRow()?.refreshToken).toBe('rt-2');
      expect(auth.state.requests.refresh).toHaveLength(1);
      expect(auth.state.revokedGrant).toBe(false);

      // Next refresh sends the rotated token rt-2, never the consumed rt-1
      nowMs += 100_000;
      const t2 = await service.getAccessToken();
      expect(t2).toBe('at-refreshed-3');
      expect(auth.state.requests.refresh).toHaveLength(2);
      expect(auth.state.requests.refresh[1]?.params.get('refresh_token')).toBe('rt-2');
      expect(getPairingRow()?.refreshToken).toBe('rt-3');
      expect(auth.state.revokedGrant).toBe(false);
    } finally {
      auth.stop();
    }
  });

  test('retains rotated credentials in memory when every save fails, sends no replay, and saves them once DB recovers', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 60,
      refreshExpiresIn: 120,
    });
    let blockUpdates = false;
    const { db, getPairingRow } = makePairingTestDb({
      onPairingWrite: (op, values) => {
        if (op === 'update' && blockUpdates) {
          const err = Object.assign(
            new Error(`Failed query params: ${String(values.accessToken)},${String(values.refreshToken)}`),
            { code: '57P03' },
          );
          err.name = 'DrizzleQueryError';
          throw err;
        }
      },
    });
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('pairing.resource', 'https://gateway.example.com');

    let nowMs = 1_700_000_000_000;
    const service = new PairingService(db, settings, { now: () => nowMs });

    try {
      await service.start();
      await service.poll();

      nowMs += 45_000;
      blockUpdates = true;

      // First call consumes rt-1 -> gets rt-2, but all DB save retries fail
      await expect(service.getAccessToken()).rejects.toThrow('Pairing state update failed');
      expect(auth.state.requests.refresh).toHaveLength(1);
      expect(getPairingRow()?.refreshToken).toBe('rt-1');
      expect(auth.state.revokedGrant).toBe(false);

      // Second call while DB is still failing must NOT replay rt-1 to the auth server
      await expect(service.getAccessToken()).rejects.toThrow('Pairing state update failed');
      expect(auth.state.requests.refresh).toHaveLength(1);
      expect(auth.state.revokedGrant).toBe(false);

      // Once DB recovers while rotated access token is still fresh: saves rt-2 first and returns at-refreshed-2
      blockUpdates = false;
      const recovered = await service.getAccessToken();
      expect(recovered).toBe('at-refreshed-2');
      expect(getPairingRow()?.refreshToken).toBe('rt-2');
      expect(auth.state.requests.refresh).toHaveLength(1);

      // Even if a subsequent rotation fails to save AND expires before DB recovers, it saves rt-3 then uses rt-3
      nowMs += 100_000;
      blockUpdates = true;
      await expect(service.getAccessToken()).rejects.toThrow('Pairing state update failed');
      expect(auth.state.requests.refresh).toHaveLength(2);
      expect(auth.state.requests.refresh[1]?.params.get('refresh_token')).toBe('rt-2');

      // Advance past at-refreshed-3 expiry, then recover DB
      nowMs += 130_000;
      blockUpdates = false;
      const afterExpiredRecovery = await service.getAccessToken();
      expect(afterExpiredRecovery).toBe('at-refreshed-4');
      expect(auth.state.requests.refresh).toHaveLength(3);
      expect(auth.state.requests.refresh[2]?.params.get('refresh_token')).toBe('rt-3');
      expect(getPairingRow()?.refreshToken).toBe('rt-4');
      expect(auth.state.revokedGrant).toBe(false);
    } finally {
      auth.stop();
    }
  });

  test('does not share an in-flight refresh across different resources; each caller gets a token for its own resource', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 60,
      refreshExpiresIn: 120,
      refreshDelayMs: 60,
      refreshResponseOverride: ({ refreshToken, expiresIn, resource }) => ({
        access_token: `at-for:${resource}`,
        refresh_token: refreshToken,
        expires_in: expiresIn,
        grant_id: 'grant-001',
      }),
    });
    const { db } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('pairing.resource', 'https://alpha.example.com');

    let nowMs = 1_700_000_000_000;
    const service = new PairingService(db, settings, { now: () => nowMs });

    try {
      await service.start();
      await service.poll();
      nowMs += 45_000;

      const [tokenAlpha, tokenBeta] = await Promise.all([
        service.getAccessToken({ resource: 'https://alpha.example.com' }),
        service.getAccessToken({ resource: 'https://beta.example.com' }),
      ]);

      expect(tokenAlpha).toBe('at-for:https://alpha.example.com');
      expect(tokenBeta).toBe('at-for:https://beta.example.com');
      expect(auth.state.requests.refresh).toHaveLength(2);
      expect(auth.state.requests.refresh.map((r) => r.params.get('resource'))).toEqual([
        'https://alpha.example.com',
        'https://beta.example.com',
      ]);
      expect(auth.state.requests.refresh[1]?.params.get('refresh_token')).toBe('rt-2');
      expect(auth.state.revokedGrant).toBe(false);
    } finally {
      auth.stop();
    }
  });

  test('resolveOpenAICompatibleMediaConfig derives resource from the captured base URL and honors explicit pairing.resource', async () => {
    const prevApiKey = process.env.OPENAI_COMPATIBLE_API_KEY;
    const prevResource = process.env.OMNI_PAIRING_RESOURCE;
    Reflect.deleteProperty(process.env, 'OPENAI_COMPATIBLE_API_KEY');
    Reflect.deleteProperty(process.env, 'OMNI_PAIRING_RESOURCE');

    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 60,
      refreshExpiresIn: 120,
      refreshResponseOverride: ({ refreshToken, expiresIn, resource }) => ({
        access_token: `at-for:${resource}`,
        refresh_token: refreshToken,
        expires_in: expiresIn,
        grant_id: 'grant-001',
      }),
    });
    const { db } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('openai_compatible.base_url', 'https://host-a.example.com/v1');
    await settings.setValue('stt.openai_compatible.model', 'stt-1');

    let nowMs = 1_700_000_000_000;
    const pairing = new PairingService(db, settings, { now: () => nowMs });

    try {
      await pairing.start();
      await pairing.poll();
      nowMs += 45_000;

      // Simulate openai_compatible.base_url changing immediately after the media resolver reads it
      let baseUrlReads = 0;
      const racingSettings = {
        getSecret: (key: string, envFallback?: string) => settings.getSecret(key, envFallback),
        getString: async (key: string, envFallback?: string, defaultValue?: string) => {
          if (key === 'openai_compatible.base_url') {
            baseUrlReads += 1;
            const value = baseUrlReads === 1 ? 'https://host-a.example.com/v1' : 'https://host-b.example.com/v1';
            if (baseUrlReads === 1) {
              await settings.setValue('openai_compatible.base_url', 'https://host-b.example.com/v1');
            }
            return value;
          }
          return settings.getString(key, envFallback, defaultValue);
        },
      };

      const cfg = await resolveOpenAICompatibleMediaConfig(racingSettings, pairing, 'audio');
      expect(cfg.baseUrl).toBe('https://host-a.example.com/v1');
      expect(cfg.apiKey).toBe('at-for:https://host-a.example.com');
      expect(auth.state.requests.refresh[0]?.params.get('resource')).toBe('https://host-a.example.com');

      // Explicit pairing.resource still wins over the base URL origin
      await settings.setValue('pairing.resource', 'https://explicit-resource.example.com');
      nowMs += 100_000;
      const explicitCfg = await resolveOpenAICompatibleMediaConfig(settings, pairing, 'audio');
      expect(explicitCfg.baseUrl).toBe('https://host-b.example.com/v1');
      expect(explicitCfg.apiKey).toBe('at-for:https://explicit-resource.example.com');
      expect(auth.state.requests.refresh[1]?.params.get('resource')).toBe('https://explicit-resource.example.com');
    } finally {
      if (prevApiKey === undefined) Reflect.deleteProperty(process.env, 'OPENAI_COMPATIBLE_API_KEY');
      else process.env.OPENAI_COMPATIBLE_API_KEY = prevApiKey;
      if (prevResource === undefined) Reflect.deleteProperty(process.env, 'OMNI_PAIRING_RESOURCE');
      else process.env.OMNI_PAIRING_RESOURCE = prevResource;
      auth.stop();
    }
  });

  test('A3: allows standard OAuth error codes in PairingServiceError and replaces upstream free text with fixed messages', async () => {
    let startErrorBody: Record<string, unknown> = {
      error: 'upstream_secret_stack_trace_leak',
      error_description: 'do not echo me',
    };
    let pollErrorBody: Record<string, unknown> = { error: 'custom_internal_error_text' };
    let refreshErrorBody: Record<string, unknown> = { error: 'upstream_db_host_internal' };
    let discoveryIssuer: string | undefined;

    const server = Bun.serve({
      port: 0,
      async fetch(req): Promise<Response> {
        const url = new URL(req.url);
        const issuer = `${url.origin}/api/auth`;
        if (url.pathname === '/api/auth/.well-known/openid-configuration') {
          return Response.json({
            issuer: discoveryIssuer ?? issuer,
            device_authorization_endpoint: `${issuer}/oauth2/device/code`,
            token_endpoint: `${issuer}/oauth2/token`,
            revocation_endpoint: `${issuer}/oauth2/revoke`,
          });
        }
        if (url.pathname === '/api/auth/oauth2/device/code') {
          return Response.json(startErrorBody, { status: 400 });
        }
        if (url.pathname === '/api/auth/oauth2/token') {
          const params = new URLSearchParams(await req.text());
          if (params.get('grant_type') === 'refresh_token') {
            return Response.json(refreshErrorBody, { status: 400 });
          }
          return Response.json(pollErrorBody, { status: 400 });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    const issuerUrl = `${server.url.origin}/api/auth`;
    const { db, setPairingRow } = makePairingTestDb();
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', issuerUrl);
    await settings.setValue('pairing.resource', 'https://gateway.example.com');
    const service = new PairingService(db, settings);

    try {
      // Non-standard error on start must NOT appear in PairingServiceError message
      await expect(service.start()).rejects.toThrow('Device authorization start failed with HTTP 400');
      try {
        await service.start();
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).not.toContain('upstream_secret_stack_trace_leak');
        expect(msg).not.toContain('do not echo me');
      }

      // Standard RFC 6749 error code on start IS allowlisted
      startErrorBody = { error: 'invalid_client' };
      await expect(service.start()).rejects.toThrow('Device authorization start failed with HTTP 400 (invalid_client)');

      // Non-standard discovery issuer must NOT echo upstream free text
      discoveryIssuer = 'https://evil.example.invalid/UPSTREAM_FREE_TEXT';
      const discoveryError = await service.discover().then(
        () => null,
        (err: unknown) => err,
      );
      expect(discoveryError).toBeInstanceOf(PairingServiceError);
      const discoveryMsg = (discoveryError as Error).message;
      expect(discoveryMsg).toBe('OIDC discovery issuer does not match configured issuer URL');
      expect(discoveryMsg).not.toContain('UPSTREAM_FREE_TEXT');
      discoveryIssuer = undefined;

      // Non-standard error on poll must NOT appear
      setPairingRow({
        id: 'default',
        status: 'pending',
        issuerUrl,
        clientId: 'omni-device',
        resource: 'https://gateway.example.com',
        deviceAuthorizationEndpoint: `${issuerUrl}/oauth2/device/code`,
        tokenEndpoint: `${issuerUrl}/oauth2/token`,
        revocationEndpoint: `${issuerUrl}/oauth2/revoke`,
        deviceCode: 'dev-code-1',
        userCode: 'ABCD-1234',
        verificationUri: `${issuerUrl}/device`,
        verificationUriComplete: null,
        deviceExpiresAt: new Date(Date.now() + 60_000),
        pollIntervalSeconds: 5,
        lastPollAt: null,
      });
      try {
        await service.poll();
        throw new Error('expected poll to fail');
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).toBe('Device authorization poll failed with HTTP 400');
        expect(msg).not.toContain('custom_internal_error_text');
      }

      // Standard error code on poll IS allowlisted
      pollErrorBody = { error: 'invalid_request' };
      await expect(service.poll()).rejects.toThrow('Device authorization poll failed with HTTP 400 (invalid_request)');

      // Non-standard error on refresh must NOT appear
      setPairingRow({
        id: 'default',
        status: 'paired',
        issuerUrl,
        clientId: 'omni-device',
        resource: 'https://gateway.example.com',
        deviceAuthorizationEndpoint: `${issuerUrl}/oauth2/device/code`,
        tokenEndpoint: `${issuerUrl}/oauth2/token`,
        revocationEndpoint: `${issuerUrl}/oauth2/revoke`,
        accessToken: 'at-old',
        accessTokenExpiresAt: new Date(Date.now() - 60_000),
        refreshToken: 'rt-1',
        pairedAt: new Date(),
        lastRefreshAt: new Date(Date.now() - 120_000),
      });
      try {
        await service.getAccessToken();
        throw new Error('expected refresh to fail');
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).toBe('Pairing token refresh failed with HTTP 400');
        expect(msg).not.toContain('upstream_db_host_internal');
      }

      // Standard error code on refresh IS allowlisted
      refreshErrorBody = { error: 'invalid_target' };
      await expect(service.getAccessToken()).rejects.toThrow(
        'Pairing token refresh failed with HTTP 400 (invalid_target)',
      );
    } finally {
      server.stop(true);
    }
  });

  test('C1: bounds huge expires_in (e.g. 1e20) on refresh so accessTokenExpiresAt is a valid Date and rotated token persists', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 60,
      refreshResponseOverride: ({ accessToken, refreshToken }) => ({
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: 1e20,
        grant_id: 'grant-001',
      }),
    });
    const { db, getPairingRow } = makePairingTestDb({
      onPairingWrite: (op, values) => {
        if (op === 'update' && values.accessTokenExpiresAt instanceof Date) {
          if (Number.isNaN(values.accessTokenExpiresAt.getTime())) {
            throw new Error('invalid input syntax for type timestamp with time zone: "Invalid Date"');
          }
        }
      },
    });
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('pairing.resource', 'https://gateway.example.com');

    let nowMs = 1_700_000_000_000;
    const service = new PairingService(db, settings, { now: () => nowMs });

    try {
      await service.start();
      await service.poll();

      nowMs += 45_000;
      const token = await service.getAccessToken();
      expect(token).toBe('at-refreshed-2');

      const row = getPairingRow();
      expect(row?.refreshToken).toBe('rt-2');
      const expiresAt = row?.accessTokenExpiresAt as Date;
      expect(expiresAt).toBeInstanceOf(Date);
      expect(Number.isFinite(expiresAt.getTime())).toBe(true);
      expect(expiresAt.getTime()).toBeGreaterThan(nowMs);
    } finally {
      auth.stop();
    }
  });

  test('C2: rechecks access token expiry after slow save retries and throws a retryable error while keeping committed refresh token', async () => {
    const auth = startMockAuthServer({
      initialPollQueue: ['approve'],
      tokenExpiresIn: 60,
      refreshExpiresIn: 60,
    });
    let nowMs = 1_700_000_000_000;
    let failOnceAndAdvanceClock = false;
    const { db, getPairingRow } = makePairingTestDb({
      onPairingWrite: (op) => {
        if (op === 'update' && failOnceAndAdvanceClock) {
          failOnceAndAdvanceClock = false;
          // Simulate slow retries taking longer than the 60s access token lifetime
          nowMs += 65_000;
          throw Object.assign(new Error('transient db write failure'), { code: '40001' });
        }
      },
    });
    const settings = new SettingsService(db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('pairing.resource', 'https://gateway.example.com');

    const service = new PairingService(db, settings, { now: () => nowMs });

    try {
      await service.start();
      await service.poll();

      nowMs += 45_000;
      failOnceAndAdvanceClock = true;

      // Refresh saves rt-2 on retry, but by the time commit finishes at-refreshed-2 has expired.
      await expect(service.getAccessToken()).rejects.toThrow(/expired/i);
      // The rotated refresh token rt-2 MUST still be committed in DB (not rolled back!).
      expect(getPairingRow()?.refreshToken).toBe('rt-2');
      expect(auth.state.revokedGrant).toBe(false);

      // Next call must use the committed rt-2 (never replay rt-1) and return a fresh token.
      const freshToken = await service.getAccessToken();
      expect(freshToken).toBe('at-refreshed-3');
      expect(auth.state.requests.refresh).toHaveLength(2);
      expect(auth.state.requests.refresh[1]?.params.get('refresh_token')).toBe('rt-2');
      expect(getPairingRow()?.refreshToken).toBe('rt-3');
      expect(auth.state.revokedGrant).toBe(false);
    } finally {
      auth.stop();
    }
  });
});

describe('Pairing revoked by the authorization server (#1935)', () => {
  const REVOKED_REASON = /pairing was revoked by the authorization server; pair again or unpair/i;

  async function pairedThenRevoked() {
    const auth = startMockAuthServer({ initialPollQueue: ['approve'], tokenExpiresIn: 60 });
    const testDb = makePairingTestDb();
    const settings = new SettingsService(testDb.db);
    await settings.seedDefaults();
    await settings.setValue('pairing.issuer_url', auth.issuerUrl);
    await settings.setValue('openai_compatible.base_url', 'https://gateway.example.com/v1');
    await settings.setValue('stt.openai_compatible.model', 'stt-1');
    await settings.setValue('media.openai_compatible.vision_model', 'vision-1');
    let nowMs = 1_700_000_000_000;
    const service = new PairingService(testDb.db, settings, { now: () => nowMs });
    await service.start();
    await service.poll();
    nowMs += 40_000;
    auth.state.refreshMode = 'invalid_grant';
    return { auth, settings, service, ...testDb };
  }

  test('invalid_grant keeps the row as revoked with tokens and device code cleared', async () => {
    const { auth, service, getPairingRow } = await pairedThenRevoked();
    try {
      expect(await service.getAccessToken()).toBeNull();

      const row = getPairingRow();
      expect(row?.status).toBe('revoked');
      expect(row?.accessToken).toBeNull();
      expect(row?.accessTokenExpiresAt).toBeNull();
      expect(row?.refreshToken).toBeNull();
      expect(row?.deviceCode).toBeNull();
      expect(row?.userCode).toBeNull();
      expect(await service.isRevoked()).toBe(true);
    } finally {
      auth.stop();
    }
  });

  test('status() and poll() report a revoked install as unpaired', async () => {
    const { auth, service, getPairingRow } = await pairedThenRevoked();
    try {
      await service.getAccessToken();

      expect((await service.status()).status).toBe('unpaired');
      expect((await service.poll()).status).toBe('unpaired');
      // Neither read removes the revoked marker.
      expect(getPairingRow()?.status).toBe('revoked');
    } finally {
      auth.stop();
    }
  });

  test('start() after a revocation begins a new pairing', async () => {
    const { auth, service } = await pairedThenRevoked();
    try {
      await service.getAccessToken();

      const started = await service.start();

      expect(started.userCode).toBe('ABCD-EFGH');
      expect((await service.status()).status).toBe('pending');
      expect(await service.isRevoked()).toBe(false);
    } finally {
      auth.stop();
    }
  });

  test('unpair() clears the revoked marker without calling the revocation endpoint', async () => {
    const { auth, service, getPairingRow } = await pairedThenRevoked();
    try {
      await service.getAccessToken();

      const result = await service.unpair();

      expect(result).toEqual({ unpaired: true, revoked: false });
      expect(getPairingRow()).toBeNull();
      expect(await service.isRevoked()).toBe(false);
      expect(auth.state.requests.revoke).toHaveLength(0);
    } finally {
      auth.stop();
    }
  });

  test('the media resolver fails with the fixed revoked reason, for the call that finds it and after', async () => {
    const { auth, settings, service } = await pairedThenRevoked();
    try {
      await expect(resolveOpenAICompatibleMediaConfig(settings, service, 'image')).rejects.toThrow(REVOKED_REASON);
      await expect(resolveOpenAICompatibleMediaConfig(settings, service, 'audio')).rejects.toThrow(REVOKED_REASON);
    } finally {
      auth.stop();
    }
  });

  test('a static key still wins over a revoked pairing', async () => {
    const { auth, settings, service } = await pairedThenRevoked();
    try {
      await service.getAccessToken();
      await settings.setValue('openai_compatible.api_key', 'static-admin-key');

      const cfg = await resolveOpenAICompatibleMediaConfig(settings, service, 'audio');

      expect(cfg.apiKey).toBe('static-admin-key');
    } finally {
      auth.stop();
    }
  });

  test('never paired and unpaired on purpose keep a keyless config (normal vendor order)', async () => {
    const { auth, settings, service } = await pairedThenRevoked();
    const neverDb = makePairingTestDb();
    const neverSettings = new SettingsService(neverDb.db);
    await neverSettings.seedDefaults();
    await neverSettings.setValue('openai_compatible.base_url', 'https://gateway.example.com/v1');
    const neverPaired = new PairingService(neverDb.db, neverSettings);
    try {
      const neverCfg = await resolveOpenAICompatibleMediaConfig(neverSettings, neverPaired, 'audio');
      expect(neverCfg.apiKey).toBeUndefined();

      await service.getAccessToken();
      await service.unpair();
      const unpairedCfg = await resolveOpenAICompatibleMediaConfig(settings, service, 'image');
      expect(unpairedCfg.apiKey).toBeUndefined();
    } finally {
      auth.stop();
    }
  });
});
