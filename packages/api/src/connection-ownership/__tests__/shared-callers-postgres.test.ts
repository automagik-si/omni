/**
 * What the rest of the API does when another copy has the connection: the instance monitor, the HTTP
 * routes, and the leases under enforced row security. Real PostgreSQL (disposable gate only).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { DEFAULT_ROLE_NAMES, applyTenancyRoles, applyTenantRlsEnforcement, createDbHandle, instances } from '@omni/db';
import { assertPgTestRole, pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { connectionRefusalMiddleware } from '../../middleware/connection-refusal';
import { errorHandler } from '../../middleware/error';
import { InstanceMonitor, reconnectWithPool } from '../../plugins/instance-monitor';
import { instancesRoutes } from '../../routes/v2/instances';
import { createServices } from '../../services';
import type { AppVariables } from '../../types';
import { type Copy, type CopyOptions, FAST, startCopy } from './fixtures/copy';
import { FakePlatform, until } from './fixtures/fake-channel';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

postgresDescribe('callers of a connection that another copy has (real PostgreSQL)', () => {
  const dbName = `omni_callers_${randomBytes(12).toString('hex')}`;
  let dbUrl: string;
  let admin: ReturnType<typeof createDbHandle>;
  let platform: FakePlatform;
  let copies: Copy[] = [];
  let monitors: InstanceMonitor[] = [];

  beforeAll(() => {
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    dbUrl = pgRoleUrl(superUrl, dbName);
    admin = createDbHandle({ url: dbUrl, maxConnections: 2 });
    platform = new FakePlatform();
  }, 180_000);
  afterEach(async () => {
    for (const monitor of monitors) monitor.stop();
    await Promise.all(copies.map((copy) => copy.abandon().catch(() => {})));
    await admin.db.delete(instances);
    copies = [];
    monitors = [];
  });
  afterAll(async () => {
    await platform.stop();
    await admin.close();
    dropDatabaseOrThrow({ superUrl, psqlBin }, dbName);
  });

  async function copy(name: string, over: Partial<CopyOptions> = {}): Promise<Copy> {
    const started = await startCopy({ name, dbUrl, platformUrl: platform.url, ...over });
    copies.push(started);
    return started;
  }
  /** The real monitor of a copy, with its periodic health check out of the way. */
  function monitor(of: Copy): InstanceMonitor {
    const started = new InstanceMonitor(of.db, of.registry, { healthCheckIntervalMs: 600_000 });
    started.followOwnership(of.ownership);
    started.start();
    monitors.push(started);
    return started;
  }
  async function instance(over: Partial<typeof instances.$inferInsert> = {}): Promise<string> {
    const [row] = await admin.db
      .insert(instances)
      .values({
        name: `i-${crypto.randomUUID()}`,
        channel: 'discord',
        isActive: true,
        ownerIdentifier: 'bot-1',
        discordBotToken: 'local-test',
        ...over,
      })
      .returning({ id: instances.id });
    if (!row) throw new Error('No instance');
    return row.id;
  }

  describe('the instance monitor', () => {
    test('two copies start together: each connection opens once, and nothing counts as a failure', async () => {
      const ids = [await instance(), await instance(), await instance(), await instance()];
      const [a, b] = [await copy('a'), await copy('b')];
      const results = await Promise.all([a, b].map((c) => reconnectWithPool(c.db, c.registry, { delayBetweenMs: 0 })));
      expect(results.map((result) => result.failed)).toEqual([0, 0]);
      expect(results.reduce((sum, result) => sum + result.succeeded, 0)).toBe(ids.length);
      expect(results.reduce((sum, result) => sum + (result.heldElsewhere ?? 0), 0)).toBe(ids.length);
      for (const id of ids) {
        expect(platform.sockets(id)).toHaveLength(1);
        expect(platform.mostAtOnce(id)).toBe(1);
      }
    });

    test('a clean stop: the other copy takes the active instances over, and only those', async () => {
      const [active, off] = [await instance(), await instance()];
      const [a, b] = [await copy('a'), await copy('b')];
      monitor(b);
      await a.connect(active);
      await a.connect(off);
      await admin.db.update(instances).set({ isActive: false }).where(eq(instances.id, off));
      await a.shutdown();
      copies = [b];
      await until('b has it', () => platform.sockets(active)[0] === 'b');
      await Bun.sleep(FAST.renewMs * 2);
      expect(platform.sockets(off)).toEqual([]);
      expect(platform.mostAtOnce(active)).toBe(1);
    });

    test('the health check does not queue a reconnect for a connection another copy has', async () => {
      const id = await instance();
      const [a, b] = [await copy('a'), await copy('b')];
      await a.connect(id);
      const checks = monitor(b);
      await checks.runHealthCheck();
      expect((checks as unknown as { reconnectQueue: Map<string, unknown> }).reconnectQueue.size).toBe(0);
      expect(platform.sockets(id)).toEqual(['a']);
    });
  });

  describe('the routes', () => {
    let id: string;
    let a: Copy;
    let app: Hono<{ Variables: AppVariables }>;

    beforeEach(async () => {
      id = await instance();
      a = await copy('a');
      const b = await copy('b');
      await a.connect(id);
      app = new Hono<{ Variables: AppVariables }>();
      app.onError(errorHandler);
      app.use('*', async (c, next) => {
        c.set('services', createServices(b.db, null));
        // The one fake channel, whatever the instance says it is: some routes are for WhatsApp only.
        c.set('channelRegistry', { get: () => b.plugin } as unknown as AppVariables['channelRegistry']);
        c.set('apiKey', { id: 'k', name: 'k', scopes: ['*'], instanceIds: null, expiresAt: null });
        await next();
      });
      app.use('*', connectionRefusalMiddleware);
      app.route('/instances', instancesRoutes);
    });

    const calls: Array<[string, string, object?]> = [
      ['GET', 'status'],
      ['POST', 'connect', { token: 'local-test' }],
      ['POST', 'disconnect'],
      ['POST', 'restart'],
      ['POST', 'logout'],
      ['DELETE', ''],
    ];
    for (const [method, path, body] of calls) {
      test(`${method} /instances/:id/${path} answers 503, changes nothing and opens nothing`, async () => {
        const response = await app.request(`/instances/${id}${path && `/${path}`}`, {
          method,
          ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
        });
        expect(await response.json()).toMatchObject({
          error: { code: 'CONNECTION_NOT_OWNED', details: { retryable: true } },
        });
        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBe('1');
        const [row] = await admin.db.select().from(instances).where(eq(instances.id, id));
        expect(row?.isActive).toBe(true);
        expect(platform.sockets(id)).toEqual(['a']);
        expect(platform.mostAtOnce(id)).toBe(1);
      });
    }

    test('GET /instances/:id/qr does not say "no code" for a copy that cannot know it', async () => {
      await admin.db.update(instances).set({ channel: 'whatsapp-baileys' }).where(eq(instances.id, id));
      expect((await app.request(`/instances/${id}/qr`)).status).toBe(503);
      await a.plugin.disconnect(id);
      const response = await app.request(`/instances/${id}/qr`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ data: { qr: null } });
    });
  });

  test('the leases work as the runtime role with row security enforced', async () => {
    const enforced = `${dbName}_rls`;
    provisionMigratedDatabase({ superUrl, psqlBin }, enforced);
    const password = () => randomBytes(24).toString('hex');
    const passwords = { ddl: password(), runtime: password(), authPlane: password() };
    const provisioner = createDbHandle({ url: pgRoleUrl(superUrl, enforced), maxConnections: 1 });
    try {
      await applyTenantRlsEnforcement(provisioner.db);
      await applyTenancyRoles(provisioner.db, passwords, DEFAULT_ROLE_NAMES, enforced);
      const runtime = { name: DEFAULT_ROLE_NAMES.runtime, password: passwords.runtime };
      const [a, b] = [
        await copy('a', { dbUrl: pgRoleUrl(superUrl, enforced, runtime) }),
        await copy('b', { dbUrl: pgRoleUrl(superUrl, enforced, runtime), claims: true }),
      ];
      await assertPgTestRole(a.db, runtime.name);
      const id = crypto.randomUUID();
      await a.connect(id);
      await a.raw.sessions.get(id)?.set(`auth:${id}:keys:session:1`, { by: 'a', n: 1 });
      await expect(b.connect(id)).rejects.toMatchObject({ code: 'CONNECTION_NOT_OWNED' });
      await a.shutdown();
      await until('b took it over', () => platform.sockets(id)[0] === 'b');
      await b.plugin.disconnect(id);
      await b.abandon();
      copies = [];
    } finally {
      await provisioner.close();
      dropDatabaseOrThrow({ superUrl, psqlBin }, enforced);
    }
  }, 60_000);
});
