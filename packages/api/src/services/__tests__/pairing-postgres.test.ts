/** Real-PostgreSQL concurrency test for install pairing advisory lock (RFC-0008). */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type Database, createDbHandle, installPairing } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { eq, sql } from 'drizzle-orm';
import { PairingService } from '../pairing';
import { SettingsService } from '../settings';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

postgresDescribe('PairingService advisory lock concurrency (real PostgreSQL)', () => {
  const dbName = `omni_pairing_lock_${crypto.randomUUID().replaceAll('-', '')}`;
  const closers: (() => Promise<void>)[] = [];
  let dbA: Database;
  let dbB: Database;
  let previousFetch: typeof globalThis.fetch | undefined;

  beforeEach(() => {
    previousFetch = globalThis.fetch;
    globalThis.fetch = Bun.fetch;
  });

  afterEach(() => {
    if (previousFetch) {
      globalThis.fetch = previousFetch;
      previousFetch = undefined;
    }
  });

  function openDb(): Database {
    const handle = createDbHandle({ url: pgRoleUrl(superUrl, dbName), maxConnections: 4 });
    closers.push(handle.close);
    return handle.db;
  }

  beforeAll(() => {
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    dbA = openDb();
    dbB = openDb();
  }, 180_000);

  afterAll(async () => {
    for (const close of closers) await close();
    dropDatabaseOrThrow({ superUrl, psqlBin }, dbName);
  });

  test('two concurrent transactions needing a refresh cause exactly one refresh call and never replay a used refresh token', async () => {
    let activeRefreshToken = 'rt-pg-1';
    const usedRefreshTokens = new Set<string>();
    let refreshCalls = 0;
    let revoked = false;
    let pollCalls = 0;

    async function handleTokenRequest(req: Request): Promise<Response> {
      const params = new URLSearchParams(await req.text());
      const grantType = params.get('grant_type');
      if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
        pollCalls += 1;
        await Bun.sleep(100);
        return Response.json({ error: 'authorization_pending' }, { status: 400 });
      }
      if (grantType !== 'refresh_token') {
        return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
      }
      refreshCalls += 1;
      // Hold open briefly so a second unserialized caller would definitely collide
      await Bun.sleep(150);
      const incoming = params.get('refresh_token') ?? '';
      if (usedRefreshTokens.has(incoming) || revoked || incoming !== activeRefreshToken) {
        revoked = true;
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      usedRefreshTokens.add(incoming);
      activeRefreshToken = `rt-pg-${refreshCalls + 1}`;
      return Response.json({
        access_token: `at-pg-fresh-${refreshCalls}`,
        refresh_token: activeRefreshToken,
        expires_in: 300,
        grant_id: 'grant-pg-1',
      });
    }

    const server = Bun.serve({
      port: 0,
      async fetch(req): Promise<Response> {
        const url = new URL(req.url);
        const issuer = `${url.origin}/api/auth`;

        if (req.method === 'GET' && url.pathname === '/api/auth/.well-known/openid-configuration') {
          return Response.json({
            issuer,
            device_authorization_endpoint: `${issuer}/oauth2/device/code`,
            token_endpoint: `${issuer}/oauth2/token`,
            revocation_endpoint: `${issuer}/oauth2/revoke`,
          });
        }

        if (req.method === 'POST' && url.pathname === '/api/auth/oauth2/device/code') {
          return Response.json({
            device_code: 'pg-dev-code',
            user_code: 'PGPG-1234',
            verification_uri: `${issuer}/device`,
            expires_in: 600,
            interval: 5,
          });
        }

        if (req.method === 'POST' && url.pathname === '/api/auth/oauth2/token') {
          return handleTokenRequest(req);
        }

        return new Response('Not found', { status: 404 });
      },
    });

    try {
      const issuerUrl = `${server.url.origin}/api/auth`;
      const settingsA = new SettingsService(dbA);
      const settingsB = new SettingsService(dbB);
      await settingsA.seedDefaults();
      await settingsA.setValue('pairing.issuer_url', issuerUrl);
      await settingsA.setValue('pairing.resource', 'https://gateway.example.com');

      const serviceA = new PairingService(dbA, settingsA);
      const serviceB = new PairingService(dbB, settingsB);

      // Verify two processes polling concurrently only poll the auth server once within interval
      await serviceA.start();
      const [pollA, pollB] = await Promise.all([serviceA.poll(), serviceB.poll()]);
      expect(pollA.status).toBe('pending');
      expect(pollB.status).toBe('pending');
      expect(pollCalls).toBe(1);

      // Seed a paired row whose access token is expired so both processes need a refresh
      await dbA
        .insert(installPairing)
        .values({
          id: 'default',
          status: 'paired',
          issuerUrl,
          clientId: 'omni-device',
          resource: 'https://gateway.example.com',
          deviceAuthorizationEndpoint: `${issuerUrl}/oauth2/device/code`,
          tokenEndpoint: `${issuerUrl}/oauth2/token`,
          revocationEndpoint: `${issuerUrl}/oauth2/revoke`,
          grantId: 'grant-pg-1',
          accountName: 'PG Test',
          accessToken: 'at-pg-expired',
          accessTokenExpiresAt: new Date(Date.now() - 60_000),
          refreshToken: activeRefreshToken,
          pairedAt: new Date(),
          lastRefreshAt: new Date(Date.now() - 300_000),
        })
        .onConflictDoUpdate({
          target: installPairing.id,
          set: {
            status: 'paired',
            issuerUrl,
            clientId: 'omni-device',
            resource: 'https://gateway.example.com',
            deviceAuthorizationEndpoint: `${issuerUrl}/oauth2/device/code`,
            tokenEndpoint: `${issuerUrl}/oauth2/token`,
            revocationEndpoint: `${issuerUrl}/oauth2/revoke`,
            deviceCode: null,
            userCode: null,
            verificationUri: null,
            verificationUriComplete: null,
            deviceExpiresAt: null,
            pollIntervalSeconds: null,
            lastPollAt: null,
            grantId: 'grant-pg-1',
            accountName: 'PG Test',
            accessToken: 'at-pg-expired',
            accessTokenExpiresAt: new Date(Date.now() - 60_000),
            refreshToken: activeRefreshToken,
            pairedAt: new Date(),
            lastRefreshAt: new Date(Date.now() - 300_000),
            updatedAt: new Date(),
          },
        });

      // Two separate PairingService instances on two separate DB pools call getAccessToken() simultaneously
      const [tokenA, tokenB] = await Promise.all([serviceA.getAccessToken(), serviceB.getAccessToken()]);

      expect(refreshCalls).toBe(1);
      expect(revoked).toBe(false);
      expect(tokenA).toBe('at-pg-fresh-1');
      expect(tokenB).toBe('at-pg-fresh-1');

      // Database holds the rotated refresh token and fresh access token
      const [row] = await dbA.select().from(installPairing).where(eq(installPairing.id, 'default')).limit(1);
      expect(row?.status).toBe('paired');
      expect(row?.refreshToken).toBe('rt-pg-2');
      expect(row?.accessToken).toBe('at-pg-fresh-1');
    } finally {
      server.stop(true);
    }
  });

  test('C3: recovers from a failed refresh-token UPDATE via savepoint inside the locked transaction and sends the rotated token on the next refresh', async () => {
    let activeRefreshToken = 'rt-sp-1';
    const usedRefreshTokens = new Set<string>();
    const receivedRefreshTokens: string[] = [];
    let refreshCalls = 0;
    let revoked = false;

    const server = Bun.serve({
      port: 0,
      async fetch(req): Promise<Response> {
        const url = new URL(req.url);
        const issuer = `${url.origin}/api/auth`;

        if (req.method === 'POST' && url.pathname === '/api/auth/oauth2/token') {
          const params = new URLSearchParams(await req.text());
          const incoming = params.get('refresh_token') ?? '';
          receivedRefreshTokens.push(incoming);
          refreshCalls += 1;
          if (usedRefreshTokens.has(incoming) || revoked || incoming !== activeRefreshToken) {
            revoked = true;
            return Response.json({ error: 'invalid_grant' }, { status: 400 });
          }
          usedRefreshTokens.add(incoming);
          activeRefreshToken = `rt-sp-${refreshCalls + 1}`;
          return Response.json({
            access_token: `at-sp-fresh-${refreshCalls}`,
            refresh_token: activeRefreshToken,
            expires_in: 60,
            grant_id: 'grant-sp-1',
          });
        }

        if (req.method === 'GET' && url.pathname === '/api/auth/.well-known/openid-configuration') {
          return Response.json({
            issuer,
            device_authorization_endpoint: `${issuer}/oauth2/device/code`,
            token_endpoint: `${issuer}/oauth2/token`,
            revocation_endpoint: `${issuer}/oauth2/revoke`,
          });
        }

        return new Response('Not found', { status: 404 });
      },
    });

    try {
      const issuerUrl = `${server.url.origin}/api/auth`;
      const settings = new SettingsService(dbA);
      await settings.seedDefaults();
      await settings.setValue('pairing.issuer_url', issuerUrl);
      await settings.setValue('pairing.resource', 'https://gateway.example.com');

      let nowMs = Date.now();
      await dbA
        .insert(installPairing)
        .values({
          id: 'default',
          status: 'paired',
          issuerUrl,
          clientId: 'omni-device',
          resource: 'https://gateway.example.com',
          deviceAuthorizationEndpoint: `${issuerUrl}/oauth2/device/code`,
          tokenEndpoint: `${issuerUrl}/oauth2/token`,
          revocationEndpoint: `${issuerUrl}/oauth2/revoke`,
          grantId: 'grant-sp-1',
          accountName: 'Savepoint Test',
          accessToken: 'at-sp-expired',
          accessTokenExpiresAt: new Date(nowMs - 60_000),
          refreshToken: activeRefreshToken,
          pairedAt: new Date(nowMs - 300_000),
          lastRefreshAt: new Date(nowMs - 300_000),
        })
        .onConflictDoUpdate({
          target: installPairing.id,
          set: {
            status: 'paired',
            issuerUrl,
            clientId: 'omni-device',
            resource: 'https://gateway.example.com',
            deviceAuthorizationEndpoint: `${issuerUrl}/oauth2/device/code`,
            tokenEndpoint: `${issuerUrl}/oauth2/token`,
            revocationEndpoint: `${issuerUrl}/oauth2/revoke`,
            deviceCode: null,
            userCode: null,
            verificationUri: null,
            verificationUriComplete: null,
            deviceExpiresAt: null,
            pollIntervalSeconds: null,
            lastPollAt: null,
            grantId: 'grant-sp-1',
            accountName: 'Savepoint Test',
            accessToken: 'at-sp-expired',
            accessTokenExpiresAt: new Date(nowMs - 60_000),
            refreshToken: activeRefreshToken,
            pairedAt: new Date(nowMs - 300_000),
            lastRefreshAt: new Date(nowMs - 300_000),
            updatedAt: new Date(nowMs),
          },
        });

      // Install a BEFORE UPDATE trigger backed by a non-transactional sequence so the
      // first UPDATE fails inside PostgreSQL (aborting the subtransaction; without a
      // savepoint, PostgreSQL aborts the outer transaction with 25P02 and the retry fails).
      await dbA.execute(sql`DROP TRIGGER IF EXISTS _test_fail_first_pairing_update_trg ON install_pairing`);
      await dbA.execute(sql`DROP FUNCTION IF EXISTS _test_fail_first_pairing_update()`);
      await dbA.execute(sql`DROP SEQUENCE IF EXISTS _test_pairing_update_attempts`);
      await dbA.execute(sql`CREATE SEQUENCE _test_pairing_update_attempts`);
      await dbA.execute(sql`
        CREATE FUNCTION _test_fail_first_pairing_update() RETURNS trigger AS $$
        BEGIN
          IF nextval('_test_pairing_update_attempts') = 1 THEN
            RAISE EXCEPTION 'simulated transient update failure' USING ERRCODE = '40001';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql
      `);
      await dbA.execute(sql`
        CREATE TRIGGER _test_fail_first_pairing_update_trg
        BEFORE UPDATE ON install_pairing
        FOR EACH ROW
        EXECUTE FUNCTION _test_fail_first_pairing_update()
      `);

      const service = new PairingService(dbA, settings, { now: () => nowMs });

      // First refresh: first UPDATE fails in PostgreSQL, savepoint rolls back and retry commits.
      const token1 = await service.getAccessToken();
      expect(token1).toBe('at-sp-fresh-1');
      expect(refreshCalls).toBe(1);
      expect(revoked).toBe(false);

      const [rowAfterFirst] = await dbA.select().from(installPairing).where(eq(installPairing.id, 'default')).limit(1);
      expect(rowAfterFirst?.refreshToken).toBe('rt-sp-2');
      expect(rowAfterFirst?.accessToken).toBe('at-sp-fresh-1');

      // Second refresh: must send the committed rotated token rt-sp-2, never replaying rt-sp-1.
      nowMs += 45_000;
      const token2 = await service.getAccessToken();
      expect(token2).toBe('at-sp-fresh-2');
      expect(refreshCalls).toBe(2);
      expect(receivedRefreshTokens).toEqual(['rt-sp-1', 'rt-sp-2']);
      expect(revoked).toBe(false);

      const [rowAfterSecond] = await dbA.select().from(installPairing).where(eq(installPairing.id, 'default')).limit(1);
      expect(rowAfterSecond?.refreshToken).toBe('rt-sp-3');
    } finally {
      await dbA.execute(sql`DROP TRIGGER IF EXISTS _test_fail_first_pairing_update_trg ON install_pairing`);
      await dbA.execute(sql`DROP FUNCTION IF EXISTS _test_fail_first_pairing_update()`);
      await dbA.execute(sql`DROP SEQUENCE IF EXISTS _test_pairing_update_attempts`);
      server.stop(true);
    }
  });
});
