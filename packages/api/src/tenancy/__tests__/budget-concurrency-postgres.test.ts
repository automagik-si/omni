/**
 * Real-PostgreSQL proof of tenant key budget concurrency & atomic limit enforcement
 * (O1 + O2 on PR #1834).
 *
 * Proves BOTH invariants simultaneously against a real PostgreSQL cluster with
 * FORCE ROW LEVEL SECURITY and the constrained `omni_runtime` role:
 *
 *   1. O1 (zero row lock held across route handlers): `tenancyAuthMiddleware` →
 *      `budgetMiddleware` → `tenancyScopeMiddleware` commits the <1ms
 *      `reserveBudgetUnit` transaction BEFORE the route handler's tenant
 *      transaction opens. Two concurrent mutating HTTP requests on the same
 *      tenant key therefore enter their route handlers simultaneously (verified
 *      via an in-handler 2-request synchronization barrier). Holding the
 *      `tenant_key_lineage` row lock inside the handler transaction would
 *      deadlock the barrier.
 *   2. O2 (atomic concurrent limit enforcement): `N + 1` (4) concurrent mutating
 *      HTTP requests against `budget = 3` admit EXACTLY `N` (3), reject `1` with
 *      `402 BUDGET_EXCEEDED`, and persist `tenant_key_lineage.budget_used = 3`
 *      in PostgreSQL, while read-only `GET` requests remain exempt.
 *   3. Pre-scope RLS enforcement: `requireSignedInstanceMiddleware` running
 *      between `tenancyAuthMiddleware` and `budgetMiddleware` still reads
 *      `instances` under enforced RLS and rejects unsigned requests with `401
 *      GENIE_SIGNATURE_REQUIRED` without consuming budget.
 *
 * Set `OMNI_G4_POSTGRES_URL` to a DISPOSABLE superuser URL; `scripts/pg-gate.ts`
 * does that automatically in `CI / PostgreSQL Isolation Gate (tenancy/RLS)`.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_ROLE_NAMES,
  type Database,
  applyTenancyRoles,
  applyTenantRlsEnforcement,
  assertEnforcedRuntimeIdentity,
  createDbHandle,
  tenantKeyLineage,
} from '@omni/db';
import { assertPgTestRole, pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { authMiddleware } from '../../middleware/auth';
import { errorHandler } from '../../middleware/error';
import { genieSignatureMiddleware } from '../../middleware/genie-signature';
import { budgetMiddleware, rateLimitMiddleware } from '../../middleware/rate-limit';
import { requireSignedInstanceMiddleware } from '../../middleware/require-signed-instance';
import { scopeEnforcerMiddleware } from '../../middleware/scope-enforcer';
import { tenancyAuthMiddleware, tenancyScopeMiddleware } from '../../middleware/tenancy';
import { platformTenantRoutes } from '../../routes/v2/platform-tenants';
import type { Services } from '../../services';
import { ApiKeyService } from '../../services/api-keys';
import { AuthBootstrapService } from '../../services/auth-bootstrap';
import { InstanceService } from '../../services/instances';
import { TenantKeyService } from '../../services/tenant-keys';
import type { AppVariables } from '../../types';
import { MULTITENANCY_FLAG_ENV } from '../feature-flag';
import { generateSecret, hashSecret, secretPrefix } from '../hash';
import { MembershipSelectionService, RequestAuthenticator } from '../request-auth';
import { currentTenantScope } from '../tenant-scope';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl.length > 0 ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

const TENANT_A = '11111111-1111-4111-8111-1111111111ba';
const PRINCIPAL_A = '33333333-3333-4333-8333-3333333333ba';
const PLATFORM_PRINCIPAL = '33333333-3333-4333-8333-3333333333bf';
const MEMBERSHIP_A = '44444444-4444-4444-8444-4444444444ba';
const PLATFORM_KEY_ID = '4444aaaa-4444-4444-8444-4444444444bf';
const PLATFORM_CREDENTIAL_ID = '4444bbbb-4444-4444-8444-4444444444bf';
const SIGNED_INSTANCE_A = '55555555-5555-4555-8555-5555555555ba';

function password(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString('base64url');
}

function runSqlOn(url: string, script: string): { exitCode: number; stderr: string } {
  const file = join(tmpdir(), `omni-budget-pg-${crypto.randomUUID()}.sql`);
  writeFileSync(file, script);
  try {
    const result = Bun.spawnSync({
      cmd: [psqlBin, '-X', '--no-psqlrc', '-A', '-t', '--set', 'ON_ERROR_STOP=1', '--dbname', url, '-f', file],
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { exitCode: result.exitCode, stderr: result.stderr.toString() };
  } finally {
    rmSync(file, { force: true });
  }
}

const sqlArray = (values: readonly string[]) => `ARRAY[${values.map((v) => `'${v}'`).join(',')}]::text[]`;

interface MintedTenantKey {
  lineageId: string;
  plainTextKey: string;
}

postgresDescribe('tenant key budget concurrency & atomic limit enforcement (real PostgreSQL)', () => {
  const dbName = `omni_budget_pg_${crypto.randomUUID().replaceAll('-', '')}`;
  const passwords = { ddl: password(), runtime: password(), authPlane: password() };
  const closers: (() => Promise<void>)[] = [];
  const flagWasSet = process.env[MULTITENANCY_FLAG_ENV];

  let provisioner: Database;
  let runtimeDb: Database;
  let authPlaneDb: Database;
  let platformKey = '';

  function openDb(url: string, maxConnections: number): Database {
    const handle = createDbHandle({ url, maxConnections });
    closers.push(() => handle.close().catch(() => undefined));
    return handle.db;
  }

  function buildApp(opts: { onPostInstance: (c: { get: (k: 'db') => Database }) => Promise<void> }) {
    const authBootstrap = new AuthBootstrapService(authPlaneDb);
    const requestAuthenticator = new RequestAuthenticator(authBootstrap, new MembershipSelectionService(authPlaneDb));

    // Control-plane root issuance writes `auth_credentials` (provisioner);
    // data-plane budget enforcement runs on `runtimeDb` as the constrained
    // `omni_runtime` role under FORCE ROW LEVEL SECURITY.
    const platformServices = {
      authBootstrap,
      requestAuthenticator,
      tenantKeys: new TenantKeyService(provisioner),
    } as unknown as Services;

    const runtimeServices = {
      instances: new InstanceService(runtimeDb, null),
      apiKeys: new ApiKeyService(runtimeDb),
      authBootstrap,
      requestAuthenticator,
      tenantKeys: new TenantKeyService(runtimeDb),
    } as unknown as Services;

    const app = new Hono<{ Variables: AppVariables }>();
    app.onError(errorHandler);
    app.use('/api/v2/platform/*', async (c, next) => {
      c.set('db', provisioner);
      c.set('services', platformServices);
      c.set('requestId', crypto.randomUUID());
      await next();
    });
    app.route('/api/v2/platform', platformTenantRoutes);

    const protectedApp = new Hono<{ Variables: AppVariables }>();
    protectedApp.use('*', async (c, next) => {
      c.set('db', runtimeDb);
      c.set('services', runtimeServices);
      c.set('requestId', crypto.randomUUID());
      c.set('eventBus', null);
      c.set('channelRegistry', null);
      await next();
    });
    // Exact production middleware order from `packages/api/src/app.ts`
    protectedApp.use('*', tenancyAuthMiddleware);
    protectedApp.use('*', authMiddleware);
    protectedApp.use('*', genieSignatureMiddleware);
    protectedApp.use('*', requireSignedInstanceMiddleware);
    protectedApp.use('*', scopeEnforcerMiddleware);
    protectedApp.use('*', rateLimitMiddleware);
    protectedApp.use('*', budgetMiddleware);
    protectedApp.use('*', tenancyScopeMiddleware);

    protectedApp.get('/instances', async (c) => {
      const scope = currentTenantScope();
      return c.json({ ok: true, scopedTenant: scope?.tenantId ?? null });
    });

    protectedApp.post('/instances', async (c) => {
      await opts.onPostInstance(c);
      return c.json({ ok: true, scopedTenant: currentTenantScope()?.tenantId ?? null }, 201);
    });

    protectedApp.patch('/instances/:id', async (c) => {
      return c.json({ ok: true, id: c.req.param('id') }, 200);
    });

    app.route('/api/v2', protectedApp);
    return app;
  }

  async function mintTenantKey(
    app: Hono<{ Variables: AppVariables }>,
    name: string,
    budget: number,
  ): Promise<MintedTenantKey> {
    const res = await app.request(`/api/v2/platform/tenants/${TENANT_A}/keys/root`, {
      method: 'POST',
      headers: { 'x-api-key': platformKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        principalId: PRINCIPAL_A,
        membershipId: MEMBERSHIP_A,
        role: 'tenant-admin',
        name,
        scopes: ['tenant:*'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        rateLimit: 1000,
        budget,
        reason: 'real-postgres budget concurrency & limit test',
      }),
    });
    if (res.status !== 201) {
      throw new Error(`root key issuance failed (${res.status}): ${await res.text()}`);
    }
    const { data } = (await res.json()) as { data: { id: string; plainTextKey: string } };
    return { lineageId: data.id, plainTextKey: data.plainTextKey };
  }

  async function readBudgetUsedFromPostgres(lineageId: string): Promise<number> {
    const [row] = await provisioner
      .select({ budgetUsed: tenantKeyLineage.budgetUsed })
      .from(tenantKeyLineage)
      .where(eq(tenantKeyLineage.id, lineageId))
      .limit(1);
    if (!row) throw new Error(`lineage ${lineageId} not found in postgres`);
    return row.budgetUsed;
  }

  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    const superDbUrl = pgRoleUrl(superUrl, dbName);

    const platformSecret = generateSecret();
    const platformHash = await hashSecret(platformSecret);
    const platformPrefix = secretPrefix(platformSecret);
    const platformScopes = ['platform:tenants:write', 'platform:tenant-keys:write'];
    platformKey = platformSecret;

    const seeded = runSqlOn(
      superDbUrl,
      `
      INSERT INTO tenants (id, slug, display_name, max_key_ttl_seconds, max_key_rate_limit, max_key_budget) VALUES
        ('${TENANT_A}', 'tenant-budget-a', 'Tenant Budget A', 86400, 1000, 1000);

      INSERT INTO principals (id, type, subject) VALUES
        ('${PRINCIPAL_A}', 'human', 'subject-budget-a'),
        ('${PLATFORM_PRINCIPAL}', 'service', 'subject-budget-platform');

      INSERT INTO tenant_memberships (id, tenant_id, principal_id, role) VALUES
        ('${MEMBERSHIP_A}', '${TENANT_A}', '${PRINCIPAL_A}', 'tenant-admin');

      INSERT INTO platform_api_keys (id, name, key_prefix, key_hash, scopes, principal_id) VALUES
        ('${PLATFORM_KEY_ID}', 'budget-pg-issuer', '${platformPrefix}', '${platformHash}',
         ${sqlArray(platformScopes)}, '${PLATFORM_PRINCIPAL}');

      INSERT INTO auth_credentials
        (id, credential_class, key_hash, key_prefix, principal_id, platform_api_key_id, scopes) VALUES
        ('${PLATFORM_CREDENTIAL_ID}', 'platform', '${platformHash}', '${platformPrefix}',
         '${PLATFORM_PRINCIPAL}', '${PLATFORM_KEY_ID}', ${sqlArray(platformScopes)});

      INSERT INTO instances (id, name, channel, tenant_id, require_genie_signature) VALUES
        ('${SIGNED_INSTANCE_A}', 'signed-instance-a', 'whatsapp-baileys', '${TENANT_A}', true);
      `,
    );
    if (seeded.exitCode !== 0) throw new Error(`seed failed: ${seeded.stderr}`);

    provisioner = openDb(superDbUrl, 4);
    await applyTenantRlsEnforcement(provisioner);
    await applyTenancyRoles(provisioner, passwords, DEFAULT_ROLE_NAMES, dbName);

    // Multi-connection pool so concurrent requests genuinely overlap on real PostgreSQL.
    runtimeDb = openDb(
      pgRoleUrl(superUrl, dbName, { name: DEFAULT_ROLE_NAMES.runtime, password: passwords.runtime }),
      6,
    );
    const runtimeIdentity = await assertEnforcedRuntimeIdentity(runtimeDb);
    expect(runtimeIdentity.currentUser).toBe(DEFAULT_ROLE_NAMES.runtime);
    await assertPgTestRole(runtimeDb, DEFAULT_ROLE_NAMES.runtime);

    authPlaneDb = openDb(
      pgRoleUrl(superUrl, dbName, { name: DEFAULT_ROLE_NAMES.authPlane, password: passwords.authPlane }),
      4,
    );

    process.env[MULTITENANCY_FLAG_ENV] = 'true';
  }, 180_000);

  afterAll(async () => {
    if (flagWasSet === undefined) delete process.env[MULTITENANCY_FLAG_ENV];
    else process.env[MULTITENANCY_FLAG_ENV] = flagWasSet;
    for (const close of closers) await close();
    dropDatabaseOrThrow({ superUrl, psqlBin }, dbName);
  });

  test('O1: two concurrent mutating requests on the same tenant key enter handlers simultaneously without holding a row lock across handlers', async () => {
    let activeHandlers = 0;
    let peakConcurrentHandlers = 0;
    const stampedTenantsSeen: string[] = [];

    let openBarrier!: () => void;
    const bothHandlersEntered = new Promise<void>((resolve) => {
      openBarrier = resolve;
    });

    const app = buildApp({
      onPostInstance: async (c) => {
        // Prove this handler is executing inside an active RLS-stamped PostgreSQL transaction.
        const db = c.get('db');
        const rows = await db.execute(sql`SELECT current_setting('app.tenant_id', true) AS tid`);
        const tid = (rows as unknown as Array<{ tid?: string }>)[0]?.tid ?? '';
        stampedTenantsSeen.push(tid);

        activeHandlers += 1;
        peakConcurrentHandlers = Math.max(peakConcurrentHandlers, activeHandlers);
        if (activeHandlers === 2) {
          openBarrier();
        }
        // If `reserveBudgetUnit` held its `tenant_key_lineage` row lock across the
        // handler transaction, request #2 would block in Postgres until request #1
        // committed, so `activeHandlers` could never reach 2 and this barrier would
        // time out.
        await Promise.race([
          bothHandlersEntered,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('O1 barrier timed out: handlers serialized on row lock')), 5_000),
          ),
        ]);
        activeHandlers -= 1;
      },
    });

    const key = await mintTenantKey(app, 'o1-concurrency-key', 2);

    const [res1, res2] = await Promise.all([
      app.request('/api/v2/instances', { method: 'POST', headers: { 'x-api-key': key.plainTextKey } }),
      app.request('/api/v2/instances', { method: 'POST', headers: { 'x-api-key': key.plainTextKey } }),
    ]);

    expect(res1.status).toBe(201);
    expect(res2.status).toBe(201);
    expect(peakConcurrentHandlers).toBe(2);
    expect(stampedTenantsSeen).toEqual([TENANT_A, TENANT_A]);
    expect(await readBudgetUsedFromPostgres(key.lineageId)).toBe(2);
  });

  test('O2: N+1 concurrent mutating requests against budget=N admit exactly N, reject 1 with 402 BUDGET_EXCEEDED, and persist budget_used=N in Postgres', async () => {
    const budgetLimit = 3;
    let handlerExecutions = 0;

    const app = buildApp({
      onPostInstance: async () => {
        handlerExecutions += 1;
      },
    });

    const key = await mintTenantKey(app, 'o2-limit-enforcement-key', budgetLimit);

    const responses = await Promise.all(
      Array.from({ length: budgetLimit + 1 }, () =>
        app.request('/api/v2/instances', { method: 'POST', headers: { 'x-api-key': key.plainTextKey } }),
      ),
    );

    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 201, 201, 402]);
    expect(handlerExecutions).toBe(budgetLimit);

    const rejected = responses.find((r) => r.status === 402);
    expect(rejected).toBeDefined();
    expect(rejected?.headers.get('X-Budget-Limit')).toBe(String(budgetLimit));
    expect(rejected?.headers.get('X-Budget-Remaining')).toBe('0');
    const rejectedBody = (await rejected?.json()) as {
      error: { code: string; details: { budget: number; used: number } };
    };
    expect(rejectedBody.error.code).toBe('BUDGET_EXCEEDED');
    expect(rejectedBody.error.details).toEqual({ budget: budgetLimit, used: budgetLimit });

    // Durable Postgres state matches exact budget limit (no overshoot, no lost updates).
    expect(await readBudgetUsedFromPostgres(key.lineageId)).toBe(budgetLimit);

    // Safe read-only GET requests remain exempt even after budget exhaustion.
    const readRes = await app.request('/api/v2/instances', {
      method: 'GET',
      headers: { 'x-api-key': key.plainTextKey },
    });
    expect(readRes.status).toBe(200);
    expect(await readBudgetUsedFromPostgres(key.lineageId)).toBe(budgetLimit);
  });

  test('requireSignedInstanceMiddleware enforces require_genie_signature under RLS before budgetMiddleware without consuming budget', async () => {
    const app = buildApp({
      onPostInstance: async () => {},
    });

    const key = await mintTenantKey(app, 'signed-instance-rls-key', 1);

    const res = await app.request(`/api/v2/instances/${SIGNED_INSTANCE_A}`, {
      method: 'PATCH',
      headers: { 'x-api-key': key.plainTextKey, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'attempt-without-signature' }),
    });

    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('GENIE_SIGNATURE_REQUIRED');
    // Rejected before budgetMiddleware: durable budget remains untouched at 0.
    expect(await readBudgetUsedFromPostgres(key.lineageId)).toBe(0);
  });
});
