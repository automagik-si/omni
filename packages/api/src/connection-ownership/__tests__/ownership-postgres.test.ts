/**
 * One live owner per channel connection, over real PostgreSQL (disposable gate only).
 *
 * Every copy has its own pool. The platform is a local WebSocket server that counts the
 * sockets open per instance. Crash and pause use separate processes with SIGKILL and SIGSTOP.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createDbHandle, instanceConnectionLeases, pluginStorage } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { eq, sql } from 'drizzle-orm';
import { connectUnlessHeld, heldElsewhere } from '../owned-plugin';
import { type Copy, type CopyOptions, FAST, startCopy } from './fixtures/copy';
import { FakePlatform, until } from './fixtures/fake-channel';
import { openGate } from './fixtures/tcp-gate';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

postgresDescribe('one live owner per channel connection (real PostgreSQL)', () => {
  const dbName = `omni_owner_${randomBytes(12).toString('hex')}`;
  let dbUrl: string;
  let admin: ReturnType<typeof createDbHandle>;
  let platform: FakePlatform;
  let copies: Copy[] = [];
  let children: Array<ReturnType<typeof spawnCopy>> = [];
  let gates: Array<Awaited<ReturnType<typeof openGate>>> = [];

  beforeAll(() => {
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    dbUrl = pgRoleUrl(superUrl, dbName);
    admin = createDbHandle({ url: dbUrl, maxConnections: 2 });
    platform = new FakePlatform();
  }, 180_000);

  afterEach(async () => {
    for (const child of children) child.kill('SIGKILL');
    await Promise.all(children.map((child) => child.exited));
    await Promise.all(copies.map((copy) => copy.abandon().catch(() => {})));
    // Only now: postgres.js 3.4.9 raises an error nobody can catch when a brand-new connection is refused.
    await Promise.all(gates.map((gate) => gate.close()));
    children = [];
    copies = [];
    gates = [];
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
  /** A way to the database that the test can cut or freeze. */
  async function gateToDb() {
    const { hostname, port } = new URL(dbUrl);
    const gate = await openGate({ host: hostname, port: Number(port) });
    gates.push(gate);
    const behind = new URL(dbUrl);
    behind.hostname = '127.0.0.1';
    behind.port = String(gate.port);
    return { gate, url: behind.toString() };
  }
  function spawnCopy(name: string, instanceId: string, mode: 'single' | 'shared' = 'shared') {
    return Bun.spawn(
      ['bun', join(import.meta.dir, 'fixtures/copy-process.ts'), name, dbUrl, platform.url, instanceId, mode],
      { env: { ...process.env, LOG_LEVEL: 'silent' }, stdout: 'ignore', stderr: 'inherit' },
    );
  }
  function child(name: string, instanceId: string, mode?: 'single' | 'shared') {
    const started = spawnCopy(name, instanceId, mode);
    children.push(started);
    return started;
  }
  const lease = async (instanceId: string) =>
    (
      await admin.db.select().from(instanceConnectionLeases).where(eq(instanceConnectionLeases.instanceId, instanceId))
    )[0];
  const storedKey = async (instanceId: string) => {
    const [row] = await admin.db
      .select()
      .from(pluginStorage)
      .where(eq(pluginStorage.key, `plugin:fake:auth:${instanceId}:keys:session:1`));
    return row ? (JSON.parse(row.value) as { by: string; n: number }) : null;
  };
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error) => ({ code: error.code, recoverable: error.recoverable }),
    );
  const NOT_OWNED = { code: 'CONNECTION_NOT_OWNED', recoverable: true };

  describe('racing', () => {
    test('two copies connect the same instance at once: one socket, the other gets a retryable refusal', async () => {
      const [a, b] = [await copy('a'), await copy('b')];
      for (let round = 0; round < 15; round++) {
        const id = crypto.randomUUID();
        const outcomes = await Promise.all([refusal(a.connect(id)), refusal(b.connect(id))]);
        expect(outcomes.filter((outcome) => outcome === null)).toHaveLength(1);
        expect(outcomes.filter((outcome) => outcome !== null)).toEqual([NOT_OWNED]);
        expect(platform.mostAtOnce(id)).toBe(1);
      }
    });

    test('instances that share one platform connection never split across copies', async () => {
      const [a, b] = [await copy('a'), await copy('b')];
      for (let round = 0; round < 15; round++) {
        const [one, two] = [crypto.randomUUID(), crypto.randomUUID()];
        const connectionKey = `app-${round}`;
        const outcomes = await Promise.all([
          refusal(a.connect(one, { connectionKey })),
          refusal(b.connect(two, { connectionKey })),
        ]);
        expect(outcomes.filter((outcome) => outcome === null)).toHaveLength(1);
        // The holder of the key can still take the other one.
        const winner = outcomes[0] === null ? a : b;
        await winner.connect(winner === a ? two : one, { connectionKey });
        expect((await lease(one))?.holderId).toBe((await lease(two))?.holderId as string);
      }
    });

    test('a held connection stays with its owner well past the lease time', async () => {
      const id = crypto.randomUUID();
      const [a, b] = [await copy('a'), await copy('b', { claims: true })];
      await a.connect(id);
      const { fence } = (await lease(id)) ?? {};
      await Bun.sleep(FAST.ttlMs * 2);
      expect(platform.sockets(id)).toEqual(['a']);
      expect((await lease(id))?.fence).toBe(fence as number);
      expect(await refusal(b.connect(id))).toEqual(NOT_OWNED);
    });
  });

  describe('losing the owner', () => {
    test('crash: another copy takes over, after the lease ran out and within one scan of it', async () => {
      const id = crypto.randomUUID();
      const crashed = child('crashed', id);
      await until('the first copy owns it', () => platform.framesOf(id, 'crashed').length > 3);
      await copy('heir', { claims: true });
      crashed.kill('SIGKILL');
      await crashed.exited;
      const died = Date.now();
      await until('the heir opened its socket', () => platform.sockets(id).includes('heir'));
      const took = Date.now() - died;
      expect(took).toBeGreaterThan(FAST.ttlMs - FAST.renewMs - 300);
      expect(took).toBeLessThan(FAST.ttlMs + FAST.renewMs + 800);
      expect(platform.mostAtOnce(id)).toBe(1);
    }, 30_000);

    test('pause: the old owner wakes after losing the lease, sends nothing, writes no key, closes', async () => {
      const id = crypto.randomUUID();
      const paused = child('paused', id);
      await until('the first copy owns it', () => platform.framesOf(id, 'paused').length > 3);
      const heir = await copy('heir', { claims: true });
      paused.kill('SIGSTOP');
      await until('the heir opened its socket', () => platform.sockets(id).includes('heir'));
      await heir.raw.sessions.get(id)?.set(`auth:${id}:keys:session:1`, { by: 'heir', n: 1 });
      await Bun.sleep(200);
      const before = platform.framesOf(id, 'paused').length;
      const woke = Date.now();
      paused.kill('SIGCONT');
      await until('the old owner closed its socket', () => !platform.sockets(id).includes('paused'));
      expect(Date.now() - woke).toBeLessThan(1_000);
      await Bun.sleep(600);
      expect(platform.framesOf(id, 'paused')).toHaveLength(before);
      expect(await storedKey(id)).toEqual({ by: 'heir', n: 1 });
      expect(platform.sockets(id)).toEqual(['heir']);
    }, 30_000);

    test('the local deadline counts whichever clock moved more', async () => {
      const id = crypto.randomUUID();
      const now = { monotonic: 0, wall: 0 };
      const a = await copy('a', { clock: { monotonic: () => now.monotonic, wall: () => now.wall } });
      await a.connect(id);
      const usable = () => {
        try {
          a.ownership.assertOwned(id);
          return true;
        } catch {
          return false;
        }
      };
      expect(usable()).toBe(true);
      now.wall = FAST.ttlMs - FAST.marginMs + 1; // suspended: the monotonic clock stood still
      expect(usable()).toBe(false);
      now.wall = 0;
      now.monotonic = FAST.ttlMs - FAST.marginMs + 1; // the wall clock was set back meanwhile
      expect(usable()).toBe(false);
    });

    test('clocks that stood still through the pause: a send asks the database first and is refused', async () => {
      const id = crypto.randomUUID();
      const slow = { ...FAST, renewMs: 60_000 };
      const a = await copy('a', { clock: { monotonic: () => 0, wall: () => 0 }, timings: slow });
      const b = await copy('b');
      await a.connect(id);
      await until('b may have it', async () => (await refusal(b.connect(id))) === null);
      a.ownership.assertOwned(id); // a still believes it
      const sent = platform.framesOf(id, 'a').length;
      expect(await refusal(a.plugin.sendMessage(id, { to: 'x', content: { type: 'text', text: 'late' } }))).toEqual(
        NOT_OWNED,
      );
      expect(platform.framesOf(id, 'a')).toHaveLength(sent);
      await until('a closed its socket', () => !platform.sockets(id).includes('a'));
    });

    test('a session key written under an old lease is refused, even if the same copy holds a new one', async () => {
      const id = crypto.randomUUID();
      const a = await copy('a');
      const key = `auth:${id}:keys:session:1`;
      await a.connect(id);
      const old = a.raw.sessions.get(id);
      await old?.set(key, { by: 'a', n: 1 });
      await a.plugin.disconnect(id);
      expect(await refusal(old?.set(key, { by: 'late', n: 2 }) as Promise<void>)).toEqual(NOT_OWNED);
      await a.connect(id);
      expect(await refusal(old?.set(key, { by: 'late', n: 3 }) as Promise<void>)).toEqual(NOT_OWNED);
      expect(await refusal(old?.delete(key) as Promise<boolean>)).toEqual(NOT_OWNED);
      expect(await storedKey(id)).toEqual({ by: 'a', n: 1 });
      await a.raw.sessions.get(id)?.set(key, { by: 'a', n: 4 });
      expect(await storedKey(id)).toEqual({ by: 'a', n: 4 });
    });

    test('a takeover waits for a key write in flight; a renewal does not', async () => {
      const id = crypto.randomUUID();
      const a = await copy('a', { timings: { ...FAST, renewMs: 60_000 } });
      const b = await copy('b');
      await a.connect(id);
      const fence = a.ownership.fenceOf(id) as number;
      let taken = false;
      let takeover: Promise<unknown> | undefined;
      await admin.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 1 FROM instance_connection_leases WHERE fence = ${fence} FOR KEY SHARE`);
        expect(await a.store.renew([{ instanceId: id, fence }])).toEqual(new Set([id]));
        await Bun.sleep(FAST.ttlMs + 100);
        takeover = b.store.acquire(id).then((result) => {
          taken = 'fence' in result;
        });
        await Bun.sleep(300);
        expect(taken).toBe(false);
      });
      await takeover;
      expect(taken).toBe(true);
    });
  });

  describe('database outage', () => {
    for (const failure of ['cut', 'freeze'] as const) {
      test(`shared, ${failure}: the owner closes before anyone else may have it, and another copy takes over`, async () => {
        const id = crypto.randomUUID();
        const { gate, url } = await gateToDb();
        const a = await copy('a', { dbUrl: url, claims: true });
        await a.connect(id);
        const until_ = (await lease(id))?.expiresAt.getTime() as number;
        gate[failure]();
        const start = Date.now();
        await until('a closed its socket', () => platform.sockets(id).length === 0);
        expect(Date.now() - start).toBeLessThan(FAST.ttlMs);
        expect((await lease(id))?.expiresAt.getTime()).toBeGreaterThanOrEqual(until_);
        expect((await lease(id))?.expiresAt.getTime()).toBeGreaterThan(Date.now());
        expect(() => a.raw.sendFrame(id, 'late')).toThrow();
        // Another copy that still reaches the database takes over.
        await copy('b', { claims: true });
        await until('b opened its socket', () => platform.sockets(id).includes('b'));
        expect(platform.mostAtOnce(id)).toBe(1);
        gate.cut();
      }, 30_000);
    }

    test('single copy: an outage longer than the lease leaves the socket open, as today', async () => {
      const id = crypto.randomUUID();
      const { gate, url } = await gateToDb();
      const a = await copy('a', { dbUrl: url, shared: false });
      await a.connect(id);
      gate.cut();
      await Bun.sleep(FAST.ttlMs * 2);
      expect(platform.sockets(id)).toEqual(['a']);
      await a.plugin.sendMessage(id, { to: 'x', content: { type: 'text', text: 'still here' } });
      gate.restore();
      const stale = (await lease(id))?.renewedAt.getTime() as number;
      await until('renewals resumed', async () => ((await lease(id))?.renewedAt.getTime() as number) > stale);
      expect(platform.sockets(id)).toEqual(['a']);
      expect(platform.log.filter((entry) => entry.instanceId === id)).toHaveLength(1);
    }, 30_000);
  });

  describe('handing over', () => {
    test('clean shutdown: the next copy has it within one scan, never two sockets, last key kept', async () => {
      const id = crypto.randomUUID();
      const leaving = child('leaving', id);
      await until('the first copy owns it', () => platform.framesOf(id, 'leaving').length > 3);
      const heir = await copy('heir', { claims: true });
      leaving.kill('SIGTERM');
      await until('the first copy closed its socket', () => !platform.sockets(id).includes('leaving'));
      const closed = Date.now();
      await until('the heir opened its socket', () => platform.sockets(id).includes('heir'));
      expect(Date.now() - closed).toBeLessThan(FAST.renewMs + 600);
      expect(platform.mostAtOnce(id)).toBe(1);
      expect(await leaving.exited).toBe(0);
      const handed = await storedKey(id);
      expect(handed?.by).toBe('leaving');
      expect(await heir.raw.sessions.get(id)?.get<{ by: string }>(`auth:${id}:keys:session:1`)).toEqual(
        handed as never,
      );
    }, 30_000);

    test('a connection nobody took for long is left to the health check, not offered forever', async () => {
      const [fresh, stale] = [crypto.randomUUID(), crypto.randomUUID()];
      const a = await copy('a');
      for (const [id, age] of [
        [fresh, '1 minute'],
        [stale, '1 hour'],
      ])
        await admin.db.execute(sql`INSERT INTO instance_connection_leases (instance_id, expires_at)
          VALUES (${id}::uuid, now() - ${age}::interval)`);
      const offered = await a.store.claimable();
      expect(offered).toContain(fresh);
      expect(offered).not.toContain(stale);
      expect(await heldElsewhere(a.plugin, stale)).toBe(false);
    });

    test('an asked-for disconnect is final: no other copy brings the connection back', async () => {
      const id = crypto.randomUUID();
      const a = await copy('a');
      await copy('b', { claims: true });
      await a.connect(id);
      await a.plugin.disconnect(id);
      expect(await lease(id)).toBeUndefined();
      await Bun.sleep(FAST.ttlMs + FAST.renewMs * 2);
      expect(platform.sockets(id)).toEqual([]);
    });

    test('a disconnect that lands while the socket is still opening leaves nothing open', async () => {
      const id = crypto.randomUUID();
      const a = await copy('a');
      a.raw.openDelayMs = 300;
      const connecting = refusal(a.connect(id));
      await Bun.sleep(50);
      await a.plugin.disconnect(id);
      await connecting;
      await Bun.sleep(400);
      expect(platform.sockets(id)).toEqual([]);
      expect(await lease(id)).toBeUndefined();
    });

    test('a copy that is shutting down takes nothing new', async () => {
      const id = crypto.randomUUID();
      const a = await copy('a');
      a.ownership.drain();
      expect(await refusal(a.connect(id))).toEqual(NOT_OWNED);
      expect(platform.sockets(id)).toEqual([]);
    });

    test('a connect that fails frees the connection for another copy', async () => {
      const id = crypto.randomUUID();
      const [a, b] = [await copy('a'), await copy('b')];
      a.raw.failConnect = 'no route to the platform';
      await expect(a.connect(id)).rejects.toThrow('no route');
      await b.connect(id);
      expect(platform.sockets(id)).toEqual(['b']);
    });
  });

  describe('single copy', () => {
    test('a restart after a crash takes over at once, without waiting for the lease', async () => {
      const id = crypto.randomUUID();
      const crashed = child('crashed', id, 'single');
      await until('the first run owns it', () => platform.framesOf(id, 'crashed').length > 3);
      crashed.kill('SIGKILL');
      await crashed.exited;
      const next = await copy('next', { shared: false });
      const start = Date.now();
      await next.connect(id);
      expect(Date.now() - start).toBeLessThan(500);
      expect(platform.sockets(id)).toEqual(['next']);
    }, 30_000);

    test('the older of two overlapping runs notices, closes, and does not take it back', async () => {
      const id = crypto.randomUUID();
      const older = await copy('older', { shared: false, claims: true });
      await older.connect(id);
      const newer = await copy('newer', { shared: false });
      await newer.connect(id);
      await until('the older run closed its socket', () => !platform.sockets(id).includes('older'));
      expect(await refusal(older.connect(id))).toEqual(NOT_OWNED);
      expect(platform.sockets(id)).toEqual(['newer']);
    });

    test('it never takes a live connection from a copy that runs shared', async () => {
      const id = crypto.randomUUID();
      const shared = await copy('shared');
      await shared.connect(id);
      const single = await copy('single', { shared: false });
      expect(await refusal(single.connect(id))).toEqual(NOT_OWNED);
      expect(platform.sockets(id)).toEqual(['shared']);
    });

    test('a failed connect keeps today’s behaviour: the error comes through and a retry works', async () => {
      const id = crypto.randomUUID();
      const a = await copy('a', { shared: false });
      a.raw.failConnect = 'no route to the platform';
      await expect(a.connect(id)).rejects.toThrow('no route');
      a.raw.failConnect = null;
      await a.connect(id);
      expect(platform.sockets(id)).toEqual(['a']);
    });
  });

  describe('work that lands on a copy without the connection', () => {
    test('a send fails with a retryable error and opens no second socket', async () => {
      const id = crypto.randomUUID();
      const [a, b] = [await copy('a'), await copy('b')];
      await a.connect(id);
      expect(await refusal(b.plugin.sendMessage(id, { to: 'x', content: { type: 'text', text: 'hi' } }))).toEqual(
        NOT_OWNED,
      );
      expect(await refusal(b.plugin.disconnect(id))).toEqual(NOT_OWNED);
      expect(await refusal(b.plugin.logout(id))).toEqual(NOT_OWNED);
      expect(platform.sockets(id)).toEqual(['a']);
      expect(platform.mostAtOnce(id)).toBe(1);
    });

    test('between two owners a call gets the same retryable error, not "disconnected"', async () => {
      const id = crypto.randomUUID();
      const [a, b] = [await copy('a'), await copy('b')];
      await a.connect(id);
      await a.shutdown();
      copies = copies.filter((started) => started !== a);
      expect((await lease(id))?.holderId).toBeNull();
      const send = () => b.plugin.sendMessage(id, { to: 'x', content: { type: 'text', text: 'hi' } });
      expect(await refusal(send())).toEqual(NOT_OWNED);
      // Asked to disconnect, it must also stop the next copy from bringing it back.
      await b.plugin.disconnect(id);
      expect(await lease(id)).toBeUndefined();
      await expect(send()).rejects.toThrow('not connected');
    });

    test('a refusal names no process: the caller may be a tenant', async () => {
      const id = crypto.randomUUID();
      const [a, b] = [await copy('secret-host:1'), await copy('b')];
      await a.connect(id);
      const error = await b.plugin.fetchBlocklist(id).catch((caught) => caught);
      expect(error.context).toEqual({ instanceId: id, retryable: true });
      expect(error.message).not.toContain('secret-host');
    });

    test('status is not reported from a copy that cannot know it', async () => {
      const id = crypto.randomUUID();
      const [a, b] = [await copy('a'), await copy('b')];
      await a.connect(id);
      expect((await a.plugin.getStatus(id)).state).toBe('connected');
      expect(await refusal(b.plugin.getStatus(id))).toEqual(NOT_OWNED);
      expect(await heldElsewhere(b.plugin, id)).toBe(true);
      await a.plugin.disconnect(id);
      expect((await b.plugin.getStatus(id)).state).toBe('disconnected');
      expect(await heldElsewhere(b.plugin, id)).toBe(false);
    });

    test('a lone copy whose connection another process took says so, and takes over when that one dies', async () => {
      const id = crypto.randomUUID();
      const older = await copy('older', { shared: false });
      await older.connect(id);
      const newer = child('newer', id, 'single');
      await until('the older run closed its socket', () => platform.sockets(id).join() === 'newer');
      expect(await refusal(older.plugin.starMessage(id, 'c', 'm'))).toEqual(NOT_OWNED);
      expect(await heldElsewhere(older.plugin, id)).toBe(true);
      newer.kill('SIGKILL');
      await newer.exited;
      await until('the lease ran out', async () => !(await heldElsewhere(older.plugin, id)));
      await older.connect(id);
      await older.plugin.starMessage(id, 'c', 'm');
      expect(platform.sockets(id)).toEqual(['older']);
    }, 30_000);

    test('the monitor’s own reconnect reports "held elsewhere" instead of an error', async () => {
      const id = crypto.randomUUID();
      const [a, b] = [await copy('a'), await copy('b')];
      const config = { instanceId: id, credentials: {} };
      expect(await connectUnlessHeld(a.plugin, id, config)).toBe(true);
      expect(await connectUnlessHeld(b.plugin, id, config)).toBe(false);
      expect(platform.sockets(id)).toEqual(['a']);
    });

    test('a webhook connection has no owner: every copy may load it', async () => {
      const id = crypto.randomUUID();
      const [a, b] = [await copy('a'), await copy('b')];
      await a.connect(id, { webhook: true });
      await b.connect(id, { webhook: true });
      expect(await lease(id)).toBeUndefined();
    });
  });
});
