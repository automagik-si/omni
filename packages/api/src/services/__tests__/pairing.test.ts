import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from '@omni/db';
import { installPairing, settingChangeHistory } from '@omni/db';
import { Param, type SQL } from 'drizzle-orm';
import { PairingService, resolveOpenAICompatibleMediaConfig } from '../pairing';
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

beforeEach(() => {
  // Guard against sibling suites that overwrite globalThis.fetch without restoring it.
  previousFetch = globalThis.fetch;
  globalThis.fetch = Bun.fetch;
});

afterEach(() => {
  if (previousFetch) {
    globalThis.fetch = previousFetch;
    previousFetch = undefined;
  }
  for (const key of PAIRING_ENV_KEYS) {
    delete process.env[key];
  }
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
function makePairingTestDb() {
  const settingsRows: SettingsRow[] = [];
  let pairingRow: PairingRow | null = null;
  let nextSettingId = 1;
  let lockCount = 0;
  let txChain = Promise.resolve();

  const settingsByKey = (condition: unknown): SettingsRow[] =>
    settingsRows.filter((row) => boundStrings(condition).includes(row.key));

  const makeHandle = () => ({
    execute: async (query: unknown) => {
      const text = JSON.stringify(query);
      if (text.includes('pg_advisory_xact_lock')) {
        lockCount += 1;
      }
      return [];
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
              if (pairingRow) {
                const defined = Object.fromEntries(Object.entries(opts.set).filter(([, val]) => val !== undefined));
                Object.assign(pairingRow, defined);
              } else {
                insertRow();
              }
              return { returning: async () => (pairingRow ? [structuredClone(pairingRow)] : []) };
            },
            returning: async () => [structuredClone(insertRow())],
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
});
